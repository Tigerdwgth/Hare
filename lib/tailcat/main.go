// Hare 的 Tailcat 端点。父进程在 stdin 写一行 JSON，关闭管道即结束隧道。
package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/netip"
	"os"
	"time"

	"github.com/tailscale/tailcat"
	"go4.org/mem"
	"golang.org/x/crypto/scrypt"
	"tailscale.com/types/key"
	"tailscale.com/types/logger"
)

const (
	port = 7383
	// 新机和旧机可能相隔很远，不能各自选择最近的会合区。
	region = 302 // Tailcat SFO
)

type request struct {
	Code     string
	Address  tailcat.Addr
	Identity *tailcat.PrivateKey
	Port     int
	Files    []string
	Dir      string
	Expected []fileHeader
}

// 两端只约定一次性 Key 和会合区。长期入口的私钥和 PSK 独立随机生成。
func meeting(code string) (*tailcat.PrivateKey, error) {
	raw, err := scrypt.Key([]byte(code), []byte("hare/tailcat/pair/v1"), 32768, 8, 1, 64)
	if err != nil {
		return nil, err
	}
	raw[0] &= 248
	raw[31] = raw[31]&127 | 64
	k := key.NodePrivateFromRaw32(mem.B(raw[:32]))
	return &tailcat.PrivateKey{Private: k, Public: tailcat.ConnInfo{
		ServerPublic:      tailcat.NodePublic{NodePublic: k.Public()},
		ServerDiscoPublic: tailcat.DiscoPublicForNode(k),
		PresharedKey:      tailcat.PresharedKey(raw[32:]),
		RegionID:          region,
	}}, nil
}

func server(k *tailcat.PrivateKey, accept func(net.Conn)) *tailcat.Server {
	return &tailcat.Server{Key: k.Private, PresharedKey: k.Public.PresharedKey, RegionID: k.Public.RegionID, Logf: logger.Discard,
		OnTCP: func(p uint16) func(net.Conn) {
			if p == port {
				return accept
			}
			return nil
		}}
}

func client(addr tailcat.Addr) *tailcat.Client {
	c := tailcat.NewClient(addr)
	c.Logf = logger.Discard
	return c
}

func local(p int) string { return fmt.Sprintf("127.0.0.1:%d", p) }

func offer(r request) error {
	k, err := meeting(r.Code)
	if err != nil {
		return err
	}
	done := make(chan struct{}, 1)
	s := server(k, func(c net.Conn) {
		defer c.Close()
		c.SetDeadline(time.Now().Add(10 * time.Second))
		if _, err := fmt.Fprintln(c, r.Address); err != nil {
			return
		}
		var ack [1]byte
		if _, err := io.ReadFull(c, ack[:]); err == nil && ack[0] == 1 {
			select {
			case done <- struct{}{}:
			default:
			}
		}
	})
	if err := s.Start(); err != nil {
		return err
	}
	defer s.Close()
	fmt.Println("ready")
	select {
	case <-done:
		return nil
	case <-time.After(5 * time.Minute):
		return errors.New("配对超时，请重新开启配对")
	}
}

func dialMeeting(ctx context.Context, cl *tailcat.Client) (net.Conn, error) {
	ctx, cancel := context.WithTimeout(ctx, 90*time.Second)
	defer cancel()
	for ctx.Err() == nil {
		conn, err := cl.DialTCPPort(ctx, port)
		if err == nil {
			return conn, nil
		}
		select {
		case <-time.After(time.Second):
		case <-ctx.Done():
		}
	}
	return nil, fmt.Errorf("找不到配对端，请确认两端的 Key 和 DERP 连通性 (%w)", ctx.Err())
}

