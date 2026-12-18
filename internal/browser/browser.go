//go:build js && wasm

// Package browser exposes the node to the worker script as globalThis.yggdrasil,
// an object whose methods return promises of JSON strings. Log lines leave
// through globalThis.yggdrasilLog(level, line), asynchronous events as JSON
// through globalThis.yggdrasilEvent(event), and globalThis.yggdrasilReady() is
// called as soon as the methods are in place.
package browser

import (
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"
	"syscall/js"
	"time"

	"github.com/drewcyber/yggdrasil-web/internal/node"
)

var (
	mu      sync.Mutex
	current *node.Node
)

// Install publishes the API.
func Install(version, upstreamVersion string) {
	api := js.Global().Get("Object").New()
	bind := func(name string, fn func(args []js.Value) (any, error)) {
		api.Set(name, promise(func(args []js.Value, done func(any, error)) { done(fn(args)) }))
	}

	bind("version", func([]js.Value) (any, error) {
		return map[string]string{"version": version, "upstream": upstreamVersion}, nil
	})
	bind("start", start)
	bind("stop", stop)
	bind("status", status)
	bind("addPeer", peerAction("add"))
	bind("removePeer", peerAction("remove"))
	bind("pingStop", pingStop)
	// ping settles only once its session has ended.
	api.Set("ping", promise(ping))
	bind("forwardStart", forwardStart)
	bind("forwardStop", forwardStop)
	bind("fetch", fetch)
	bind("resolve", resolve)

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

// ping starts a ping session and settles with a node.PingSummary once the
// session has ended. Every probe reaches the page first, as a "ping" event.
// count is the number of probes, zero meaning until pingStop; the timeouts
// are in milliseconds and zero picks the defaults.
func ping(args []js.Value, done func(any, error)) {
	var in struct {
		Address    string `json:"address"`
		Count      int    `json:"count"`
		TimeoutMs  int    `json:"timeoutMs"`
		IntervalMs int    `json:"intervalMs"`
	}
	if err := decode(args, &in); err != nil {
		done(nil, err)
		return
	}
	n := running()
	if n == nil {
		done(nil, errors.New("the node is not running"))
		return
	}
	opts := node.PingOptions{
		Count:    in.Count,
		Timeout:  time.Duration(in.TimeoutMs) * time.Millisecond,
		Interval: time.Duration(in.IntervalMs) * time.Millisecond,
	}
	events := make(chan node.PingEvent, 16)
	if err := n.StartPing(in.Address, opts, func(event node.PingEvent) { events <- event }); err != nil {
		done(nil, err)
		return
	}

	var summary node.PingSummary
	for event := range events {
		emit("ping", event)
		summary.Add(event)
		if event.Done {
			break
		}
	}
	done(summary, nil)
}

func pingStop([]js.Value) (any, error) {
	n := running()
	if n == nil {
		return nil, errors.New("the node is not running")
	}
	n.StopPing()
	return true, nil
}

// forwardStart forwards a local TCP port through the node: the websocat at
// url offers the node each client it gets on that port, and the node connects
// the client to target, an "[address]:port" on the Yggdrasil network.
func forwardStart(args []js.Value) (any, error) {
	var in struct {
		URL    string `json:"url"`
		Target string `json:"target"`
	}
	if err := decode(args, &in); err != nil {
		return nil, err
	}
	n := running()
	if n == nil {
		return nil, errors.New("the node is not running")
	}
	opts := node.ForwardOptions{URL: strings.TrimSpace(in.URL), Target: strings.TrimSpace(in.Target)}
	if err := n.StartForward(opts); err != nil {
		return nil, err
	}
	return n.Status(), nil
}

func forwardStop([]js.Value) (any, error) {
	n := running()
	if n == nil {
		return nil, errors.New("the node is not running")
	}
	n.StopForward()
	return n.Status(), nil
}

// fetch performs one request to a server on the network, as node.Fetch
// describes it. body is base64 encoded.
func fetch(args []js.Value) (any, error) {
	var in struct {
		Method  string            `json:"method"`
		URL     string            `json:"url"`
		Headers map[string]string `json:"headers"`
		Body    []byte            `json:"body"`
	}
	if err := decode(args, &in); err != nil {
		return nil, err
	}
	n := running()
	if n == nil {
		return nil, errors.New("the node is not running")
	}
	return n.Fetch(node.HTTPRequest{
		Method:  in.Method,
		URL:     strings.TrimSpace(in.URL),
		Headers: in.Headers,
		Body:    in.Body,
	})
}

// resolve gives the addresses of a name on the network, as node.Resolve
// finds them.
func resolve(args []js.Value) (any, error) {
	var in struct {
		Name string `json:"name"`
	}
	if err := decode(args, &in); err != nil {
		return nil, err
	}
	n := running()
	if n == nil {
		return nil, errors.New("the node is not running")
	}
	return n.Resolve(in.Name)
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

// event is an asynchronous report to the page; Type tells the kinds apart.
type event struct {
	Type string `json:"type"`
	Data any    `json:"data"`
}

func emit(kind string, data any) {
	fn := js.Global().Get("yggdrasilEvent")
	if fn.Type() != js.TypeFunction {
		return
	}
	raw, err := json.Marshal(event{Type: kind, Data: data})
	if err != nil {
		return
	}
	fn.Invoke(string(raw))
}

// promise returns a function for the API: it runs fn off the JS call stack,
// so that slow calls do not block the event loop, and returns a promise that
// fn settles with a JSON encoded result through done.
func promise(fn func(args []js.Value, done func(any, error))) js.Func {
	return js.FuncOf(func(this js.Value, args []js.Value) any {
		settle := js.FuncOf(func(this js.Value, promiseArgs []js.Value) any {
			go fn(args, func(value any, err error) {
				if err == nil {
					var raw []byte
					if raw, err = json.Marshal(value); err == nil {
						promiseArgs[0].Invoke(string(raw))
						return
					}
				}
				promiseArgs[1].Invoke(js.Global().Get("Error").New(err.Error()))
			})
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
