# yggdrasil-web

A [Yggdrasil](https://yggdrasil-network.github.io/) node that runs in the browser
(Chromium) as WebAssembly: the full `yggdrasil-go` router with a userspace TCP/UDP
stack (gVisor netstack, as in [yggstack](https://github.com/yggdrasil-network/yggstack))
in place of a TUN device. No install, no privileges; it is a static site.

**Status: work in progress.** The node starts, keeps an identity, peers over WebSocket,
pings other nodes, forwards a local TCP port to the network through an
unmodified websocat, and browses the network: pages open in the page itself,
from a start page with bookmarks. Exposing a local service on the node's
address is not here yet.

## What it does

- Runs the router in a Web Worker and gives the page a promise-based API
  (`internal/browser`).
- Keeps the node key, the peer list and the bookmarks in `localStorage`.
- Peers over `ws://` and `wss://`, the only transports a browser can open. The
  peers are listed in the order they were added, with what the router reports
  for each: state, traffic, latency, uptime and the cost of the link.
- Pings Yggdrasil addresses, and names, with ICMPv6 echo requests: a name is
  resolved on the network first. One line comes per probe and a summary at the
  end. The first probe to an address the node has not talked to yet usually
  times out while the route to it is found. Each connected peer shows the
  Yggdrasil address derived from its key, with a **Ping** button that opens
  the ping's window and starts at once.
- Forwards a local TCP port to an address on the network through an unmodified
  websocat; see below. It also serves TCP from the node's own address, which
  the native tests cover.
- Browses the network. A page takes the whole page under a bar with the
  start page, back, forward and reload, the address, a star for the bookmarks,
  the ping, the log and the node's panel. The start page has an address field
  and the bookmarks as tiles; see below.
- Speaks English and Russian. The switch sits at the foot of the node's
  panel, the choice is kept in `localStorage`, and without one the browser's
  language decides.

The WASM module is gzipped and still about 5 MB, so the page shows how much of
it has arrived while it loads.

## Try it locally

```sh
make test        # native tests: two nodes linked over WebSocket exchange pings, TCP and a forward
make serve       # builds the site and serves it on http://127.0.0.1:8080
```

Open http://127.0.0.1:8080 and press **Start the node** on the start page. The
node is in the panel behind the **Node** button in the bar: add a peer with a
`ws://` or `wss://` address there. Once it is up, **Ping** next to it sends
four probes to the Yggdrasil address the page derives from its key, in the
window that the bar's ping button opens too.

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

## Forwarding a TCP port

A local program can reach a service on the Yggdrasil network through the node
with the stock [websocat](https://github.com/vi/websocat), unmodified. In the
node's panel, under **More**, fill in **Forward TCP Port**: **Local** is the
local port for clients, **Remote** the `[address]:port` of the service and
**Helper** the WebSocket address websocat listens on. Start it, then run the
websocat command the panel shows, which a button copies:

```sh
websocat -b ws-l:127.0.0.1:9002 tcp-l:127.0.0.1:8081
```

websocat holds the local port for one client at a time and pairs each client
with a connection the node keeps open to it; `curl http://127.0.0.1:8081/` is
one such client. The node connects the client to
the service when the client's first bytes arrive, copies both ways until either
side closes, and opens the next connection at once. What follows from that:

- Clients are served one at a time. Another that connects meanwhile is
  refused; retry it once the first is done.
- A service that speaks before the client does is never connected to.
- An HTTP request arrives with `Host: 127.0.0.1:8081`. A server that cares
  wants `curl -H "Host: [address]:port"`.
- websocat does not read a connection until it has a client for it, so it
  answers no close on one that waits. The node therefore leaves such a
  connection alone when the forward or the node is stopped, and lets go of
  the one client websocat later pairs with it. After the page is reloaded the
  first client is lost the same way: retry it.
- Leave out `-E`: with it websocat drops a client before the last bytes of a
  reply have reached it.

## Browsing the network

Pages on the network open in the page itself: type an address such as
`http://howto.ygg` on the start page, or open a bookmark, and the page takes
the page under the bar, its links and forms working. Names are resolved on the
network itself, by the servers listed in `internal/node/http.go`
(`DefaultDNS`), and the page is fetched through the node. The bar's buttons go
back and forward through the pages shown, the start page button returns to the
start page without losing the page, and the star keeps the page shown among
the bookmarks.

The frame is a proxy with the page as its server. A service worker, `web/sw.js`,
answers for every address under `proxy/`: `http://howto.ygg/` is reached as
`proxy/http://howto.ygg/`, so that the page's own relative addresses work. The
worker hands each request to a tab with the node page, which sends it through
the node and rewrites the page's links, forms and stylesheets to lead through
the proxy too (`web/proxy.js`). What follows from that:

- Nothing in a page from the network runs as script. Such a page shares the
  page's origin with the node, and the node's key is in that origin's
  `localStorage`; until the two are kept apart, the scripts stay off.
- Only `http://` works, and no cookies: there are no logins yet.
- An address that is not on the network is refused by the node before anything
  is dialled.
- The first request to a site the node has not talked to yet waits while the
  way to it is found.
- A proxied address opened in a tab of its own lands on the node page, which
  opens it in the frame.
- Nothing opens while the node is stopped: the start page says so and starts
  it from there.

## Staying current with upstream

Two commits stand between this repository and upstream. Each is the whole of
the `web` branch of a fork, pinned with a `replace` directive in `go.mod`, and
nothing else from either fork is used:

- [DrewCyber/yggdrasil-go](https://github.com/DrewCyber/yggdrasil-go) `web`:
  upstream `v0.5.15` plus a commit that lets the router dial WebSocket links
  from a browser.
- [DrewCyber/yggstack](https://github.com/DrewCyber/yggstack) `web`: upstream
  `develop` plus a commit that adds `RunPing` to `src/netstack`, the ICMPv6
  ping. The file is the one from that fork's `develop` branch.

To pick up new upstream commits:

1. In each fork, rebase `web` onto them and push it.
2. Here, run `make update-fork`, then `make test` and `make build`.

`yggstack` is used only for `src/netstack`; its tags carry no `v` prefix, so the
pin is a pseudo-version.

## Layout

```
cmd/yggdrasil-web   WASM entry point (GOOS=js GOARCH=wasm)
internal/node       router + network stack, platform independent
internal/browser    JS bridge over syscall/js (js/wasm only)
web/                page, worker and bootstrap
web/proxy.js        the pages of the network: rewriting, the bar and the start page
web/sw.js           service worker that answers for proxy/ addresses
web/locales/        UI strings by language
```

Every string the page shows lives in `web/locales/<lang>.js`, as a tree reached
by dotted keys: `data-i18n="peers.add"` in `index.html`, or
`t("peers.add", { error })` from `app.js`. A key missing from a language falls
back to English. Another language is one more file registered in
`window.yggdrasilLocales` and one code in `LANGUAGES` in `app.js`.

## Limitations

- The private key sits in `localStorage`.
- The history buttons only know the pages shown since the page was last
  loaded.
- Pages from the network show without their scripts, and over `http://` only.
- Nothing measures yet how long a background tab keeps the node alive.
- No transit: other nodes cannot dial a browser node, so it only carries its own
  traffic.

## License

LGPL-3.0, like `yggdrasil-go` and `yggstack`, which are linked into the WASM
module.
