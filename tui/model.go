package main

import (
	"strings"
	"time"

	tea "charm.land/bubbletea/v2"
)

type tickMsg struct{}

func tickCmd() tea.Cmd {
	return tea.Tick(90*time.Millisecond, func(time.Time) tea.Msg {
		return tickMsg{}
	})
}

type model struct {
	snap      snapshotMsg
	out       *protoWriter
	input     []rune
	cursor    int
	history   []string
	histIndex int
	histDraft string
	scroll    int
	spinner   int
	ticking   bool
	width     int
	height    int
	exiting   bool
}

func newModel(snap snapshotMsg, out *protoWriter) *model {
	if snap.View == nil {
		snap.View = &viewState{}
	}
	m := &model{snap: snap, out: out, width: 100, height: 30}
	if snap.Width > 0 {
		m.width = snap.Width
	}
	if snap.Height > 0 {
		m.height = snap.Height
	}
	return m
}

func (m *model) viewState() *viewState {
	if m.snap.View == nil {
		return &viewState{}
	}
	return m.snap.View
}

func (m *model) dimensions() (int, int) {
	w := m.width
	if w <= 0 {
		w = 100
	}
	h := m.height
	if h <= 0 {
		h = 30
	}
	return max(24, w), max(6, h)
}

func (m *model) bodyHeight() int {
	_, h := m.dimensions()
	bodyBottom := h - 3
	if m.snap.Approval != nil {
		bodyBottom = h - 4
	}
	return max(1, bodyBottom-1)
}

func (m *model) maxScroll() int {
	w, _ := m.dimensions()
	body := renderBody(m.viewState(), w)
	return max(0, len(body)-m.bodyHeight())
}

func (m *model) clampScroll() {
	if m.scroll < 0 {
		m.scroll = 0
	}
	if ms := m.maxScroll(); m.scroll > ms {
		m.scroll = ms
	}
}

func (m *model) Init() tea.Cmd {
	if m.viewState().Running {
		m.ticking = true
		return tickCmd()
	}
	return nil
}

func (m *model) Update(msg tea.Msg) (tea.Model, tea.Cmd) {
	switch msg := msg.(type) {
	case snapshotMsg:
		m.snap = msg
		if m.snap.View == nil {
			m.snap.View = &viewState{}
		}
		m.clampScroll()
		if m.viewState().Running && !m.ticking {
			m.ticking = true
			return m, tickCmd()
		}
		return m, nil
	case quitMsg:
		return m, tea.Quit
	case tickMsg:
		if !m.viewState().Running {
			m.ticking = false
			return m, nil
		}
		m.spinner++
		return m, tickCmd()
	case tea.WindowSizeMsg:
		if msg.Width > 0 {
			m.width = msg.Width
		}
		if msg.Height > 0 {
			m.height = msg.Height
		}
		m.clampScroll()
		return m, nil
	case tea.KeyPressMsg:
		return m.handleKey(msg)
	}
	return m, nil
}

