//go:build linux || darwin

package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"slices"
	"syscall"
	"time"

	pb "github.com/bazel-contrib/bcr-frontend/build/stack/bazel/frontend/v1"
	"github.com/bazel-contrib/bcr-frontend/pkg/bazelfrontend"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

func frontendCommandArgs(cmd *pb.Command, id string) ([]string, pb.OutputFormat, error) {
	if err := bazelfrontend.ValidateCommand(cmd); err != nil {
		return nil, pb.OutputFormat_OUTPUT_FORMAT_RAW, err
	}
	args := slices.Clone(cmd.StartupArgs)
	if cmd.Invoke {
		args = append(args, "invoke")
	}
	if cmd.Command == "module-graph" {
		args = append(args, "mod", "graph")
	} else {
		args = append(args, cmd.Command)
	}
	args = append(args, cmd.Args...)
	at := slices.Index(args, "--")
	if at < 0 {
		at = len(args)
	}
	output := pb.OutputFormat_OUTPUT_FORMAT_RAW
	var flags []string
	switch cmd.Command {
	case "build", "test", "run", "query", "module-graph", "aquery", "cquery", "coverage":
		flags = append(flags, "--invocation_id="+id)
	}
	if cmd.Command == "module-graph" {
		flags = append(flags, "--output=json")
		output = pb.OutputFormat_OUTPUT_FORMAT_MODULE_GRAPH_JSON
	}
	if cmd.Command == "query" {
		format, specified := frontendQueryFormat(cmd.Args)
		if !specified && !cmd.Terminal {
			format = "proto"
			flags = append(flags, "--output=proto")
		}
		if format == "proto" {
			output = pb.OutputFormat_OUTPUT_FORMAT_QUERY_PROTO
		}
	}
	return slices.Insert(args, at, flags...), output, nil
}

// Each pipe has a local spool. A slow connection can lag behind the process
// without dropping bytes, growing a memory buffer, or blocking stdout/stderr.
func executeFrontendCommand(ctx, runCtx context.Context, cancel context.CancelFunc, client pb.BazelFrontendServiceClient,
	key []byte, session, exe, workspace string, op *pb.Operation, id string) *pb.Operation {
	args, format, err := frontendCommandArgs(op.GetCommand(), id)
	if err != nil {
		return frontendReportFailure(op.Id, id, err)
	}
	dir, err := os.MkdirTemp("", "bazel-frontend-run-*")
	if err != nil {
		return frontendReportFailure(op.Id, id, err)
	}
	defer os.RemoveAll(dir)
	out, err := os.CreateTemp(dir, "stdout-*")
	if err != nil {
		return frontendReportFailure(op.Id, id, err)
	}
	defer out.Close()
	stderr, err := os.CreateTemp(dir, "stderr-*")
	if err != nil {
		return frontendReportFailure(op.Id, id, err)
	}
	defer stderr.Close()

	send := func(frame *pb.RunResponse, offset uint64) error {
		frame.CommandId, frame.InvocationId, frame.StdoutFormat = op.Id, id, format
		call := &pb.ReportRunRequest{IdentityKey: key, SessionId: session, Response: frame, Offset: offset}
		retryCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
		defer cancel()
		for retryCtx.Err() == nil {
			rpcCtx, stop := context.WithTimeout(retryCtx, 3*time.Second)
			_, err := client.ReportRun(rpcCtx, call)
			stop()
			switch status.Code(err) {
			case codes.OK:
				return nil
			case codes.DeadlineExceeded, codes.Unavailable, codes.Canceled:
				select {
				case <-retryCtx.Done():
					return retryCtx.Err()
				case <-time.After(250 * time.Millisecond):
				}
			default:
				return err
			}
		}
		return retryCtx.Err()
	}

	if err := send(&pb.RunResponse{State: pb.OperationState_OPERATION_STATE_RUNNING}, 0); err != nil {
		return frontendReportFailure(op.Id, id, err)
	}

	done := make(chan *pb.RunResponse, 1)
	go func() {
		err := runFrontendProcess(runCtx, exe, workspace, args, out, stderr)
		result := &pb.RunResponse{Finished: true}
		switch {
		case runCtx.Err() != nil:
			result.State = pb.OperationState_OPERATION_STATE_CANCELLED
		case err == nil:
			result.State = pb.OperationState_OPERATION_STATE_SUCCEEDED
			result.ExitCode = new(int32)
		default:
			result.State = pb.OperationState_OPERATION_STATE_FAILED
			var exit *exec.ExitError
			if errors.As(err, &exit) {
				code := int32(exit.ExitCode())
				if status, ok := exit.Sys().(syscall.WaitStatus); ok && status.Signaled() {
					code = 128 + int32(status.Signal())
				}
				result.ExitCode = &code
			} else {
				fmt.Fprintln(stderr, err)
			}
		}
		done <- result
	}()

	var stdoutOffset, stderrOffset int64
	buf := make([]byte, bazelfrontend.RunChunkSize)
	var result *pb.RunResponse
	for ctx.Err() == nil {
		select {
		case result = <-done:
		default:
		}
		progress, err := reportFrontendOutput(out, &stdoutOffset, stderr, &stderrOffset, buf, send)
		if err != nil {
			cancel()
			if result == nil {
				<-done
			}
			return frontendReportFailure(op.Id, id, err)
		}
		if result != nil && !progress {
			if err := send(result, 0); err != nil {
				return frontendReportFailure(op.Id, id, err)
			}
			return nil
		}
		if !progress {
			select {
			case <-ctx.Done():
			case result = <-done:
			case <-time.After(100 * time.Millisecond):
			}
		}
	}
	cancel()
	if result == nil {
		<-done
	}
	return nil
}

func reportFrontendOutput(stdout *os.File, stdoutOffset *int64, stderr *os.File, stderrOffset *int64,
	buf []byte, send func(*pb.RunResponse, uint64) error) (bool, error) {
	progress := false
	for _, channel := range []struct {
		file   *os.File
		offset *int64
		stderr bool
	}{{stdout, stdoutOffset, false}, {stderr, stderrOffset, true}} {
		n, err := channel.file.ReadAt(buf, *channel.offset)
		if err != nil && !errors.Is(err, io.EOF) {
			return false, err
		}
		if n == 0 {
			continue
		}
		frame := new(pb.RunResponse)
		if channel.stderr {
			frame.StandardError = buf[:n]
		} else {
			frame.StandardOutput = buf[:n]
		}
		if err := send(frame, uint64(*channel.offset)); err != nil {
			return false, err
		}
		*channel.offset += int64(n)
		progress = true
	}
	return progress, nil
}

func frontendReportFailure(commandID, invocationID string, err error) *pb.Operation {
	// Exchange can still terminate an assigned command when its output channel
	// is unavailable, rather than allowing a retry to execute it a second time.
	return &pb.Operation{
		Id: commandID, InvocationId: invocationID,
		State:      pb.OperationState_OPERATION_STATE_FAILED,
		OutputTail: cleanFrontendText("Could not report command output: "+err.Error(), bazelfrontend.OutputLimit),
	}
}
