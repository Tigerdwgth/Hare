// 一次传输只接受一条 Tailcat TCP 连接。每个 JSON 行后面紧跟 size 字节原文。
// 接收方落盘最后一个文件后回执 1，发送方收到回执才算成功。
// 发送方在文件头里带 progress 时，接收方在收取期间另外回写若干个 2：最后几 MB 还在本地发送缓冲里时，
// 发送方靠它分清「链路慢」与「链路断了」。旧接收方不认识这个字段，只回 1；旧发送方不带它，也只收到 1。
package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
)

type fileHeader struct {
	Name     string `json:"name"`
	Size     int64  `json:"size"`
	Last     bool   `json:"last"`
	Progress bool   `json:"progress,omitempty"`
}

const (
	savedByte    = 1
	progressByte = 2
)

// 测试会改小
var (
	progressInterval = 5 * time.Second
	stallTimeout     = 30 * time.Second // 全部写出之后，这么久没有新进度就算断了
	silentTimeout    = 5 * time.Minute  // 接收方从没报过进度（旧版本）
)

func sendFiles(r request) error {
	if len(r.Files) == 0 {
		return errors.New("请选择要发送的文件")
	}
	for _, path := range r.Files {
		info, err := os.Stat(path)
		if err != nil {
			return err
		}
		if !info.Mode().IsRegular() {
			return fmt.Errorf("%s 不是普通文件，目录请先打包", path)
		}
	}
	k, err := meeting("files/v1/" + r.Code)
	if err != nil {
		return err
	}
	var taken atomic.Bool
	started := make(chan struct{})
	done := make(chan error, 1)
	s := server(k, func(c net.Conn) {
		defer c.Close()
		if !taken.CompareAndSwap(false, true) {
			return
		}
		close(started)
		done <- writeFiles(c, r.Files)
	})
	if err := s.Start(); err != nil {
		return err
	}
	defer s.Close()
	fmt.Println("ready")
	select {
	case <-started:
		return <-done
	case <-time.After(5 * time.Minute):
		return errors.New("五分钟内无人接收，请重新发送")
	}
}

// receipt 从传输一开始就读接收方的回写，全部写出之后才计时。
type receipt struct {
	c                 net.Conn
	mu                sync.Mutex
	written, progress bool
	result            chan error
}

func awaitReceipt(c net.Conn) *receipt {
	r := &receipt{c: c, result: make(chan error, 1)}
	go func() {
		var b [1]byte
		for {
			if _, err := io.ReadFull(c, b[:]); err != nil || (b[0] != savedByte && b[0] != progressByte) {
				r.result <- errors.New("未收到保存确认，请在接收端检查文件")
				return
			}
			if b[0] == savedByte {
				r.result <- nil
				return
			}
			r.renew(func() { r.progress = true })
		}
	}()
	return r
}

func (r *receipt) renew(update func()) {
	r.mu.Lock()
	defer r.mu.Unlock()
	update()
	if !r.written {
		return
	}
	timeout := silentTimeout
	if r.progress {
		timeout = stallTimeout
	}
	r.c.SetReadDeadline(time.Now().Add(timeout))
}

func writeFiles(c net.Conn, files []string) error {
	saved := awaitReceipt(c)
	enc := json.NewEncoder(c)
	for i, path := range files {
		file, err := os.Open(path)
		if err != nil {
			return err
		}
		info, err := file.Stat()
		if err == nil {
			fmt.Printf("发送 %s (%d 字节)\n", info.Name(), info.Size())
			err = enc.Encode(fileHeader{Name: info.Name(), Size: info.Size(), Last: i == len(files)-1, Progress: true})
			if err == nil {
				_, err = io.CopyN(c, file, info.Size())
			}
		}
		file.Close()
		if err != nil {
			return fmt.Errorf("发送 %s 失败：%w", path, err)
		}
	}
	saved.renew(func() { saved.written = true })
	return <-saved.result
}

