package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"strings"
	"testing"

	tea "charm.land/bubbletea/v2"
)

func decodeOutbound(t *testing.T, buf *bytes.Buffer) []outbound {
	t.Helper()
	var msgs []outbound
	for _, line := range strings.Split(strings.TrimSpace(buf.String()), "\n") {
		if line == "" {
			continue
		}
		var m outbound
		if err := json.Unmarshal([]byte(line), &m); err != nil {
			t.Fatalf("bad outbound line %q: %v", line, err)
		}
		msgs = append(msgs, m)
	}
	return msgs
}

func testModel(snap snapshotMsg) (*model, *bytes.Buffer) {
	buf := &bytes.Buffer{}
	m := newModel(snap, &protoWriter{w: buf})
	return m, buf
}

func baseSnap() snapshotMsg {
	return snapshotMsg{
		Version: "0.1.6",
		View:    &viewState{},
		Width:   100,
		Height:  30,
	}
}

func typeText(m *model, text string) {
	for _, r := range text {
		if r == ' ' {
			m.Update(tea.KeyPressMsg{Code: tea.KeySpace, Text: " "})
			continue
		}
		m.Update(tea.KeyPressMsg{Code: r, Text: string(r)})
	}
}

func TestTypingAndSubmit(t *testing.T) {
	m, buf := testModel(baseSnap())
	typeText(m, "hi there")
	m.Update(tea.KeyPressMsg{Code: tea.KeyEnter})
	if string(m.input) != "" {
		t.Fatalf("input not cleared: %q", string(m.input))
	}
	msgs := decodeOutbound(t, buf)
	if len(msgs) != 1 || msgs[0].Type != "submit" || msgs[0].Text != "hi there" {
		t.Fatalf("outbound = %+v", msgs)
	}
}

func TestSubmitIgnoredWhileRunning(t *testing.T) {
	snap := baseSnap()
	snap.View.Running = true
	m, buf := testModel(snap)
	typeText(m, "hi")
	m.Update(tea.KeyPressMsg{Code: tea.KeyEnter})
	if len(decodeOutbound(t, buf)) != 0 {
		t.Fatalf("submit should be ignored while running")
	}
}

func TestEditingKeys(t *testing.T) {
	m, _ := testModel(baseSnap())
	typeText(m, "abc")
	m.Update(tea.KeyPressMsg{Code: tea.KeyLeft})
	m.Update(tea.KeyPressMsg{Code: tea.KeyBackspace})
	if got := string(m.input); got != "ac" || m.cursor != 1 {
		t.Fatalf("backspace = %q cursor %d", got, m.cursor)
	}
	m.Update(tea.KeyPressMsg{Code: tea.KeyDelete})
	if got := string(m.input); got != "a" {
		t.Fatalf("delete = %q", got)
	}

	m, _ = testModel(baseSnap())
	typeText(m, "hello world")
	m.Update(tea.KeyPressMsg{Code: 'w', Mod: tea.ModCtrl})
	if got := string(m.input); got != "hello " {
		t.Fatalf("ctrl+w = %q", got)
	}
	m.Update(tea.KeyPressMsg{Code: 'a', Mod: tea.ModCtrl})
	if m.cursor != 0 {
		t.Fatalf("ctrl+a cursor = %d", m.cursor)
	}
	m.Update(tea.KeyPressMsg{Code: 'e', Mod: tea.ModCtrl})
	if m.cursor != 6 {
		t.Fatalf("ctrl+e cursor = %d", m.cursor)
	}
	m.Update(tea.KeyPressMsg{Code: 'u', Mod: tea.ModCtrl})
	if got := string(m.input); got != "" {
		t.Fatalf("ctrl+u = %q", got)
	}

	m, _ = testModel(baseSnap())
	typeText(m, "abcdef")
	m.Update(tea.KeyPressMsg{Code: tea.KeyHome})
	m.Update(tea.KeyPressMsg{Code: 'k', Mod: tea.ModCtrl})
	if got := string(m.input); got != "" {
		t.Fatalf("ctrl+k at home = %q", got)
	}
	typeText(m, "abcdef")
	m.Update(tea.KeyPressMsg{Code: tea.KeyLeft})
	m.Update(tea.KeyPressMsg{Code: tea.KeyLeft})
	m.Update(tea.KeyPressMsg{Code: 'k', Mod: tea.ModCtrl})
	if got := string(m.input); got != "abcd" {
		t.Fatalf("ctrl+k mid-line = %q", got)
	}
}

