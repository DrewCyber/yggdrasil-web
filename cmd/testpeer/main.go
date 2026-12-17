// Command testpeer is a native Yggdrasil node for exercising the browser
// build: it listens for a WebSocket peering and answers pings on its
// Yggdrasil address.
//
//	testpeer -listen 'ws://127.0.0.1:9001?origin=*'
//
// Point the browser node at ws://127.0.0.1:9001 and ping the address it
// prints.
package main

import (
	"context"
	"flag"
	"fmt"
	"os"
	"os/signal"
	"strings"

	"github.com/drewcyber/yggdrasil-web/internal/node"
)

func main() {
	listen := flag.String("listen", "ws://127.0.0.1:9001?origin=*", "listener URI; ?origin=* lets browser pages connect")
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

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt)
	defer stop()
	<-ctx.Done()
	fmt.Println("stopping")
	_ = n.Stop()
}
