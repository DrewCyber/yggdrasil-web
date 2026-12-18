// English UI strings. A key is the dotted path to its text, used from the page
// as data-i18n="peers.add" or from app.js as t("peers.add"); {name} stands for a
// value passed to t(). Keep ru.js in step with this file: a key missing from
// another language falls back to the text here.
window.yggdrasilLocales = window.yggdrasilLocales || {};
window.yggdrasilLocales.en = {
  title: "Yggdrasil Web",

  status: {
    loading: "loading wasm…",
    loadingProgress: "loading wasm… {loaded} of {total} MB, {percent}%",
    loadingUnknown: "loading wasm… {loaded} MB",
    ready: "wasm ready",
    failed: "wasm failed: {error}",
    exited: "wasm exited",
    exitedWithError: "wasm exited: {error}",
  },

  node: {
    title: "Node",
    address: "Address",
    subnet: "Subnet",
    publicKey: "Public key",
    sessions: "Sessions / paths",
    start: "Start",
    stop: "Stop",
    running: "Running",
    stopped: "Stopped",
    light: {
      off: "Yggdrasil node is stopped",
      alone: "Running without a peer: nothing of the network can be reached",
      up: "Running, connected to the network",
    },
    runningFor: "for {uptime}",
    identity: "Identity",
    more: "More",
    newIdentity: "New identity",
    confirmNewIdentity: "Forget the current identity? The node gets a new address.",
  },

  peers: {
    title: "Peers",
    add: "Add",
    hint: "The browser can only open <code>ws://</code> and <code>wss://</code>. Peers with a self-signed certificate are reachable through a local websocat gateway.",
    traffic: "RX / TX",
    latency: "Latency",
    uptime: "Uptime",
    cost: "Cost",
    costValue: "cost {value}",
    up: "up",
    connecting: "connecting",
    down: "down",
    error: "Error",
    empty: "No peers yet. Add a ws:// or wss:// URI above.",
    ping: "Ping",
    remove: "Remove",
  },

  ping: {
    title: "Ping",
    count: "Probes to send; 0 keeps pinging until stopped",
    hint: "ICMPv6 echo requests sent through the node. The first probe to an address the node has not talked to yet is usually lost while the route to it is found.",
    start: "Ping",
    stop: "Stop",
    probe: "seq={seq} {rtt} ms",
    timeout: "seq={seq} timeout",
    error: "error: {error}",
    failed: "failed: {error}",
    resolving: "resolving {name}…",
    resolved: "{name} is {addresses}",
    rtt: "{min} / {avg} / {max} ms",
    noReplies: "no replies",
    summary: "{sent} sent, {received} received, {loss}% loss, {rtt} min / avg / max, {reason}",
    reason: { completed: "completed", stopped: "stopped", error: "error" },
  },

  forward: {
    title: "Forward TCP Port",
    local: "Local",
    remote: "Remote",
    helper: "Helper",
    start: "Start",
    stop: "Stop",
    hint: "websocat runs on this computer. It listens on the WebSocket address and on a local port, and hands the node one local client at a time:",
    limits: "One client at a time: another that connects meanwhile is refused. A service that speaks before the client does is not reached.",
    waiting: "Waiting for a client; {sessions} served.",
    session: "Serving a client.",
    retrying: "websocat is not reachable at {url}; retrying.",
  },

  start: {
    open: "Open",
    add: "Add to bookmarks",
    remove: "Remove the bookmark",
    bookmarks: "Bookmarks",
    empty: "No bookmarks yet. Open a page and press the star.",
    nodeStopped: "Yggdrasil node is stopped.",
    nodeHint: "Pages of the network open only while it runs.",
    startNode: "Start the node",
  },

  browser: {
    navigation: "Page",
    home: "Start page",
    back: "Back",
    forward: "Forward",
    reload: "Reload",
    stop: "Stop loading",
    more: "More",
    address: "Address on the network",
    frame: "A page of the network",
    stopped: "Yggdrasil node is stopped: start it to open pages.",
    unsupported: "Pages cannot be shown here: {error}.",
    noproxy: "the site of the proxy, which shows them, did not answer",
    left: "The page left the network on its own, and is not shown.",
    alone: "The node runs without a peer: pages of the network need one.",
    failed: "The page did not open: {error}",
  },

  close: "Close",

  copy: { copy: "Copy", copied: "Copied" },

  units: { ms: "{value} ms" },

  settings: { title: "Settings" },

  theme: { title: "Theme", auto: "Auto", light: "Light", dark: "Dark" },

  lang: { title: "Language" },

  log: { title: "Log", clear: "Clear" },
};
