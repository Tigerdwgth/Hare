package main

import (
	"bytes"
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
