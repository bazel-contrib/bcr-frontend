package main

import (
	"context"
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

type cpuSample struct {
	total, idle uint64
}

func (s *cpuSample) read(_ context.Context) *uint32 {
	data, err := os.ReadFile("/proc/stat")
	if err != nil {
		return nil
	}
	line, _, _ := strings.Cut(string(data), "\n")
	fields := strings.Fields(line)
	if len(fields) < 9 || fields[0] != "cpu" {
		return nil
	}
	var total uint64
	for _, field := range fields[1:9] {
		total += frontendUint(field)
	}
	idle := frontendUint(fields[4]) + frontendUint(fields[5])
	previous := *s
	*s = cpuSample{total: total, idle: idle}
	if previous.total == 0 || total <= previous.total || idle < previous.idle {
		return nil
	}
	load := uint32(min(100, (idle-previous.idle)*100/(total-previous.total)))
	return &load
}
