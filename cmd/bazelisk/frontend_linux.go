package main

import (
	"os"
	"strings"

	pb "github.com/bazel-contrib/bcr-frontend/build/stack/bazel/frontend/v1"
)

func readFrontendMemory(resources *pb.Resources) {
	data, err := os.ReadFile("/proc/meminfo")
	if err != nil {
		return
	}
	for _, line := range strings.Split(string(data), "\n") {
		fields := strings.Fields(line)
		if len(fields) < 2 {
			continue
		}
		switch fields[0] {
		case "MemTotal:":
			resources.MemoryTotalBytes = frontendUint(fields[1]) << 10
		case "MemAvailable:":
			resources.MemoryAvailableBytes = frontendUint(fields[1]) << 10
		}
	}
}