func TestHistoryBrowse(t *testing.T) {
	m, _ := testModel(baseSnap())
	typeText(m, "first")
	m.Update(tea.KeyPressMsg{Code: tea.KeyEnter})
	typeText(m, "second")
	m.Update(tea.KeyPressMsg{Code: tea.KeyEnter})
	m.Update(tea.KeyPressMsg{Code: tea.KeyUp})
	if string(m.input) != "second" {
		t.Fatalf("first up = %q", string(m.input))
	}
	m.Update(tea.KeyPressMsg{Code: tea.KeyUp})
	if string(m.input) != "first" {
		t.Fatalf("second up = %q", string(m.input))
	}
	m.Update(tea.KeyPressMsg{Code: tea.KeyDown})
	if string(m.input) != "second" {
		t.Fatalf("down = %q", string(m.input))
	}
}

func TestApprovalDecisions(t *testing.T) {
	cases := []struct {
		key  tea.KeyPressMsg
		req  approvalReq
		want string
	}{
		{tea.KeyPressMsg{Code: 'y', Text: "y"}, approvalReq{Tier: "write", Tool: "fs_write"}, "allow_once"},
		{tea.KeyPressMsg{Code: 'a', Text: "a"}, approvalReq{Tier: "write", Tool: "fs_write"}, "allow_tool"},
		{tea.KeyPressMsg{Code: 'a', Text: "a"}, approvalReq{Tier: "process", Tool: "process_exec"}, "allow_once"},
		{tea.KeyPressMsg{Code: 'p', Text: "p"}, approvalReq{Tier: "write", Tool: "fs_write"}, "allow_path"},
		{tea.KeyPressMsg{Code: 'n', Text: "n"}, approvalReq{Tier: "write", Tool: "fs_write"}, "deny"},
		{tea.KeyPressMsg{Code: tea.KeyEscape}, approvalReq{Tier: "write", Tool: "fs_write"}, "deny"},
	}
	for _, tc := range cases {
		req := tc.req
		snap := baseSnap()
		snap.Approval = &req
		m, buf := testModel(snap)
		m.Update(tc.key)
		msgs := decodeOutbound(t, buf)
		if len(msgs) != 1 || msgs[0].Type != "approval" || msgs[0].Decision != tc.want {
			t.Fatalf("%s on %s = %+v, want %s", tc.key.String(), tc.req.Tier, msgs, tc.want)
		}
	}
}

func TestApprovalCtrlCDeniesAndAborts(t *testing.T) {
	req := approvalReq{Tier: "write", Tool: "fs_write", Path: "a.txt"}
	snap := baseSnap()
	snap.Approval = &req
	m, buf := testModel(snap)
	m.Update(tea.KeyPressMsg{Code: 'c', Mod: tea.ModCtrl})
	msgs := decodeOutbound(t, buf)
	if len(msgs) != 1 || msgs[0].Type != "approval" || msgs[0].Decision != "deny" || !msgs[0].Abort {
		t.Fatalf("outbound = %+v", msgs)
	}
}

func TestCtrlCAbortOrExit(t *testing.T) {
	running := baseSnap()
	running.View.Running = true
	m, buf := testModel(running)
	m.Update(tea.KeyPressMsg{Code: 'c', Mod: tea.ModCtrl})
	if msgs := decodeOutbound(t, buf); len(msgs) != 1 || msgs[0].Type != "abort" {
		t.Fatalf("running ctrl+c = %+v", msgs)
	}

	idle, buf2 := testModel(baseSnap())
	idle.Update(tea.KeyPressMsg{Code: 'c', Mod: tea.ModCtrl})
	if msgs := decodeOutbound(t, buf2); len(msgs) != 1 || msgs[0].Type != "exit" {
		t.Fatalf("idle ctrl+c = %+v", msgs)
	}

	ctrlD, buf3 := testModel(baseSnap())
	ctrlD.Update(tea.KeyPressMsg{Code: 'd', Mod: tea.ModCtrl})
	if msgs := decodeOutbound(t, buf3); len(msgs) != 1 || msgs[0].Type != "exit" {
		t.Fatalf("ctrl+d = %+v", msgs)
	}
}

