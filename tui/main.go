package main

import (
	"bufio"
	"fmt"
	"os"

	tea "charm.land/bubbletea/v2"
)

func main() {
	inFile := os.NewFile(3, "protocol-in")
	outFile := os.NewFile(4, "protocol-out")
	if inFile == nil || outFile == nil {
		fmt.Fprintln(os.Stderr, "jjh-tui: protocol fds unavailable; run `jjh tui`")
		os.Exit(2)
	}
	reader := bufio.NewReaderSize(inFile, 64*1024)
	first, ok := readMessage(reader)
	if !ok {
		fmt.Fprintln(os.Stderr, "jjh-tui: no initial snapshot on protocol channel")
		os.Exit(2)
	}
	snap, ok := first.(snapshotMsg)
	if !ok {
		fmt.Fprintln(os.Stderr, "jjh-tui: expected an initial snapshot")
		os.Exit(2)
	}
	m := newModel(snap, &protoWriter{w: outFile})
	opts := []tea.ProgramOption{tea.WithInput(os.Stdin), tea.WithOutput(os.Stdout)}
	if snap.Width > 0 && snap.Height > 0 {
		opts = append(opts, tea.WithWindowSize(snap.Width, snap.Height))
	}
	program := tea.NewProgram(m, opts...)
	lastW, lastH := snap.Width, snap.Height
	go func() {
		if snap.Width > 0 && snap.Height > 0 {
			program.Send(tea.WindowSizeMsg{Width: snap.Width, Height: snap.Height})
		}
		for {
			msg, ok := readMessage(reader)
			if !ok {
				program.Send(quitMsg{Code: 0})
				return
			}
			switch v := msg.(type) {
			case snapshotMsg:
				program.Send(v)
				if v.Width > 0 && v.Height > 0 && (v.Width != lastW || v.Height != lastH) {
					lastW, lastH = v.Width, v.Height
					program.Send(tea.WindowSizeMsg{Width: v.Width, Height: v.Height})
				}
			case quitMsg:
				program.Send(v)
				return
			}
		}
	}()
	if _, err := program.Run(); err != nil {
		fmt.Fprintln(os.Stderr, "jjh-tui:", err)
		os.Exit(1)
	}
}
