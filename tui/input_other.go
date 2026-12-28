//go:build !windows

package main

import (
	"io"
	"os"
)

func tuiInput() io.Reader {
	return os.Stdin
}
