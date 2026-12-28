package main

import (
	"fmt"
	"regexp"
	"strings"
	"unicode"
)

const (
	bold    = "1"
	dim     = "2"
	inverse = "7"
	red     = "31"
	green   = "32"
	yellow  = "33"
	magenta = "35"
	cyan    = "36"
)

var spinnerFrames = []string{"⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"}

func paint(code, text string) string {
	return "\x1b[" + code + "m" + text + "\x1b[0m"
}

var (
	oscRe   = regexp.MustCompile(`\x1b\][^\x07\x1b]*(?:\x07|\x1b\\|$)`)
	strRe   = regexp.MustCompile(`(?s)\x1b[P^_X].*?(?:\x1b\\|$)`)
	csiRe   = regexp.MustCompile(`\x1b\[[0-?]*[ -/]*[@-~]`)
	escRe   = regexp.MustCompile(`\x1b[@-Z\\-_]`)
	wsRe    = regexp.MustCompile(`[\r\n\t]+`)
	spaceRe = regexp.MustCompile(`\s+`)
)

func sanitizeTerminalText(text string, singleLine bool) string {
	out := oscRe.ReplaceAllString(text, "")
	out = strRe.ReplaceAllString(out, "")
	out = csiRe.ReplaceAllString(out, "")
	out = escRe.ReplaceAllString(out, "")
	out = strings.ReplaceAll(out, "\x1b", "")
	if singleLine {
		out = wsRe.ReplaceAllString(out, " ")
		return strings.Map(func(r rune) rune {
			if r <= 0x1f || (r >= 0x7f && r <= 0x9f) {
				return -1
			}
			return r
		}, out)
	}
	out = strings.ReplaceAll(out, "\r\n", "\n")
	out = strings.ReplaceAll(out, "\r", "\n")
	return strings.Map(func(r rune) rune {
		if r <= 0x08 || r == 0x0b || r == 0x0c || (r >= 0x0e && r <= 0x1f) || (r >= 0x7f && r <= 0x9f) {
			return -1
		}
		return r
	}, out)
}

const tabWidth = 4

func isWideRune(r rune) bool {
	return (r >= 0x1100 && r <= 0x115f) ||
		(r >= 0x2e80 && r <= 0x303e) ||
		(r >= 0x3040 && r <= 0x309f) ||
		(r >= 0x30a0 && r <= 0x30ff) ||
		(r >= 0x3100 && r <= 0xa4cf) ||
		(r >= 0xac00 && r <= 0xd7a3) ||
		(r >= 0xf900 && r <= 0xfaff) ||
		(r >= 0xfe10 && r <= 0xfe19) ||
		(r >= 0xfe30 && r <= 0xfe6f) ||
		(r >= 0xff00 && r <= 0xff60) ||
		(r >= 0xffe0 && r <= 0xffe6) ||
		(r >= 0x1f000 && r <= 0x1faff) ||
		(r >= 0x20000 && r <= 0x2fffd) ||
		(r >= 0x30000 && r <= 0x3fffd) ||
		(r >= 0x231a && r <= 0x231b) ||
		(r >= 0x23e9 && r <= 0x23f3) ||
		(r >= 0x25fd && r <= 0x25fe) ||
		(r >= 0x2614 && r <= 0x2615) ||
		(r >= 0x2648 && r <= 0x2653) ||
		r == 0x267f || r == 0x2693 || r == 0x26a1 ||
		(r >= 0x26aa && r <= 0x26ab) ||
		(r >= 0x26bd && r <= 0x26be) ||
		(r >= 0x26c4 && r <= 0x26c5) ||
		r == 0x26ce || r == 0x26d4 || r == 0x26ea ||
		(r >= 0x26f2 && r <= 0x26f3) ||
		r == 0x26f5 || r == 0x26fa || r == 0x26fd ||
		r == 0x2705 || (r >= 0x270a && r <= 0x270b) ||
		r == 0x2728 || r == 0x274c || r == 0x274e ||
		(r >= 0x2753 && r <= 0x2755) || r == 0x2757 ||
		(r >= 0x2795 && r <= 0x2797) || r == 0x27b0 || r == 0x27bf ||
		(r >= 0x2b1b && r <= 0x2b1c) || r == 0x2b50 || r == 0x2b55
}

func runeWidth(r rune) int {
	if r < 0x20 || (r >= 0x7f && r <= 0x9f) {
		return 0
	}
	if r >= 0x1160 && r <= 0x11ff {
		return 0
	}
	if (r >= 0xfe00 && r <= 0xfe0f) || (r >= 0xe0100 && r <= 0xe01ef) {
		return 0
	}
	if unicode.Is(unicode.Mn, r) || unicode.Is(unicode.Me, r) || unicode.Is(unicode.Cf, r) {
		return 0
	}
	if isWideRune(r) {
		return 2
	}
	return 1
}

