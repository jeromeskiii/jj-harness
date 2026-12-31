package main

import (
	"bufio"
	"flag"
	"fmt"
	"os"

	tea "charm.land/bubbletea/v2"
)

func main() {
	addr := flag.String("protocol-addr", "", "TCP address of the jjh protocol bridge")
	token := flag.String("protocol-token", "", "token for the protocol handshake (prefer JJH_PROTOCOL_TOKEN)")
	flag.Parse()
	if *addr == "" {
		fmt.Fprintln(os.Stderr, "jjh-tui: missing --protocol-addr; run `jjh tui`")
		os.Exit(2)
	}
	if *token == "" {
		*token = os.Getenv("JJH_PROTOCOL_TOKEN")
	}
	if *token == "" {
		fmt.Fprintln(os.Stderr, "jjh-tui: missing JJH_PROTOCOL_TOKEN; run `jjh tui`")
		os.Exit(2)
	}
	conn, err := dialProtocol(*addr, *token)
	if err != nil {
		fmt.Fprintln(os.Stderr, "jjh-tui:", err)
		os.Exit(2)
	}
	defer conn.Close()
	reader := bufio.NewReaderSize(conn, 64*1024)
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
	m := newModel(snap, &protoWriter{w: conn})
	opts := []tea.ProgramOption{tea.WithInput(tuiInput()), tea.WithOutput(os.Stdout)}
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
