//go:build windows

package main

import (
	"io"
	"os"

	"golang.org/x/sys/windows"
)

type plainReader struct {
	r io.Reader
}

func (p plainReader) Read(b []byte) (int, error) {
	return p.r.Read(b)
}

// A redirected stdin must not be handed to cancelreader as an os.File: on
// Windows it opens CONIN$ for any File whose Fd matches os.Stdin.Fd(), which
// ignores piped input. A non-File wrapper forces the pipe-reading fallback.
func tuiInput() io.Reader {
	var mode uint32
	if err := windows.GetConsoleMode(windows.Handle(os.Stdin.Fd()), &mode); err != nil {
		return plainReader{r: os.Stdin}
	}
	return os.Stdin
}
