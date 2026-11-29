//go:build !linux && !darwin

package main

import "errors"

func runFrontend([]string) error {
	return errors.New("frontend mode requires Linux or macOS")
}

func runViaFrontend(string, []string) (int, error) {
	return 1, errors.New("frontend forwarding requires Linux or macOS")
}