func receive(code string) error {
	k, err := meeting(code)
	if err != nil {
		return err
	}
	cl := client(k.Public.Addr())
	defer cl.Close()
	conn, err := dialMeeting(context.Background(), cl)
	if err != nil {
		return err
	}
	defer conn.Close()
	conn.SetDeadline(time.Now().Add(10 * time.Second))
	in := bufio.NewScanner(conn)
	if !in.Scan() {
		return errors.New("没有收到入口地址")
	}
	addr := tailcat.Addr(in.Text())
	if _, err := tailcat.ParseAddr(addr); err != nil {
		return errors.New("入口地址无效")
	}
	if _, err := conn.Write([]byte{1}); err != nil {
		return err
	}
	// 等对端收到应答。对端关闭整个隧道时可能没有 TCP FIN。
	conn.SetReadDeadline(time.Now().Add(time.Second))
	io.Copy(io.Discard, conn)
	fmt.Println(addr)
	return nil
}

func serve(r request) error {
	s := server(r.Identity, func(c net.Conn) {
		defer c.Close()
		dst, err := net.DialTimeout("tcp", local(r.Port), 5*time.Second)
		if err != nil {
			return
		}
		defer dst.Close()
		tailcat.ProxyConns(c, dst)
	})
	if err := s.Start(); err != nil {
		return err
	}
	defer s.Close()
	fmt.Println(s.TailcatAddr())
	select {}
}

func reportPath(cl *tailcat.Client, out io.Writer) {
	last := ""
	for {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		result, err := cl.DiscoPing(ctx)
		cancel()
		path := "等待对端"
		if err == nil {
			path = "DERP 中继"
			if result.Endpoint != "" {
				path = "UDP 直连"
				if endpoint, err := netip.ParseAddrPort(result.Endpoint); err == nil {
					if endpoint.Addr().IsPrivate() {
						path += "（私网地址）"
					} else if netip.MustParsePrefix("100.64.0.0/10").Contains(endpoint.Addr()) {
						path += "（共享地址段）"
					}
				}
			}
		}
		if last != path {
			fmt.Fprintln(out, path)
			last = path
		}
		if err != nil {
			cl.Ping(context.Background())
		}
		if err == nil && result.Endpoint != "" {
			time.Sleep(30 * time.Second)
		} else {
			time.Sleep(3 * time.Second)
		}
	}
}

func forward(r request) error {
	ln, err := net.Listen("tcp", local(r.Port))
	if err != nil {
		return err
	}
	defer ln.Close()
	cl := client(r.Address)
	defer cl.Close()
	fmt.Println(ln.Addr().(*net.TCPAddr).Port)
	go reportPath(cl, os.Stderr)
	for {
		c, err := ln.Accept()
		if err != nil {
			return err
		}
		go func() {
			defer c.Close()
			ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
			defer cancel()
			dst, err := cl.DialTCPPort(ctx, port)
			if err != nil {
				return
			}
			defer dst.Close()
			tailcat.ProxyConns(c, dst)
		}()
	}
}

func run(mode string, r request) error {
	switch mode {
	case "send":
		return sendFiles(r)
	case "init":
		k := tailcat.NewPrivateKey()
		k.Public.RegionID = region
		return json.NewEncoder(os.Stdout).Encode(k)
	case "serve":
		return serve(r)
	case "offer":
		return offer(r)
	case "receive":
		return receive(r.Code)
	case "forward":
		return forward(r)
	}
	return errors.New("unknown mode")
}

func main() {
	log.SetFlags(0)
	var r request
	in := bufio.NewReader(os.Stdin)
	line, err := in.ReadBytes('\n')
	if len(os.Args) != 2 || err != nil || json.Unmarshal(line, &r) != nil {
		log.Fatal("invalid request")
	}
	if os.Args[1] == "recv" {
		if err := receiveFiles(r, in); err != nil {
			log.Fatal(err)
		}
		return
	}
	go func() { io.Copy(io.Discard, in); os.Exit(0) }()
	if err := run(os.Args[1], r); err != nil {
		log.Fatal(err)
	}
}
