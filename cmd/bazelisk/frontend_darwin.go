package main

import (
	"context"
	"os"
	"os/exec"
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
