package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"io"
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestFileBatch(t *testing.T) {
	src, dir := t.TempDir(), t.TempDir()
	data := bytes.Repeat([]byte{0, 1, 255, '\n'}, 16385)
	name := "图 1.bin"
	file, empty := filepath.Join(src, name), filepath.Join(src, "empty")
	if err := os.WriteFile(file, data, 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(empty, nil, 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, name), []byte("old"), 0600); err != nil {
		t.Fatal(err)
	}
	tx, rx := net.Pipe()
	defer rx.Close()
	tx.SetDeadline(time.Now().Add(5 * time.Second))
	rx.SetDeadline(time.Now().Add(5 * time.Second))
	sent := make(chan error, 1)
	go func() {
		defer tx.Close()
		sent <- writeFiles(tx, []string{file, empty, file})
	}()
	if err := readFiles(rx, dir, nil); err != nil {
		t.Fatal(err)
	}
	if err := <-sent; err != nil {
		t.Fatal(err)
	}
	for name, want := range map[string][]byte{name: []byte("old"), "图 1-1.bin": data, "图 1-2.bin": data, "empty": nil} {
		got, err := os.ReadFile(filepath.Join(dir, name))
		if err != nil || !bytes.Equal(got, want) {
			t.Fatalf("%s: size=%d err=%v", name, len(got), err)
		}
	}
}

func TestIncompleteFile(t *testing.T) {
	dir := t.TempDir()
	_, err := saveFile(dir, fileHeader{Name: "short", Size: 100}, strings.NewReader("partial"))
	if err == nil {
		t.Fatal("accepted truncated file")
	}
	if files, err := os.ReadDir(dir); err != nil || len(files) != 0 {
		t.Fatalf("leftover files %v: %v", files, err)
	}
}

func TestInvalidHeader(t *testing.T) {
	dir := t.TempDir()
	for _, h := range []fileHeader{{Name: "../outside"}, {Name: "sub/file"}, {Name: "."}, {Name: "bad", Size: -1}} {
		if _, err := saveFile(dir, h, strings.NewReader("")); err == nil {
			t.Fatalf("accepted %v", h)
		}
	}
}

func TestMissingReceipt(t *testing.T) {
	file := filepath.Join(t.TempDir(), "file")
	if err := os.WriteFile(file, nil, 0600); err != nil {
		t.Fatal(err)
	}
	tx, rx := net.Pipe()
	defer tx.Close()
	go func() {
		defer rx.Close()
		rx.Read(make([]byte, 1024))
	}()
	if err := writeFiles(tx, []string{file}); err == nil || !strings.Contains(err.Error(), "确认") {
		t.Fatalf("missing receipt: %v", err)
	}
}

func TestUnapprovedFile(t *testing.T) {
	dir := t.TempDir()
	tx, rx := net.Pipe()
	defer rx.Close()
	go func() {
		defer tx.Close()
		tx.Write([]byte(`{"name":"other","size":0,"last":true}` + "\n"))
	}()
	err := readFiles(rx, dir, []fileHeader{{Name: "approved"}})
	if err == nil || !strings.Contains(err.Error(), "清单") {
		t.Fatalf("unexpected result: %v", err)
	}
	if files, err := os.ReadDir(dir); err != nil || len(files) != 0 {
		t.Fatalf("saved an unapproved file: %v", files)
	}
}

// slowConn 每次最多读 32 KiB，读一次歇一会。
type slowConn struct {
	net.Conn
	pause time.Duration
}

func (c slowConn) Read(p []byte) (int, error) {
	time.Sleep(c.pause)
	return c.Conn.Read(p[:min(len(p), 32<<10)])
}

// tcpPair 的发送端能把整个测试文件装进本地发送缓冲：写完时大部分数据还没送到。
func tcpPair(t *testing.T) (tx, rx net.Conn) {
	t.Helper()
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	tx, err = net.Dial("tcp", l.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	rx, err = l.Accept()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { tx.Close(); rx.Close() })
	tx.(*net.TCPConn).SetWriteBuffer(4 << 20)
	return tx, rx
}

