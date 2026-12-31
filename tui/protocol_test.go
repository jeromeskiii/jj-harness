package main

import (
	"bufio"
	"encoding/json"
	"net"
	"strings"
	"testing"
	"time"
)

func TestDialProtocolSendsHelloAndReadsSnapshot(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	helloCh := make(chan outbound, 1)
	go func() {
		conn, err := ln.Accept()
		if err != nil {
			return
		}
		defer conn.Close()
		line, err := bufio.NewReader(conn).ReadBytes('\n')
		if err != nil {
			return
		}
		var hello outbound
		_ = json.Unmarshal([]byte(strings.TrimSpace(string(line))), &hello)
		helloCh <- hello
		_, _ = conn.Write([]byte(`{"type":"snapshot","version":"1","view":{"running":false}}` + "\n"))
	}()
	conn, err := dialProtocol(ln.Addr().String(), "tok-abc")
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	select {
	case hello := <-helloCh:
		if hello.Type != "hello" || hello.Token != "tok-abc" {
			t.Fatalf("hello = %+v", hello)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for hello")
	}
	msg, ok := readMessage(bufio.NewReader(conn))
	if !ok {
		t.Fatal("expected snapshot")
	}
	snap, ok := msg.(snapshotMsg)
	if !ok || snap.Version != "1" {
		t.Fatalf("snapshot = %+v", msg)
	}
}

func TestReadMessageSkipsOversizedLine(t *testing.T) {
	oversized := strings.Repeat("a", maxProtocolLineBytes+128) + "\n"
	valid := `{"type":"quit","code":7}` + "\n"
	r := bufio.NewReader(strings.NewReader(oversized + valid))
	msg, ok := readMessage(r)
	if !ok {
		t.Fatal("expected valid message after oversized line")
	}
	quit, ok := msg.(quitMsg)
	if !ok || quit.Code != 7 {
		t.Fatalf("quit = %+v", msg)
	}
}
