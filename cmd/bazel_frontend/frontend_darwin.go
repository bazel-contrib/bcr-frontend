package main

import (
	"context"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"time"

	pb "github.com/bazel-contrib/bcr-frontend/build/stack/bazel/frontend/v1"
)

func readFrontendMemory(resources *pb.Resources) {
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	if data, err := exec.CommandContext(ctx, "/usr/sbin/sysctl", "-n", "hw.memsize").Output(); err == nil {
		resources.MemoryTotalBytes = frontendUint(strings.TrimSpace(string(data)))
	}
	if data, err := exec.CommandContext(ctx, "/usr/bin/vm_stat").Output(); err == nil {
		for _, line := range strings.Split(string(data), "\n") {
			key, value, _ := strings.Cut(line, ":")
			switch key {
			case "Pages free", "Pages inactive", "Pages speculative":
				pages := frontendUint(strings.TrimSuffix(strings.TrimSpace(value), "."))
				resources.MemoryAvailableBytes += pages * uint64(os.Getpagesize())
			}
		}
	}
}

type cpuSample struct{}

func (*cpuSample) read(ctx context.Context) *uint32 {
	ctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	output, err := exec.CommandContext(ctx, "/usr/bin/top", "-l", "2", "-s", "1", "-n", "0").Output()
	if err != nil {
		return nil
	}
	var idle *uint32
	for _, line := range strings.Split(string(output), "\n") {
		if !strings.HasPrefix(line, "CPU usage:") {
			continue
		}
		fields := strings.Fields(line)
		for i, field := range fields {
			if field == "idle" && i > 0 {
				value, err := strconv.ParseFloat(strings.TrimSuffix(fields[i-1], "%"), 64)
				if err == nil && value >= 0 && value <= 100 {
					percent := uint32(value + 0.5)
					idle = &percent
				}
			}
		}
	}
	return idle
}