func expandTabs(text string, width int) string {
	step := width
	if step < 1 {
		step = 1
	}
	var b strings.Builder
	col := 0
	for _, r := range text {
		switch r {
		case '\n':
			b.WriteRune(r)
			col = 0
		case '\t':
			spaces := step - (col % step)
			b.WriteString(strings.Repeat(" ", spaces))
			col += spaces
		default:
			b.WriteRune(r)
			col += runeWidth(r)
		}
	}
	return b.String()
}

func displayWidth(text string) int {
	w := 0
	maxW := 0
	for _, r := range text {
		switch r {
		case '\n':
			if w > maxW {
				maxW = w
			}
			w = 0
		case '\t':
			w += tabWidth - (w % tabWidth)
		default:
			w += runeWidth(r)
		}
	}
	if w > maxW {
		return w
	}
	return maxW
}

func truncateText(text string, width int) string {
	if width <= 0 {
		return ""
	}
	expanded := expandTabs(text, tabWidth)
	if displayWidth(expanded) <= width {
		return expanded
	}
	if width == 1 {
		return "…"
	}
	limit := width - 1
	var b strings.Builder
	col := 0
	for _, r := range expanded {
		rw := runeWidth(r)
		if col+rw > limit {
			break
		}
		b.WriteRune(r)
		col += rw
	}
	b.WriteRune('…')
	return b.String()
}

func wrapText(text string, width int) []string {
	maxWidth := width
	if maxWidth < 1 {
		maxWidth = 1
	}
	normalized := strings.ReplaceAll(text, "\r\n", "\n")
	normalized = strings.ReplaceAll(normalized, "\r", "\n")
	normalized = expandTabs(normalized, tabWidth)
	var lines []string
	for _, raw := range strings.Split(normalized, "\n") {
		if raw == "" {
			lines = append(lines, "")
			continue
		}
		var b strings.Builder
		col := 0
		for _, r := range raw {
			rw := runeWidth(r)
			if rw > 0 && col > 0 && col+rw > maxWidth {
				lines = append(lines, b.String())
				b.Reset()
				b.WriteRune(r)
				col = rw
			} else {
				b.WriteRune(r)
				col += rw
			}
		}
		lines = append(lines, b.String())
	}
	return lines
}

func padRight(text string, width int) string {
	n := displayWidth(text)
	if n >= width {
		return text
	}
	return text + strings.Repeat(" ", width-n)
}

func toolIcon(state string) (string, string) {
	switch state {
	case "ok":
		return "✓", green
	case "failed":
		return "✗", red
	case "denied":
		return "⊘", yellow
	default:
		return "⋯", dim
	}
}

func renderBody(view *viewState, width int) []string {
	W := max(10, width)
	lines := make([]string, 0)
	blank := func() {
		if len(lines) > 0 && lines[len(lines)-1] != "" {
			lines = append(lines, "")
		}
	}
	for _, b := range view.Blocks {
		switch b.Role {
		case "user":
			blank()
			for i, line := range wrapText(sanitizeTerminalText(b.Text, false), W-2) {
				prefix := "  "
				if i == 0 {
					prefix = paint(bold+";"+cyan, "❯ ")
				}
				lines = append(lines, prefix+paint(bold, line))
			}
		case "assistant":
			blank()
			lines = append(lines, wrapText(sanitizeTerminalText(b.Text, false), W)...)
		case "tool":
			icon, color := toolIcon(b.State)
			name := sanitizeTerminalText(b.Name, true)
			argsRaw := strings.TrimSpace(spaceRe.ReplaceAllString(sanitizeTerminalText(b.ArgsRaw, true), " "))
			args := truncateText(argsRaw, max(8, W-16-displayWidth(name)))
			head := "  " + icon + " " + name
			if args != "" {
				head += " " + args
			}
			lines = append(lines, paint(color, truncateText(head, W)))
			if b.Summary != "" {
				lines = append(lines, paint(dim, truncateText("    "+sanitizeTerminalText(b.Summary, true), W)))
			}
			if b.Detail != "" {
				lines = append(lines, paint(red, truncateText("    "+sanitizeTerminalText(b.Detail, true), W)))
			}
		case "info":
			lines = append(lines, paint(dim, truncateText("  · "+sanitizeTerminalText(b.Text, true), W)))
		case "error":
			for i, line := range wrapText(sanitizeTerminalText(b.Text, false), W-4) {
				prefix := "    "
				if i == 0 {
					prefix = "  ! "
				}
				lines = append(lines, paint(red, prefix+line))
			}
		}
	}
	if view.Running && view.Draft != "" {
		blank()
		lines = append(lines, wrapText(sanitizeTerminalText(view.Draft, false), W)...)
	}
	if view.Running {
		for _, call := range view.DraftTools {
			callName := sanitizeTerminalText(call.Name, true)
			callArgs := sanitizeTerminalText(call.ArgsRaw, true)
			preview := truncateText(strings.TrimSpace(callName+" "+callArgs), max(8, W-6))
			lines = append(lines, paint(dim, "  ⋯ "+preview))
		}
	}
	return lines
}

