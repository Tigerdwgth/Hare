// 一次传输只接受一条 Tailcat TCP 连接。每个 JSON 行后面紧跟 size 字节原文。
// 接收方落盘最后一个文件后回执，发送方收到回执才算成功。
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
	"sync/atomic"
	"syscall"
	"time"
)

type fileHeader struct {
	Name string `json:"name"`
	Size int64  `json:"size"`
	Last bool   `json:"last"`
}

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

func writeFiles(c net.Conn, files []string) error {
	enc := json.NewEncoder(c)
	for i, path := range files {
		file, err := os.Open(path)
		if err != nil {
			return err
		}
		info, err := file.Stat()
		if err == nil {
			fmt.Printf("发送 %s (%d 字节)\n", info.Name(), info.Size())
			err = enc.Encode(fileHeader{Name: info.Name(), Size: info.Size(), Last: i == len(files)-1})
			if err == nil {
				_, err = io.CopyN(c, file, info.Size())
			}
		}
		file.Close()
		if err != nil {
			return fmt.Errorf("发送 %s 失败：%w", path, err)
		}
	}
	c.SetReadDeadline(time.Now().Add(30 * time.Second))
	var ack [1]byte
	if _, err := io.ReadFull(c, ack[:]); err != nil || ack[0] != 1 {
		return errors.New("未收到保存确认，请在接收端检查文件")
	}
	return nil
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

func readFiles(c net.Conn, dir string, expected []fileHeader) error {
	in := bufio.NewReader(c)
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
		path, err := saveFile(dir, h, in)
		if err != nil {
			return err
		}
		fmt.Printf("已保存 %s (%d 字节)\n", path, h.Size)
		if h.Last {
			break
		}
	}
	if _, err := c.Write([]byte{1}); err != nil {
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