func (m *model) handleKey(msg tea.KeyPressMsg) (tea.Model, tea.Cmd) {
	key := msg.String()
	if req := m.snap.Approval; req != nil {
		if key == "ctrl+c" {
			m.out.send(outbound{Type: "approval", Decision: "deny", Abort: true})
			return m, nil
		}
		if decision, ok := approvalChoice(key, req); ok {
			m.out.send(outbound{Type: "approval", Decision: decision})
		}
		return m, nil
	}
	v := m.viewState()
	switch key {
	case "ctrl+c":
		if v.Running {
			m.out.send(outbound{Type: "abort"})
		} else {
			m.requestExit()
		}
		return m, nil
	case "ctrl+d":
		if len(m.input) == 0 && !v.Running {
			m.requestExit()
		}
		return m, nil
	case "enter":
		m.submit()
		return m, nil
	case "backspace":
		if m.cursor > 0 {
			m.input = append(m.input[:m.cursor-1], m.input[m.cursor:]...)
			m.cursor--
		}
	case "delete":
		if m.cursor < len(m.input) {
			m.input = append(m.input[:m.cursor], m.input[m.cursor+1:]...)
		}
	case "left":
		if m.cursor > 0 {
			m.cursor--
		}
	case "right":
		if m.cursor < len(m.input) {
			m.cursor++
		}
	case "home", "ctrl+a":
		m.cursor = 0
	case "ctrl+u":
		m.input = append([]rune(nil), m.input[m.cursor:]...)
		m.cursor = 0
	case "end", "ctrl+e":
		m.cursor = len(m.input)
	case "ctrl+k":
		m.input = append([]rune(nil), m.input[:m.cursor]...)
		m.cursor = len(m.input)
	case "ctrl+w":
		i := m.cursor
		for i > 0 && isSpace(m.input[i-1]) {
			i--
		}
		for i > 0 && !isSpace(m.input[i-1]) {
			i--
		}
		m.input = append(m.input[:i], m.input[m.cursor:]...)
		m.cursor = i
	case "up":
		if !v.Running {
			m.browseHistory(-1)
		}
	case "down":
		if !v.Running {
			m.browseHistory(1)
		}
	case "pgup":
		_, h := m.dimensions()
		m.scroll += max(1, h/2)
		m.clampScroll()
	case "pgdown":
		_, h := m.dimensions()
		m.scroll = max(0, m.scroll-max(1, h/2))
		m.clampScroll()
	case "space":
		m.insertRunes([]rune(" "))
	default:
		if msg.Text != "" {
			m.insertRunes([]rune(msg.Text))
		}
	}
	return m, nil
}

func (m *model) insertRunes(rs []rune) {
	out := make([]rune, 0, len(m.input)+len(rs))
	out = append(out, m.input[:m.cursor]...)
	out = append(out, rs...)
	out = append(out, m.input[m.cursor:]...)
	m.input = out
	m.cursor += len(rs)
}

func (m *model) browseHistory(delta int) {
	if len(m.history) == 0 {
		return
	}
	if delta < 0 {
		if m.histIndex == len(m.history) {
			m.histDraft = string(m.input)
		}
		if m.histIndex > 0 {
			m.histIndex--
		}
	} else if m.histIndex < len(m.history) {
		m.histIndex++
	}
	text := m.histDraft
	if m.histIndex < len(m.history) {
		text = m.history[m.histIndex]
	}
	m.input = []rune(text)
	m.cursor = len(m.input)
}

func (m *model) submit() {
	if m.viewState().Running {
		return
	}
	text := strings.TrimSpace(string(m.input))
	if text == "" {
		return
	}
	m.history = append(m.history, text)
	m.histIndex = len(m.history)
	m.histDraft = ""
	m.input = nil
	m.cursor = 0
	m.scroll = 0
	m.out.send(outbound{Type: "submit", Text: text})
}

func (m *model) requestExit() {
	if m.exiting {
		return
	}
	m.exiting = true
	m.out.send(outbound{Type: "exit"})
}

func (m *model) View() tea.View {
	w, h := m.dimensions()
	lines, cursorRow, cursorCol := renderScreen(screenParams{
		view:          m.viewState(),
		width:         w,
		height:        h,
		input:         m.input,
		cursor:        m.cursor,
		approval:      m.snap.Approval,
		scroll:        m.scroll,
		spinner:       m.spinner,
		version:       m.snap.Version,
		providerLabel: m.snap.ProviderLabel,
		sessionLabel:  m.snap.SessionLabel,
	})
	v := tea.NewView(strings.Join(lines, "\n"))
	v.AltScreen = true
	if !m.viewState().Running {
		v.Cursor = tea.NewCursor(cursorCol, cursorRow)
	}
	return v
}

func approvalChoice(key string, req *approvalReq) (string, bool) {
	k := key
	if len(k) == 1 {
		k = strings.ToLower(k)
	}
	switch k {
	case "y":
		return "allow_once", true
	case "a":
		if req.Tier == "write" {
			return "allow_tool", true
		}
		return "allow_once", true
	case "p":
		if req.Tier == "write" {
			return "allow_path", true
		}
	case "n":
		return "deny", true
	case "enter", "esc":
		return "deny", true
	}
	return "", false
}

func isSpace(r rune) bool {
	return r == ' ' || r == '\t' || r == '\n' || r == '\r'
}
