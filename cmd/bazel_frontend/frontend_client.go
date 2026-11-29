//go:build linux || darwin

package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/signal"
	"strings"

	pb "github.com/bazel-contrib/bcr-frontend/build/stack/bazel/frontend/v1"
	"github.com/bazel-contrib/bcr-frontend/pkg/bazelfrontend"
	"google.golang.org/grpc/metadata"
)

func terminalCommand(args []string) (*pb.Command, error) {
	cmd := &pb.Command{Terminal: true, Command: "help"}
	for len(args) > 0 {
		arg := args[0]
		args = args[1:]
		if !strings.HasPrefix(arg, "--") || arg == "--help" || arg == "--version" {
			if arg == "invoke" {
				if len(args) == 0 || args[0] != "build" {
					return nil, errors.New("only invoke build can be forwarded")
				}
				cmd.Invoke = true
				arg, args = args[0], args[1:]
			}
			cmd.Command, cmd.Args = arg, args
			break
		}

		if !strings.Contains(arg, "=") && startupOptionTakesValue(arg) {
			if len(args) == 0 {
				return nil, fmt.Errorf("missing value for %s", arg)
			}
			arg += "=" + args[0]
			args = args[1:]
		}
		cmd.StartupArgs = append(cmd.StartupArgs, arg)
	}
	return cmd, bazelfrontend.ValidateCommand(cmd)
}

func runViaFrontend(id string, args []string) (int, error) {
	cmd, err := terminalCommand(args)
	if err != nil {
		return 2, err
	}
	token, err := bazelfrontend.ReadToken(os.Getenv("BAZEL_FRONTEND_CONTROL_TOKEN_FILE"))
	if err != nil {
		return 1, fmt.Errorf("BAZEL_FRONTEND_CONTROL_TOKEN_FILE: %w", err)
	}
	conn, err := dialFrontend(os.Getenv("BAZEL_FRONTEND_BACKEND"))
	if err != nil {
		return 1, err
	}
	defer conn.Close()

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt)
	defer stop()
	ctx = metadata.AppendToOutgoingContext(ctx, "authorization", "Bearer "+token)
	code, err := streamFrontendCommand(ctx, pb.NewBazelFrontendServiceClient(conn), id, cmd, os.Stdout, os.Stderr)
	if ctx.Err() != nil {
		return 130, nil
	}
	return code, err
}

func streamFrontendCommand(ctx context.Context, client pb.BazelFrontendServiceClient, id string, cmd *pb.Command, stdout, stderr io.Writer) (int, error) {
	stream, err := client.Run(ctx, &pb.RunRequest{FrontendId: id, Command: cmd})
	if err != nil {
		return 1, err
	}
	for {
		frame, err := stream.Recv()
		if errors.Is(err, io.EOF) {
			return 1, errors.New("output stream ended before the command finished")
		}
		if err != nil {
			return 1, err
		}
		if len(frame.StandardOutput) > 0 {
			if _, err := stdout.Write(frame.StandardOutput); err != nil {
				return 1, err
			}
		}
		if len(frame.StandardError) > 0 {
			if _, err := stderr.Write(frame.StandardError); err != nil {
				return 1, err
			}
		}
		if !frame.Finished {
			continue
		}
		if frame.State == pb.OperationState_OPERATION_STATE_CANCELLED {
			return 130, nil
		}
		if frame.ExitCode != nil {
			return int(frame.GetExitCode()), nil
		}
		switch frame.State {
		case pb.OperationState_OPERATION_STATE_SUCCEEDED:
			return 0, nil
		case pb.OperationState_OPERATION_STATE_INTERRUPTED:
			return 1, errors.New("the persistent frontend disconnected before the command finished")
		default:
			return 1, nil
		}
	}
}
