//go:build !js || !wasm

package main

import (
	"fmt"
	"os"
)

func main() {
	fmt.Fprintln(os.Stderr, "cmd/yggdrasil-web is a GOOS=js GOARCH=wasm program: build it with `make build`")
	os.Exit(2)
}
