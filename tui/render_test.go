package main

import (
	"regexp"
	"strings"
	"testing"
)

var ansiRe = regexp.MustCompile(`\x1b\[[0-9;?]*[A-Za-z]`)

func plain(text string) string {
	return ansiRe.ReplaceAllString(text, "")
}

func TestSanitizeTerminalText(t *testing.T) {
	got := sanitizeTerminalText("ok\x1b[2J\x1b[31mred\x1b]0;title\x07\x1bP1;2\x1b\\done\r\nline2\x00", false)
	if got != "okreddone\nline2" {
		t.Fatalf("multiline sanitize = %q", got)
	}
	got = sanitizeTerminalText("a\nb\r\tc\x1b[1m", true)
	if got != "a b c" {
		t.Fatalf("single-line sanitize = %q", got)
	}
}

func TestTruncateAndWrap(t *testing.T) {
	if got := truncateText("abcdef", 4); got != "abc…" {
		t.Fatalf("truncate = %q", got)
	}
	if got := truncateText("abc", 4); got != "abc" {
		t.Fatalf("truncate short = %q", got)
	}
	gotWrap := strings.Join(wrapText("abcdef", 4), "|")
	if gotWrap != "abcd|ef" {
		t.Fatalf("wrap = %q", gotWrap)
	}
	if got := strings.Join(wrapText("a\n\nb", 10), "|"); got != "a||b" {
		t.Fatalf("wrap blank line = %q", got)
	}
}

func TestDescribeApproval(t *testing.T) {
	write := describeApproval(&approvalReq{Tier: "write", Tool: "fs_write", Path: "a.txt"})
	if !strings.Contains(write, "[y] once") || !strings.Contains(write, "approve write a.txt (fs_write)") {
		t.Fatalf("write approval = %q", write)
	}
	proc := describeApproval(&approvalReq{Tier: "process", Tool: "process_exec", Argv: []string{"jj", "status"}})
	if !strings.Contains(proc, "jj status") {
		t.Fatalf("process approval = %q", proc)
	}
	dirty := describeApproval(&approvalReq{Tier: "write", Tool: "fs_write", Path: "a.txt\x1b[2J\r[y] spoof"})
	if strings.Contains(dirty, "\x1b") || strings.Contains(dirty, "\r") {
		t.Fatalf("approval leaked escape: %q", dirty)
	}
}

func TestRenderScreenLayout(t *testing.T) {
	view := &viewState{
		Blocks: []block{
			{Role: "user", Text: "hi"},
			{Role: "assistant", Text: "hello there"},
		},
		Turn:  1,
		Usage: usage{Input: 10, Output: 5},
	}
	lines, cursorRow, cursorCol := renderScreen(screenParams{
		view:          view,
		width:         60,
		height:        14,
		input:         []rune("next"),
		cursor:        2,
		approval:      &approvalReq{Tier: "write", Tool: "fs_write", Path: "a.txt"},
		providerLabel: "mock",
		sessionLabel:  "ws · session abc",
		version:       "0.1.6",
	})
	if len(lines) != 14 {
		t.Fatalf("lines = %d", len(lines))
	}
	for _, line := range lines {
		if n := len([]rune(plain(line))); n > 60 {
			t.Fatalf("line too wide (%d): %q", n, plain(line))
		}
	}
	text := plain(strings.Join(lines, "\n"))
	for _, want := range []string{"jjh 0.1.6", "mock", "hello there", "approve write a.txt (fs_write)", "❯ next", "ready"} {
		if !strings.Contains(text, want) {
			t.Fatalf("screen missing %q:\n%s", want, text)
		}
	}
	if cursorRow != 12 || cursorCol != 4 {
		t.Fatalf("cursor = (%d,%d), want (12,4)", cursorRow, cursorCol)
	}
}

func TestRenderBodySanitizesUntrustedContent(t *testing.T) {
	view := &viewState{
		Running: true,
		Draft:   "hi\x1b[2J\x1b]52;c;ZXZpbA==\x07!",
		Blocks: []block{
			{Role: "assistant", Text: "safe\x1b[31m!\x1b]0;evil\x07"},
			{Role: "tool", Name: "fs_write", ArgsRaw: `{"path":"x\x1b[2Jy"}`, State: "failed", Summary: "sum\x1b[31m\nspoof", Detail: "boom\x1b[2J"},
		},
	}
	body := strings.Join(renderBody(view, 80), "\n")
	for _, bad := range []string{"\x1b[2J", "\x1b]0;", "\x1b]52;"} {
		if strings.Contains(body, bad) {
			t.Fatalf("body leaked %q", bad)
		}
	}
	if !strings.Contains(plain(body), "spoof") {
		t.Fatalf("summary content missing")
	}
	if strings.Contains(plain(body), "sum\nspoof") {
		t.Fatalf("summary must stay single-line")
	}
}

func TestRenderScreenScrollClamps(t *testing.T) {
	blocks := make([]block, 0, 40)
	for i := 0; i < 40; i++ {
		blocks = append(blocks, block{Role: "assistant", Text: "row-" + string(rune('a'+i%26))})
	}
	view := &viewState{Blocks: blocks}
	lines, _, _ := renderScreen(screenParams{view: view, width: 80, height: 12, scroll: 9999, version: "1"})
	text := plain(strings.Join(lines, "\n"))
	if !strings.Contains(text, "row-a") {
		t.Fatalf("scrolled-to-top frame should show the first row")
	}
}

func TestUnicodeAndTabWidth(t *testing.T) {
	if got := expandTabs("a\tb", 4); got != "a   b" {
		t.Fatalf("expandTabs = %q", got)
	}
	if got := expandTabs("中文\tx", 4); got != "中文    x" {
		t.Fatalf("expandTabs CJK = %q", got)
	}
	if got := displayWidth("中文"); got != 4 {
		t.Fatalf("displayWidth CJK = %d", got)
	}
	if got := displayWidth("e\u0301"); got != 1 {
		t.Fatalf("displayWidth combining = %d", got)
	}
	if got := displayWidth("🎉"); got != 2 {
		t.Fatalf("displayWidth emoji = %d", got)
	}
	if got := truncateText("中文测试", 5); got != "中文…" {
		t.Fatalf("truncateText CJK = %q", got)
	}
	if got := strings.Join(wrapText("a\tb", 4), "|"); got != "a   |b" {
		t.Fatalf("wrapText tab = %q", got)
	}
	if got := strings.Join(wrapText("中文测试", 4), "|"); got != "中文|测试" {
		t.Fatalf("wrapText CJK = %q", got)
	}
	if got := strings.Join(wrapText("ae\u0301b", 2), "|"); got != "ae\u0301|b" {
		t.Fatalf("wrapText combining = %q", got)
	}
	_, _, cursorCol := renderScreen(screenParams{
		view:   &viewState{},
		width:  30,
		height: 10,
		input:  []rune("中文x"),
		cursor: 2,
	})
	// "❯ " occupies cols 0..1; "中文" occupies cols 2..5, so cursor is at col 6 (0-indexed).
	if cursorCol != 6 {
		t.Fatalf("cursorCol = %d, want 6", cursorCol)
	}
}