func TestQuitMessageQuitsProgram(t *testing.T) {
	m, _ := testModel(baseSnap())
	_, cmd := m.Update(quitMsg{Code: 0})
	if cmd == nil {
		t.Fatal("expected quit command")
	}
	if _, ok := cmd().(tea.QuitMsg); !ok {
		t.Fatalf("cmd returned %T, want tea.QuitMsg", cmd())
	}
}

func TestPgUpClampsThenPgDownMovesImmediately(t *testing.T) {
	blocks := make([]block, 0, 40)
	for i := 0; i < 40; i++ {
		blocks = append(blocks, block{Role: "assistant", Text: "row"})
	}
	snap := baseSnap()
	snap.Width = 90
	snap.Height = 16
	snap.View.Blocks = blocks
	m, _ := testModel(snap)
	for i := 0; i < 12; i++ {
		m.Update(tea.KeyPressMsg{Code: tea.KeyPgUp})
	}
	top := m.scroll
	if top == 0 {
		t.Fatal("pgup did not scroll")
	}
	m.Update(tea.KeyPressMsg{Code: tea.KeyPgDown})
	if m.scroll >= top {
		t.Fatalf("pgdown did not move from top: %d -> %d", top, m.scroll)
	}
}

func TestReadMessageParsesSnapshotAndQuit(t *testing.T) {
	input := strings.Join([]string{
		`{"type":"snapshot","version":"1","view":{"running":false,"blocks":[{"role":"user","text":"hi"}]},"approval":null}`,
		`not json`,
		`{"type":"quit","code":0}`,
	}, "\n") + "\n"
	r := bufio.NewReader(bytes.NewBufferString(input))
	first, ok := readMessage(r)
	if !ok {
		t.Fatal("expected snapshot")
	}
	snap, ok := first.(snapshotMsg)
	if !ok || snap.Version != "1" || len(snap.View.Blocks) != 1 {
		t.Fatalf("snapshot = %+v", first)
	}
	second, ok := readMessage(r)
	if !ok {
		t.Fatal("expected quit")
	}
	if q, ok := second.(quitMsg); !ok || q.Code != 0 {
		t.Fatalf("quit = %+v", second)
	}
	if _, ok := readMessage(r); ok {
		t.Fatal("expected EOF")
	}
}

func TestIdleTicksStopAndResumeOnRunning(t *testing.T) {
	m, _ := testModel(baseSnap())
	if cmd := m.Init(); cmd != nil {
		t.Fatal("expected nil Init cmd when idle")
	}
	if m.ticking {
		t.Fatal("should not be ticking when idle")
	}

	running := baseSnap()
	running.View.Running = true
	_, cmd := m.Update(running)
	if cmd == nil || !m.ticking {
		t.Fatal("expected ticking to start when Running snapshot arrives")
	}
	// Duplicate running snapshot must not start a second tick chain.
	_, cmd = m.Update(running)
	if cmd != nil {
		t.Fatal("expected no duplicate tick cmd while already ticking")
	}

	_, cmd = m.Update(tickMsg{})
	if cmd == nil || m.spinner != 1 {
		t.Fatalf("expected spinner=1 and continued tick, got spinner=%d cmd=%v", m.spinner, cmd)
	}

	m.Update(baseSnap())
	_, cmd = m.Update(tickMsg{})
	if cmd != nil || m.ticking || m.spinner != 1 {
		t.Fatalf("expected tick to stop when idle, got ticking=%v spinner=%d cmd=%v", m.ticking, m.spinner, cmd)
	}
}