func receiveFiles(r request, parent io.Reader) error {
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()
	// 父进程退出或用户中断时，解除正在等待的读取，让临时文件正常清理。
	go func() { io.Copy(io.Discard, parent); cancel() }()
	if err := os.MkdirAll(r.Dir, 0700); err != nil {
		return err
	}
	k, err := meeting("files/v1/" + r.Code)
	if err != nil {
		return err
	}
	cl := client(k.Public.Addr())
	defer cl.Close()
	fmt.Println("ready")
	c, err := dialMeeting(ctx, cl)
	if err != nil {
		return err
	}
	defer c.Close()
	stop := context.AfterFunc(ctx, func() { c.Close() })
	defer stop()
	go reportPath(cl, os.Stdout)
	return readFiles(c, r.Dir, r.Expected)
}

type countingReader struct {
	io.Reader
	n atomic.Int64
}

func (r *countingReader) Read(p []byte) (int, error) {
	n, err := r.Reader.Read(p)
	r.n.Add(int64(n))
	return n, err
}

// reportProgress 立即报一次，之后隔一段时间收到了新数据就再报一次。返回的函数停掉它并等它退出。
func reportProgress(c net.Conn, received *atomic.Int64) func() {
	stop, stopped := make(chan struct{}), make(chan struct{})
	go func() {
		defer close(stopped)
		tick := time.NewTicker(progressInterval)
		defer tick.Stop()
		for last := int64(-1); ; {
			if n := received.Load(); n != last {
				last = n
				if _, err := c.Write([]byte{progressByte}); err != nil {
					return
				}
			}
			select {
			case <-stop:
				return
			case <-tick.C:
			}
		}
	}()
	return sync.OnceFunc(func() { close(stop); <-stopped })
}

func readFiles(c net.Conn, dir string, expected []fileHeader) error {
	src := &countingReader{Reader: c}
	in := bufio.NewReader(src)
	stopProgress := func() {}
	defer func() { stopProgress() }()
	reporting := false
	for {
		line, err := in.ReadBytes('\n')
		if err != nil {
			return fmt.Errorf("传输未完成：%w", err)
		}
		var h fileHeader
		if err := json.Unmarshal(line, &h); err != nil {
			return err
		}
		// 定向收件只保存终端确认过的文件，普通接收码不带清单。
		if expected != nil {
			if len(expected) == 0 || h.Name != expected[0].Name || h.Size != expected[0].Size || h.Last != (len(expected) == 1) {
				return errors.New("文件与已确认的清单不符，请重新发送")
			}
			expected = expected[1:]
		}
		if h.Progress && !reporting {
			reporting = true
			stopProgress = reportProgress(c, &src.n)
		}
		path, err := saveFile(dir, h, in)
		if err != nil {
			return err
		}
		fmt.Printf("已保存 %s (%d 字节)\n", path, h.Size)
		if h.Last {
			break
		}
	}
	stopProgress()
	if _, err := c.Write([]byte{savedByte}); err != nil {
		return err
	}
	// 留给对端时间读回执。关闭 Tailcat 会连同未发完的 TCP 包一起丢弃。
	c.SetReadDeadline(time.Now().Add(2 * time.Second))
	in.ReadByte()
	return nil
}

func saveFile(dir string, h fileHeader, src io.Reader) (string, error) {
	if h.Size < 0 || !filepath.IsLocal(h.Name) || filepath.Base(h.Name) != h.Name || h.Name == "." {
		return "", errors.New("文件名或长度无效")
	}
	tmp, err := os.CreateTemp(dir, ".hare-*.part")
	if err != nil {
		return "", err
	}
	defer os.Remove(tmp.Name())
	_, err = io.CopyN(tmp, src, h.Size)
	closeErr := tmp.Close()
	if err != nil {
		return "", fmt.Errorf("%s 接收未完成：%w", h.Name, err)
	}
	if closeErr != nil {
		return "", closeErr
	}

	// 同目录硬链接一次性发布完整文件，重名时保留两份。
	ext := filepath.Ext(h.Name)
	if ext == h.Name {
		ext = ""
	}
	name := h.Name
	for n := 1; ; n++ {
		dst := filepath.Join(dir, name)
		err := os.Link(tmp.Name(), dst)
		if !errors.Is(err, os.ErrExist) {
			return dst, err
		}
		name = fmt.Sprintf("%s-%d%s", strings.TrimSuffix(h.Name, ext), n, ext)
	}
}
