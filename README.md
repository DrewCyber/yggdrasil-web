# yggdrasil-web

A [Yggdrasil](https://yggdrasil-network.github.io/) node that runs in the browser
(Chromium) as WebAssembly: the full `yggdrasil-go` router with a userspace TCP/UDP
stack (gVisor netstack, as in [yggstack](https://github.com/yggdrasil-network/yggstack))
in place of a TUN device. No install, no privileges; it is a static site.

**Status: spike.** The node starts, keeps an identity, peers over WebSocket and
carries TCP over Yggdrasil. Port forwarding and exposure through websocat are the
next step and are not here yet.

## What it does

- Runs the router in a Web Worker and gives the page a promise-based API
  (`internal/browser`).
- Keeps the node key and the peer list in `localStorage`.
- Peers over `ws://` and `wss://`, the only transports a browser can open.
- Serves TCP from the node's Yggdrasil address and dials other nodes through the
  network stack; the page has a TCP echo test to prove the path end to end.
- `cmd/testpeer` is a native peer with a WebSocket listener and an echo service
  for exercising the browser build.

## Try it locally

```sh
make test        # native tests, including a two-node echo over a WebSocket link
make testpeer    # native peer for the browser node
make serve       # builds the site and serves it on http://127.0.0.1:8080
```

```sh
./build/testpeer -listen 'ws://127.0.0.1:9001?origin=*'
```

Open http://127.0.0.1:8080, press **Start**, add `ws://127.0.0.1:9001` as a peer
and send the echo test to the `[200:…]:8080` address that `testpeer` printed.

## Peering from an https page

GitHub Pages is served over https, which leaves two kinds of peers:

- `wss://` with a publicly trusted certificate. Browsers cannot be told to skip
  the certificate check, so the self-signed certificates common on Yggdrasil
  nodes do not work directly.
- `ws://127.0.0.1`, i.e. a local gateway. websocat fills that role and also
  bridges peers with self-signed certificates:

  ```sh
  websocat -b -E -k --protocol ygg-ws --restrict-uri /<token> \
    ws-l:127.0.0.1:9001 wss://peer.example:443/
  ```

  The peer URI in the page is then `ws://127.0.0.1:9001/<token>`. Chrome asks
  once for permission to reach local services from a public page.

A `ws://` listener in yggdrasil-go only accepts its own origin; add
`?origin=*` to the listener for browser clients. WebSocket peers need to speak
the `ygg-ws` subprotocol, which yggdrasil-go and Yggdrasil-ng both do.

## Staying current with upstream

The router core is upstream `yggdrasil-go` plus one commit that lets it dial
WebSocket links from a browser. That commit lives on the `web` branch of
[DrewCyber/yggdrasil-go](https://github.com/DrewCyber/yggdrasil-go), and `go.mod`
pins it with a `replace` directive. Nothing else in this repository depends on
the fork.

To pick up a new upstream release:

1. In the fork, rebase `web` onto the release tag and push it.
2. Here, run `make update-fork`, then `make test` and `make build`.

`yggstack` is used only for `src/netstack`; its tags carry no `v` prefix, so the
pin is a pseudo-version of its `develop` branch.

## Layout

```
cmd/yggdrasil-web   WASM entry point (GOOS=js GOARCH=wasm)
cmd/testpeer        native peer for testing the browser build
internal/node       router + network stack, platform independent
internal/browser    JS bridge over syscall/js (js/wasm only)
web/                page, worker and bootstrap
```

## Limitations

- The private key sits in `localStorage`.
- Nothing measures yet how long a background tab keeps the node alive.
- No transit: other nodes cannot dial a browser node, so it only carries its own
  traffic.

## License

LGPL-3.0, like `yggdrasil-go` and `yggstack`, which are linked into the WASM
module.
