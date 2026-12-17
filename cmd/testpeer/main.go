// Command testpeer is a native Yggdrasil node for exercising the browser
// build: it listens for a WebSocket peering and echoes TCP on its Yggdrasil
// address.
//
//	testpeer -listen 'ws://127.0.0.1:9001?origin=*'
//
// Point the browser node at ws://127.0.0.1:9001 and use the echo test.
package main

import (
	"context"
	"fmt"
	"io"
	"net"
	"os"
	"os/signal"
	"strings"

	"flag"

	"github.com/drewcyber/yggdrasil-web/internal/node"
)

func main() {
	listen := flag.String("listen", "ws://127.0.0.1:9001?origin=*", "listener URI; ?origin=* lets browser pages connect")
	echo := flag.Int("echo", 8080, "port on the node's Yggdrasil address that echoes TCP; 0 disables")
	peers := flag.String("peers", "", "comma separated peering URIs to connect to")
	flag.Parse()

	var peerList []string
	for _, p := range strings.Split(*peers, ",") {
		if p = strings.TrimSpace(p); p != "" {
			peerList = append(peerList, p)
		}
	}
	n, err := node.New(node.Options{
		Listen: []string{*listen},
		Peers:  peerList,
	}, func(level, line string) { fmt.Printf("[%s] %s\n", level, line) })
	if err != nil {
		fmt.Fprintln(os.Stderr, "testpeer:", err)
		os.Exit(1)
	}
	fmt.Println("address:", n.Address())
	fmt.Println("subnet: ", n.Subnet())

	if *echo > 0 {
		target := net.JoinHostPort(n.Address(), fmt.Sprint(*echo))
		ln, err := n.ListenTCP(target)
		if err != nil {
			fmt.Fprintln(os.Stderr, "testpeer: listen for echo:", err)
			os.Exit(1)
		}
		go func() {
			for {
				conn, err := ln.Accept()
				if err != nil {
					return
				}
				fmt.Println("echo connection from", conn.RemoteAddr())
				go func() {
					defer conn.Close()
					_, _ = io.Copy(conn, conn)
				}()
			}
		}()
		fmt.Println("echo:   ", target)
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt)
	defer stop()
	<-ctx.Done()
	fmt.Println("stopping")
	_ = n.Stop()
}