func shortTimeouts(t *testing.T, progress, stall, silent time.Duration) {
	p, s, q := progressInterval, stallTimeout, silentTimeout
	progressInterval, stallTimeout, silentTimeout = progress, stall, silent
	t.Cleanup(func() { progressInterval, stallTimeout, silentTimeout = p, s, q })
}

func testFile(t *testing.T, size int) string {
	t.Helper()
	file := filepath.Join(t.TempDir(), "big.bin")
	if err := os.WriteFile(file, bytes.Repeat([]byte("hare"), size/4), 0600); err != nil {
		t.Fatal(err)
	}
	return file
}

func TestSlowLinkOutlivesStallTimeout(t *testing.T) {
	shortTimeouts(t, 20*time.Millisecond, 300*time.Millisecond, time.Minute)
	file, dir := testFile(t, 2<<20), t.TempDir()
	tx, rx := tcpPair(t)
	received := make(chan error, 1)
	start := time.Now()
	go func() { received <- readFiles(slowConn{rx, 20 * time.Millisecond}, dir, nil) }()
	if err := writeFiles(tx, []string{file}); err != nil {
		t.Fatalf("after %v: %v", time.Since(start), err)
	}
	if took := time.Since(start); took < 2*stallTimeout {
		t.Fatalf("link was not slow enough to test the timeout: %v", took)
	}
	tx.Close()
	if err := <-received; err != nil {
		t.Fatal(err)
	}
}

func TestStalledReceiver(t *testing.T) {
	shortTimeouts(t, 20*time.Millisecond, 200*time.Millisecond, time.Minute)
	tx, rx := tcpPair(t)
	go func() {
		bufio.NewReader(rx).ReadString('\n')
		rx.Write([]byte{progressByte}) // 之后不再读，也不再报
	}()
	start := time.Now()
	err := writeFiles(tx, []string{testFile(t, 64<<10)})
	if err == nil || !strings.Contains(err.Error(), "确认") {
		t.Fatalf("stalled receiver: %v", err)
	}
	if took := time.Since(start); took > 5*time.Second {
		t.Fatalf("took %v", took)
	}
}

// 旧接收方：不认识 progress，存完只回一个 1。
func TestOldReceiver(t *testing.T) {
	shortTimeouts(t, 20*time.Millisecond, 100*time.Millisecond, time.Minute)
	tx, rx := tcpPair(t)
	go func() {
		in := bufio.NewReader(slowConn{rx, 20 * time.Millisecond})
		line, _ := in.ReadBytes('\n')
		var h struct {
			Name string `json:"name"`
			Size int64  `json:"size"`
			Last bool   `json:"last"`
		}
		if json.Unmarshal(line, &h) != nil || !h.Last {
			rx.Close()
			return
		}
		io.CopyN(io.Discard, in, h.Size)
		rx.Write([]byte{1})
	}()
	if err := writeFiles(tx, []string{testFile(t, 1<<20)}); err != nil {
		t.Fatal(err)
	}
}

// 旧发送方：文件头没有 progress，读到的第一个字节必须就是 1。
func TestOldSender(t *testing.T) {
	shortTimeouts(t, time.Millisecond, 100*time.Millisecond, time.Minute)
	tx, rx := tcpPair(t)
	received := make(chan error, 1)
	go func() {
		defer rx.Close()
		received <- readFiles(slowConn{rx, 10 * time.Millisecond}, t.TempDir(), nil)
	}()
	body := bytes.Repeat([]byte("hare"), 64<<10)
	tx.Write([]byte(`{"name":"old.bin","size":262144,"last":true}` + "\n"))
	tx.Write(body)
	got, err := io.ReadAll(tx)
	if err != nil || !bytes.Equal(got, []byte{1}) {
		t.Fatalf("receipt %v: %v", got, err)
	}
	if err := <-received; err != nil {
		t.Fatal(err)
	}
}