func describeApproval(req *approvalReq) string {
	tier := sanitizeTerminalText(req.Tier, true)
	tool := sanitizeTerminalText(req.Tool, true)
	if req.Tier == "write" {
		path := req.Path
		if path == "" {
			path = req.Tool
		}
		path = sanitizeTerminalText(path, true)
		return fmt.Sprintf("approve write %s (%s)  [y] once  [a] always  [p] path  [n] deny", path, tool)
	}
	parts := req.Argv
	if len(parts) == 0 {
		parts = []string{req.Tool}
	}
	sanitized := make([]string, len(parts))
	for i, part := range parts {
		sanitized[i] = sanitizeTerminalText(part, true)
	}
	return fmt.Sprintf("approve %s %s  [y] once  [n] deny", tier, strings.Join(sanitized, " "))
}

type screenParams struct {
	view          *viewState
	width         int
	height        int
	input         []rune
	cursor        int
	approval      *approvalReq
	scroll        int
	spinner       int
	version       string
	providerLabel string
	sessionLabel  string
}

func renderScreen(p screenParams) ([]string, int, int) {
	W := max(24, p.width)
	H := max(6, p.height)
	lines := make([]string, H)
	cleanVersion := sanitizeTerminalText(p.version, true)
	cleanProvider := sanitizeTerminalText(p.providerLabel, true)
	cleanSession := sanitizeTerminalText(p.sessionLabel, true)
	headerText := " jjh " + cleanVersion
	if cleanProvider != "" {
		headerText += "  ·  " + cleanProvider
	}
	if cleanSession != "" {
		headerText += "  ·  " + cleanSession
	}
	lines[0] = paint(inverse+";"+bold, padRight(truncateText(headerText, W), W))

	bodyBottom := H - 3
	if p.approval != nil {
		bodyBottom = H - 4
	}
	bodyHeight := max(1, bodyBottom-1)
	body := renderBody(p.view, W)
	maxScroll := max(0, len(body)-bodyHeight)
	offset := min(max(0, p.scroll), maxScroll)
	end := len(body) - offset
	start := max(0, end-bodyHeight)
	visible := body[start:end]
	for i, line := range visible {
		lines[1+i] = line
	}

	if p.approval != nil {
		lines[H-4] = paint(bold+";"+yellow, " "+padRight(truncateText(describeApproval(p.approval), W-1), W-1))
	}

	available := W - 2
	cursor := min(max(0, p.cursor), len(p.input))
	runes := make([]rune, len(p.input))
	widths := make([]int, len(p.input))
	for i, r := range p.input {
		if r == '\t' {
			r = ' '
		}
		runes[i] = r
		widths[i] = runeWidth(r)
	}
	windowStart := 0
	beforeCursor := 0
	for i := 0; i < cursor; i++ {
		beforeCursor += widths[i]
	}
	for windowStart < cursor && beforeCursor > available {
		beforeCursor -= widths[windowStart]
		windowStart++
	}
	windowEnd := windowStart
	used := 0
	for windowEnd < len(runes) && used+widths[windowEnd] <= available {
		used += widths[windowEnd]
		windowEnd++
	}
	visibleInput := sanitizeTerminalText(string(runes[windowStart:windowEnd]), true)
	lines[H-2] = paint(bold+";"+magenta, "❯ ") + visibleInput
	cursorCol := min(W-1, 2+beforeCursor)

	u := p.view.Usage
	left := " ready"
	if p.view.Running {
		left = spinnerFrames[abs(p.spinner)%len(spinnerFrames)] + " working… (Ctrl+C abort)"
	}
	right := fmt.Sprintf("turn %d step %d · in %d out %d", p.view.Turn, p.view.Step, u.Input, u.Output)
	if u.CacheRead != 0 {
		right += fmt.Sprintf(" cache %d", u.CacheRead)
	}
	right += " · /help "
	gap := max(1, W-displayWidth(left)-displayWidth(right))
	statusText := padRight(truncateText(left+strings.Repeat(" ", gap)+right, W), W)
	lines[H-1] = paint(inverse+";"+dim, statusText)

	return lines, H - 2, cursorCol
}

func abs(n int) int {
	if n < 0 {
		return -n
	}
	return n
}
