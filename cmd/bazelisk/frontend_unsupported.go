//go:build !linux && !darwin

package main

import "errors"

func runFrontend([]string) error {
	return errors.New("frontend mode requires Linux or macOS")
}
