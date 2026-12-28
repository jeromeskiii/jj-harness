package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"io"
	"net"
	"sync"
)

type draftTool struct {
	Name    string `json:"name"`
	ArgsRaw string `json:"argsRaw"`
}

type usage struct {
	Input     int `json:"input"`
	Output    int `json:"output"`
	CacheRead int `json:"cacheRead"`
}

type block struct {
	Role    string `json:"role"`
	Text    string `json:"text,omitempty"`
	CallID  string `json:"callId,omitempty"`
	Name    string `json:"name,omitempty"`
	ArgsRaw string `json:"argsRaw,omitempty"`
	State   string `json:"state,omitempty"`
	Summary string `json:"summary,omitempty"`
	Detail  string `json:"detail,omitempty"`
}

type viewState struct {
	Blocks     []block     `json:"blocks"`
	Draft      string      `json:"draft"`
	DraftTools []draftTool `json:"draftTools"`
	Running    bool        `json:"running"`
	Turn       int         `json:"turn"`
	Step       int         `json:"step"`
	StopReason *string     `json:"stopReason"`
	Usage      usage       `json:"usage"`
}

type approvalReq struct {
	Tier string   `json:"tier"`
	Tool string   `json:"tool"`
	Path string   `json:"path,omitempty"`
	Argv []string `json:"argv,omitempty"`
}

type snapshotMsg struct {
	Version       string       `json:"version"`
	ProviderLabel string       `json:"providerLabel"`
	SessionLabel  string       `json:"sessionLabel"`
	View          *viewState   `json:"view"`
	Approval      *approvalReq `json:"approval"`
	Width         int          `json:"width"`
	Height        int          `json:"height"`
}

type quitMsg struct {
	Code int `json:"code"`
}

type outbound struct {
	Type     string `json:"type"`
	Text     string `json:"text,omitempty"`
	Decision string `json:"decision,omitempty"`
	Abort    bool   `json:"abort,omitempty"`
	Token    string `json:"token,omitempty"`
}

func dialProtocol(addr, token string) (net.Conn, error) {
	conn, err := net.Dial("tcp", addr)
	if err != nil {
		return nil, err
	}
	hello, err := json.Marshal(outbound{Type: "hello", Token: token})
	if err != nil {
		_ = conn.Close()
		return nil, err
	}
	if _, err := conn.Write(append(hello, '\n')); err != nil {
		_ = conn.Close()
		return nil, err
	}
	return conn, nil
}

type protoWriter struct {
	mu sync.Mutex
	w  io.Writer
}

func (p *protoWriter) send(msg outbound) {
	if p == nil || p.w == nil {
		return
	}
	data, err := json.Marshal(msg)
	if err != nil {
		return
	}
	data = append(data, '\n')
	p.mu.Lock()
	_, _ = p.w.Write(data)
	p.mu.Unlock()
}

func readMessage(r *bufio.Reader) (any, bool) {
	for {
		line, err := r.ReadBytes('\n')
		if len(line) == 0 && err != nil {
			return nil, false
		}
		trimmed := bytes.TrimSpace(line)
		if len(trimmed) > 0 {
			var env struct {
				Type string `json:"type"`
			}
			if json.Unmarshal(trimmed, &env) == nil {
				switch env.Type {
				case "snapshot":
					var msg snapshotMsg
					if json.Unmarshal(trimmed, &msg) == nil {
						return msg, true
					}
				case "quit":
					var msg quitMsg
					if json.Unmarshal(trimmed, &msg) == nil {
						return msg, true
					}
				}
			}
		}
		if err != nil {
			return nil, false
		}
	}
}
