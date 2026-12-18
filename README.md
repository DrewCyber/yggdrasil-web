# yggdrasil-web

A [Yggdrasil](https://yggdrasil-network.github.io/) node that runs in the browser
(Chromium) as WebAssembly: the full `yggdrasil-go` router with a userspace TCP/UDP
stack (gVisor netstack, as in [yggstack](https://github.com/yggdrasil-network/yggstack))
in place of a TUN device. No install, no privileges; it is a static site.

**Status: work in progress.** The node starts, keeps an identity, peers over WebSocket,
pings other nodes, forwards a local TCP port to the network through an
unmodified websocat, and browses the network: pages open in the page itself,
from a start page with bookmarks, their scripts running on an origin of their
own. Exposing a local service on the node's address is not here yet.

## What it does

- Runs the router in a Web Worker and gives the page a promise-based API
  (`internal/browser`).
- Keeps the node key, the peer list and the bookmarks in `localStorage`.
- Peers over `ws://` and `wss://`, the only transports a browser can open. A
  public peer, `wss://chatmail.uk/ygg-ws`, is in the list to begin with. The
  peers are listed in the order they were added, with what the router reports
  for each: state, traffic, latency, uptime and the cost of the link.
- Shows the node's state by colour, in the bar and in the node's panel: red
  when the node is off, yellow while it runs with no peer up, which leaves
  nothing of the network to be reached, green with a peer. The start page
  says so while the node runs alone. The page's icon follows: the tree on a
  red, a yellow or a green ground.
- Pings Yggdrasil addresses, and names, with ICMPv6 echo requests: a name is
  resolved on the network first. One line comes per probe and a summary at the
  end. The first probe to an address the node has not talked to yet usually
  times out while the route to it is found. Each connected peer shows the
  Yggdrasil address derived from its key, with a **Ping** button that opens
  the ping's window and starts at once.
- Forwards a local TCP port to an address on the network through an unmodified
  websocat; see below. It also serves TCP from the node's own address, which
  the native tests cover.
- Browses the network, scripts and all. A page takes the whole page under a
  bar with the start page, back, forward and reload, the address, a star for
  the bookmarks, the ping, the log, the settings and the node's panel. The
  start page has an address field and the bookmarks as tiles. The pages come
  from an origin of their own, apart from the page and the node's key; see
  below.
- Fits a screen as wide as a phone. The bar keeps home, back, the address,
  the node and a menu with the rest of its buttons; the panels take the whole
  width. A touch on the page puts an open window away.
- Has the look and the language switched in the settings: a window under the
  bar's button between the log and the node.
- Speaks English and Russian. The choice is kept in `localStorage`, and
  without one the browser's language decides.
- Has a dark look and a light one: either as the system has it, which is
  followed as it changes, or as chosen. The choice is kept in `localStorage`
  too.

The WASM module is gzipped and still about 5 MB, so the page shows how much of
it has arrived while it loads.

## Try it locally

```sh
make test        # native tests: two nodes linked over WebSocket exchange pings, TCP and a forward
make serve       # builds the site, serves it on http://127.0.0.1:8080 and the proxy on http://127.0.0.1:8081
```

`make serve` expects [yggdrasil-web-proxy](https://github.com/yaBliznyk/yggdrasil-web-proxy)
next to this repository, or named in `PROXY=`, and serves it as its Pages site
is laid out, in the directory of its project. Locally the two are two ports of
one machine, which is another origin; on GitHub Pages they are two sites.

Open http://127.0.0.1:8080 and press **Start the node** on the start page. The
node is in the panel behind the **Node** button in the bar. The public peer
`wss://chatmail.uk/ygg-ws` is in its list to begin with; others are added
there with a `ws://` or `wss://` address. Once a peer is up, **Ping** next to it sends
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

Pages on the network open in the page itself, scripts and all: type an address
such as `http://howto.ygg` on the start page, or open a bookmark, and the page
takes the page under the bar, its links, forms and scripts working. Names are
resolved on the network itself, by the servers listed in
`internal/node/http.go` (`DefaultDNS`), and everything is fetched through the
node. The bar's buttons go back and forward through the pages shown, the start
page button returns to the start page without losing the page, and the star
keeps the page shown among the bookmarks. The bar follows what a page does to
its own address: a link, a form, an anchor, `pushState`.

The pages live on an origin of their own, apart from this page and the node's
key: [yggdrasil-web-proxy](https://github.com/yaBliznyk/yggdrasil-web-proxy),
served at `https://yabliznyk.github.io/yggdrasil-web-proxy/`. Every load of
the node page gets a token of its own, and its pages' addresses are
`<proxy>proxy/<token>/<address>`: `http://howto.ygg/` is reached as
`…/yggdrasil-web-proxy/proxy/<token>/http://howto.ygg/`. Three pieces of
JavaScript in that repository make it work:

- The proxy's **service worker** (`sw.js`) answers for everything under its
  scope. It has no network of its own: it hands each request of a page to the
  tab with the node page, and returns what comes.
- The **bridge** (`bridge.js`) is a page of the proxy's origin, kept out of
  sight in the node page. It registers the worker and carries the requests
  between it and the node page, each over a `MessageChannel` of its own. The
  node page (`web/proxy.js`) sends each through the node and rewrites what
  comes back, so that the page's links, forms and stylesheets lead through the
  proxy too.
- The **runtime** (`runtime.js`) sits at the top of every page shown. It keeps
  the page's own changes of address inside the proxy and tells the node page
  of them, does what the bar asks of the page, reload and stop, and says which
  frame is the page.

What follows from that:

- A script in a page from the network runs on the proxy's origin, where
  nothing of the node's is kept. It reaches the network and nothing else: the
  proxy sets a Content Security Policy on every answer, which keeps scripts,
  connections, frames and workers to the proxy's own origin, where only the
  network is to be had.
- All pages from the network share that one origin. A script in one can read
  what another site on the network serves to anyone who asks; nothing of this
  page, the node or its key is reachable from there.
- Pages get no web workers and no service worker of their own: a script that
  could register a service worker could take the proxy's origin over.
- A link in a page to a place beyond the network, as to the clearnet, opens in
  a tab of the browser's own, with neither an opener nor a referrer, and only
  as the user clicks it. The frame stays on its page, and opens no tab itself.
- A page's script can still send its own frame off the network, to an address
  of the clearnet. Such a page is not shown: the frame is put away, and the bar
  says that the page left the network.
- Addresses that a page's scripts write from the root of its host, as
  `fetch("/api")`, `image.src = "/a.png"` and `pushState("/spa")` do, are meant
  from the root of the site, and the runtime sends them by the proxy.
- Only `http://` works, and no cookies: there are no logins yet.
- An address that is not on the network is refused by the node before anything
  is dialled.
- The first request to a site the node has not talked to yet waits while the
  way to it is found: a few seconds as a rule, and up to half a minute for the
  connection. When the way is not found by then, the page says so, and another
  try is the answer.
- A proxied address opened in a tab of its own lands on the node page, which
  opens it in the frame: the proxy's worker sends it there, or its not-found
  page does, where no worker is registered.
- Nothing opens while the node is stopped: the start page says so and starts
  it from there.
- The proxy needs the browser's storage for its origin, as a site other than
  this one's. With third-party cookies and site data blocked altogether, no
  worker can be registered there, and the bar says so.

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
web/proxy.js        the pages of the network: the bar, the start page, the rewriting and the talk with the proxy's bridge
web/locales/        UI strings by language
```

The service worker, the bridge and the runtime of the proxy are in
[yggdrasil-web-proxy](https://github.com/yaBliznyk/yggdrasil-web-proxy).

Every string the page shows lives in `web/locales/<lang>.js`, as a tree reached
by dotted keys: `data-i18n="peers.add"` in `index.html`, or
`t("peers.add", { error })` from `app.js`. A key missing from a language falls
back to English. Another language is one more file registered in
`window.yggdrasilLocales` and one code in `LANGUAGES` in `app.js`.

## Limitations

- The private key sits in `localStorage`.
- The history buttons only know the pages shown since the page was last
  loaded.
- All pages from the network are on the one origin of the proxy, and under one
  policy: no web workers, no service worker, nothing off the network, over
  `http://` only, with no cookies.
- Where the proxy is served from a directory of a host, as a project's Pages
  site is, a page that moves by script to an address from the root of its
  host, `location.href = "/next"`, leaves the proxy; so does an address of
  that kind in a style that a script sets.
- Pages are for Chromium only, as is the node.
- Nothing measures yet how long a background tab keeps the node alive.
- No transit: other nodes cannot dial a browser node, so it only carries its own
  traffic.

## License

LGPL-3.0, like `yggdrasil-go` and `yggstack`, which are linked into the WASM
module.
