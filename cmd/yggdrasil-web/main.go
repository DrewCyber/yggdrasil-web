//go:build js && wasm

// Command yggdrasil-web is the in-browser Yggdrasil node. It runs inside a Web
// Worker and talks to the page through the API installed by internal/browser.
//
// It only builds for GOOS=js GOARCH=wasm; use `make build`.
package main

import "github.com/drewcyber/yggdrasil-web/internal/browser"

// Set with -ldflags "-X main.version=... -X main.upstreamVersion=...".
var (
	version         = "dev"
	upstreamVersion = "unknown"
)

func main() {
	browser.Install(version, upstreamVersion)
	select {} // the node is driven entirely by JS callbacks
}
