//go:build js && wasm

// Package browser exposes the node to the worker script as globalThis.yggdrasil,
// an object whose methods return promises of JSON strings. Log lines leave
// through globalThis.yggdrasilLog(level, line), and globalThis.yggdrasilReady()
// is called as soon as the methods are in place.
package browser

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"sync"
	"syscall/js"
	"time"

	"github.com/drewcyber/yggdrasil-web/internal/node"
)

const echoTimeout = 30 * time.Second

var (
	mu      sync.Mutex
	current *node.Node
)

// Install publishes the API.
func Install(version, upstreamVersion string) {
	api := js.Global().Get("Object").New()
	bind := func(name string, fn func(args []js.Value) (any, error)) {
		api.Set(name, promise(fn))
	}

	bind("version", func([]js.Value) (any, error) {
		return map[string]string{"version": version, "upstream": upstreamVersion}, nil
	})
	bind("start", start)
	bind("stop", stop)
	bind("status", status)
	bind("addPeer", peerAction("add"))
	bind("removePeer", peerAction("remove"))
	bind("echo", echo)

	js.Global().Set("yggdrasil", api)
	if ready := js.Global().Get("yggdrasilReady"); ready.Type() == js.TypeFunction {
		ready.Invoke()
	}
}

func start(args []js.Value) (any, error) {
	var in struct {
		PrivateKey string         `json:"privateKey"`
		Peers      []string       `json:"peers"`
		NodeInfo   map[string]any `json:"nodeInfo"`
	}
	if err := decode(args, &in); err != nil {
		return nil, err
	}
	key, err := node.DecodeKey(in.PrivateKey)
	if err != nil {
		return nil, err
	}

	mu.Lock()
	defer mu.Unlock()
	if current != nil {
		return nil, errors.New("the node is already running")
	}
	n, err := node.New(node.Options{PrivateKey: key, Peers: in.Peers, NodeInfo: in.NodeInfo}, logLine)
	if err != nil {
		return nil, err
	}
	current = n
	return n.Identity(), nil
}

func stop([]js.Value) (any, error) {
	mu.Lock()
	defer mu.Unlock()
	if current == nil {
		return nil, errors.New("the node is not running")
	}
	if err := current.Stop(); err != nil {
		return nil, err
	}
	current = nil
	return true, nil
}

func status([]js.Value) (any, error) {
	n := running()
	if n == nil {
		return node.Status{Running: false, Peers: []node.Peer{}}, nil
	}
	return n.Status(), nil
}

func peerAction(action string) func([]js.Value) (any, error) {
	return func(args []js.Value) (any, error) {
		var in struct {
			URI string `json:"uri"`
		}
		if err := decode(args, &in); err != nil {
			return nil, err
		}
		if in.URI == "" {
			return nil, errors.New("uri is required")
		}
		n := running()
		if n == nil {
			return nil, errors.New("the node is not running")
		}
		var err error
		if action == "add" {
			err = n.AddPeer(in.URI)
		} else {
			err = n.RemovePeer(in.URI)
		}
		if err != nil {
			return nil, err
		}
		return n.Status(), nil
	}
}

func echo(args []js.Value) (any, error) {
	var in struct {
		Address string `json:"address"`
		Payload string `json:"payload"`
	}
	if err := decode(args, &in); err != nil {
		return nil, err
	}
	n := running()
	if n == nil {
		return nil, errors.New("the node is not running")
	}
	ctx, cancel := context.WithTimeout(context.Background(), echoTimeout)
	defer cancel()
	rtt, err := n.Echo(ctx, in.Address, in.Payload)
	if err != nil {
		return nil, err
	}
	return map[string]float64{"rttMs": float64(rtt.Microseconds()) / 1000}, nil
}

func running() *node.Node {
	mu.Lock()
	defer mu.Unlock()
	return current
}

func logLine(level, line string) {
	if log := js.Global().Get("yggdrasilLog"); log.Type() == js.TypeFunction {
		log.Invoke(level, line)
	}
}

// promise runs fn off the JS call stack and settles a promise with its JSON
// encoded result, so that slow calls do not block the event loop.
func promise(fn func(args []js.Value) (any, error)) js.Func {
	return js.FuncOf(func(this js.Value, args []js.Value) any {
		settle := js.FuncOf(func(this js.Value, promiseArgs []js.Value) any {
			go func() {
				value, err := fn(args)
				if err == nil {
					var raw []byte
					if raw, err = json.Marshal(value); err == nil {
						promiseArgs[0].Invoke(string(raw))
						return
					}
				}
				promiseArgs[1].Invoke(js.Global().Get("Error").New(err.Error()))
			}()
			return nil
		})
		defer settle.Release()
		return js.Global().Get("Promise").New(settle)
	})
}

func decode(args []js.Value, v any) error {
	if len(args) == 0 || args[0].Type() != js.TypeObject {
		return errors.New("an options object is required")
	}
	raw := js.Global().Get("JSON").Call("stringify", args[0]).String()
	if err := json.Unmarshal([]byte(raw), v); err != nil {
		return fmt.Errorf("invalid options: %w", err)
	}
	return nil
}
