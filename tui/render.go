package main

import (
	"fmt"
	"regexp"
	"strings"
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

func truncateText(text string, width int) string {
	if width <= 0 {
		return ""
	}
	runes := []rune(text)
	if len(runes) <= width {
		return text
	}
	if width == 1 {
		return "…"
	}
	return string(runes[:width-1]) + "…"
}

func wrapText(text string, width int) []string {
	maxWidth := width
	if maxWidth < 1 {
		maxWidth = 1
	}
	normalized := strings.ReplaceAll(text, "\r\n", "\n")
	normalized = strings.ReplaceAll(normalized, "\r", "\n")
	var lines []string
	for _, raw := range strings.Split(normalized, "\n") {
		runes := []rune(raw)
		if len(runes) == 0 {
			lines = append(lines, "")
			continue
		}
		for i := 0; i < len(runes); i += maxWidth {
			end := i + maxWidth
			if end > len(runes) {
				end = len(runes)
			}
			lines = append(lines, string(runes[i:end]))
		}
	}
	return lines
}

func padRight(text string, width int) string {
	n := len([]rune(text))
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
			args := truncateText(argsRaw, max(8, W-16-len([]rune(name))))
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
	windowStart := 0
	if cursor > available {
		windowStart = cursor - available
	}
	windowEnd := min(len(p.input), windowStart+available)
	visibleInput := sanitizeTerminalText(string(p.input[windowStart:windowEnd]), true)
	lines[H-2] = paint(bold+";"+magenta, "❯ ") + visibleInput
	cursorCol := min(W-1, 2+(cursor-windowStart))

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
	gap := max(1, W-len([]rune(left))-len([]rune(right)))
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
