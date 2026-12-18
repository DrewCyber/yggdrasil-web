// Page-side driver for the Web Worker that hosts the node.

const $ = (id) => document.getElementById(id);
const LANGUAGES = ["en", "ru"];

// Identity, peers, bookmarks, the language and the look survive reloads. The
// private key lives in localStorage, which is not a safe place for a key.
const store = {
  get(key, fallback) {
    try {
      const raw = localStorage.getItem(`yggdrasil-web.${key}`);
      return raw === null ? fallback : JSON.parse(raw);
    } catch {
      return fallback;
    }
  },
  set(key, value) {
    localStorage.setItem(`yggdrasil-web.${key}`, JSON.stringify(value));
  },
  del(key) {
    localStorage.removeItem(`yggdrasil-web.${key}`);
  },
};

// A peer to begin with, for a browser that has none of its own: a public one,
// over wss://, which every browser can open.
const DEFAULT_PEERS = ["wss://chatmail.uk/ygg-ws", "wss://ygg2.asriyan.me/ygg"];
const savedPeers = () => store.get("peers", DEFAULT_PEERS);
const savedPeerRows = () => savedPeers().map((uri) => ({ uri }));

// The page speaks the language chosen last time, else the browser's.
function chooseLanguage() {
  const saved = store.get("lang", "");
  if (LANGUAGES.includes(saved)) return saved;
  return navigator.language.toLowerCase().startsWith("ru") ? "ru" : "en";
}

// The look of the page: as the system has it, or as chosen. The choice is
// kept, and the system's look is followed as it changes while that is what
// was chosen. The page's own script in the head sets it before the first
// paint, from the same place.
const THEMES = ["auto", "light", "dark"];
const systemDark = window.matchMedia("(prefers-color-scheme: dark)");
const savedTheme = () => THEMES.find((value) => value === store.get("theme", "")) ?? "auto";

function applyTheme() {
  const choice = savedTheme();
  document.documentElement.dataset.theme = choice === "auto" ? (systemDark.matches ? "dark" : "light") : choice;
  for (const button of document.querySelectorAll("[data-theme-choice]")) {
    button.setAttribute("aria-pressed", String(button.dataset.themeChoice === choice));
  }
}

for (const button of document.querySelectorAll("[data-theme-choice]")) {
  button.onclick = () => {
    store.set("theme", button.dataset.themeChoice);
    applyTheme();
  };
}
systemDark.addEventListener("change", applyTheme);
applyTheme();

// lookup follows a dotted key such as "peers.add" into a string tree.
function lookup(strings, key) {
  return key.split(".").reduce((node, part) => node?.[part], strings);
}

// t returns a UI string: in the current language, else in English, else the key
// itself, so that a missing translation is visible. {name} takes its value from
// params.
function t(key, params = {}) {
  const text = lookup(yggdrasilLocales[lang], key) ?? lookup(yggdrasilLocales.en, key) ?? key;
  return text.replace(/\{(\w+)\}/g, (match, name) => (name in params ? params[name] : match));
}

// Static text comes from data-i18n attributes in the page. The -html variant is
// for the few strings that carry markup of their own, and takes nothing from
// the node or the visitor.
function applyLanguage() {
  document.documentElement.lang = lang;
  for (const element of document.querySelectorAll("[data-i18n]")) element.textContent = t(element.dataset.i18n);
  for (const element of document.querySelectorAll("[data-i18n-title]")) element.title = t(element.dataset.i18nTitle);
  for (const element of document.querySelectorAll("[data-i18n-aria-label]")) {
    element.setAttribute("aria-label", t(element.dataset.i18nAriaLabel));
  }
  for (const element of document.querySelectorAll("[data-i18n-html]")) element.innerHTML = t(element.dataset.i18nHtml);
  for (const button of document.querySelectorAll("[data-lang]")) {
    button.setAttribute("aria-pressed", String(button.dataset.lang === lang));
  }
  renderBadge();
  renderNodeToggle();
  renderNodeButton();
  setPinging();
  renderForward();
  renderForwardCommand();
  window.renderBrowser?.();
  renderCopyButton();
  renderPeers(running && status ? status.peers : savedPeerRows());
}

class NodeClient {
  constructor() {
    this.worker = new Worker("./worker.js");
    this.pending = new Map();
    this.seq = 0;
    this.onlog = () => {};
    this.onevent = () => {};
    this.onload = () => {};
    this.onexit = () => {};
    this.ready = new Promise((resolve, reject) => {
      this.resolveReady = resolve;
      this.rejectReady = reject;
    });
    this.worker.onmessage = (event) => this.receive(event.data);
    this.worker.onerror = (event) => this.rejectReady(new Error(event.message || "worker error"));
  }

  receive(message) {
    if (message.type === "ready") return this.resolveReady();
    if (message.type === "log") return this.onlog(message.level, message.line);
    if (message.type === "event") return this.onevent(message.event);
    if (message.type === "load") return this.onload(message.loaded, message.total);
    if (message.type === "exit") return this.onexit(message);
    const pending = this.pending.get(message.id);
    if (!pending) return;
    this.pending.delete(message.id);
    if (message.error) pending.reject(new Error(message.error));
    else pending.resolve(JSON.parse(message.result));
  }

  call(method, ...args) {
    return this.ready.then(
      () =>
        new Promise((resolve, reject) => {
          const id = ++this.seq;
          this.pending.set(id, { resolve, reject });
          this.worker.postMessage({ id, method, args });
        }),
    );
  }
}

const client = new NodeClient();
let lang = chooseLanguage();
let wasmReady = false;
let running = false;
let switching = false; // the node is being started or stopped
let pinging = false;
let pollTimer = null;
let status = null;
let badge = { key: "status.loading", params: {}, kind: "" };
let copied = false;
let copiedTimer = null;

// The node's state as the page shows it by colour: off; alone, running with
// no peer up, which leaves nothing of the network to be reached; or among
// peers. It is in the page's icon, in the dot of the bar's button and on the
// line of the node's panel.
function nodeLight() {
  if (!running && !switching) return "off";
  return status?.peers?.some((peer) => peer.up) ? "up" : "alone";
}

// pageIcon is the page's icon for a state: the tree on a ground of its colour.
const LIGHTS = { off: "#f85149", alone: "#d29922", up: "#3fb950" };
const TREE =
  "M16 28V6M16 18C12 14 10 11 7 8M16 18C20 14 22 11 25 8M16 22l-6 6M16 22l6 6"; // the trunk, two branches, two roots
const pageIcon = (light) =>
  `data:image/svg+xml,${encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="7" fill="${LIGHTS[light]}"/><path d="${TREE}" fill="none" stroke="#14161a" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  )}`;
let lightShown = ""; // the state the icon was last drawn for

function renderNodeLight() {
  const light = nodeLight();
  const button = $("nodeButton");
  button.querySelector(".dot").className = `dot ${light}`;
  button.title = t(`node.light.${light}`);
  $("nodeState").className = light;
  // The icon and the start page follow the state alone: the dot and the line
  // follow the language too.
  if (light === lightShown) return;
  lightShown = light;
  $("favicon").href = pageIcon(light);
  window.renderBrowser?.();
}

for (const button of document.querySelectorAll("[data-lang]")) {
  button.onclick = () => {
    lang = button.dataset.lang;
    store.set("lang", lang);
    applyLanguage();
  };
}
applyLanguage();

client.onlog = (level, line) => appendLog(level, line);
// Ping probes arrive one at a time while a session runs.
client.onevent = (event) => {
  if (event.type === "ping") appendPingLine(event.data);
};
// The wasm module is several megabytes: the header shows how much of it has
// arrived until the page is ready.
client.onload = (loaded, total) => setLoadProgress(loaded, total);
client.onexit = (message) => {
  $("loadBar").hidden = true;
  setBadge(message.error ? "status.exitedWithError" : "status.exited", { error: message.error }, "bad");
  setRunning(false);
  // Nothing can start the node again without reloading the page.
  wasmReady = false;
  switching = false;
  renderNodeToggle();
  renderNodeButton();
};

client.ready
  .then(async () => {
    const info = await client.call("version");
    $("version").textContent = `${info.version} · yggdrasil-go ${info.upstream}`;
    $("loadBar").hidden = true;
    setBadge("status.ready", {}, "ok");
    wasmReady = true;
    renderNodeToggle();
    renderNodeButton();
    renderPeers(savedPeerRows());
  })
  .catch((err) => {
    $("loadBar").hidden = true;
    setBadge("status.failed", { error: err.message }, "bad");
    appendLog("error", String(err));
  });

// The node's panel lies over the page; the button in the bar brings it out.
function setNodePanel(open) {
  $("nodePanel").hidden = !open;
  $("nodeButton").setAttribute("aria-expanded", String(open));
}

$("nodeButton").onclick = () => setNodePanel($("nodePanel").hidden);
$("closeNodePanel").onclick = () => {
  setNodePanel(false);
  $("nodeButton").focus();
};

// The log lies along the bottom of the page.
function setLogOpen(open) {
  $("logSheet").hidden = !open;
  $("logButton").setAttribute("aria-expanded", String(open));
  // The lines that came while it was closed are at its end.
  if (open) $("log").scrollTop = $("log").scrollHeight;
}

$("logButton").onclick = () => setLogOpen($("logSheet").hidden);
$("closeLog").onclick = () => {
  setLogOpen(false);
  $("logButton").focus();
};
$("clearLog").onclick = () => {
  $("log").textContent = "";
};

// The ping's window lies under the bar's button for it, and comes with the
// address of the page shown when it has none of its own yet.
let pingPrefill = "";

// Three windows come out over the top right of the page: the ping's, the
// settings' and, in a narrow window, the menu of the bar's other buttons.
// They lie over the same corner, so one gives way to the next, and a click
// elsewhere puts them away. For each: what brings it out and in, and where a
// click does not put it away.
const CORNER = {
  pingPopover: { inside: "#pingPopover, #pingButton, .peerPing", set: setPingOpen },
  settingsPopover: { inside: "#settingsPopover, #settingsButton", set: setSettingsOpen },
  moreMenu: { inside: "#moreMenu, #moreButton", set: setMenuOpen },
};

// alone puts away every window of the corner but the one named.
function alone(id) {
  for (const [name, { set }] of Object.entries(CORNER)) if (name !== id) set(false);
}

// The click is heard before it does its work, so that the Ping of a peer's
// row opens the ping's window anew.
document.addEventListener(
  "click",
  (event) => {
    for (const [name, { inside, set }] of Object.entries(CORNER)) {
      if ($(name).hidden) continue;
      if (!event.target.closest?.(inside)) set(false);
    }
  },
  true,
);

function setPingOpen(open) {
  if (open) alone("pingPopover");
  $("pingPopover").hidden = !open;
  $("pingButton").setAttribute("aria-expanded", String(open));
  if (!open) return;
  const host = window.shownHost?.() ?? "";
  const field = $("pingAddress");
  if (host && (field.value.trim() === "" || field.value === pingPrefill)) {
    field.value = pingPrefill = host;
  }
  field.focus();
  field.select();
}

$("pingButton").onclick = () => setPingOpen($("pingPopover").hidden);
$("closePing").onclick = () => {
  setPingOpen(false);
  $("pingButton").focus();
};

// The settings are the page's switches, the look and the language. Their
// window lies under the bar's button for it, where the ping's does too.
function setSettingsOpen(open) {
  if (open) alone("settingsPopover");
  $("settingsPopover").hidden = !open;
  $("settingsButton").setAttribute("aria-expanded", String(open));
  if (!open) return;
  // A keyboard takes it up where the choice of the look stands.
  $("settingsPopover").querySelector("[aria-pressed='true']")?.focus();
}

$("settingsButton").onclick = () => setSettingsOpen($("settingsPopover").hidden);
$("closeSettings").onclick = () => {
  setSettingsOpen(false);
  $("settingsButton").focus();
};

// In a window as wide as a phone the bar has no room for all of its buttons.
// It keeps what a browser is used by at every step: home, back, the address,
// the node and the way to the rest. The rest waits in the menu, a line each,
// and is back in the bar where there is room for it. The width from which
// there is room is the one the stylesheet keeps the menu for. The buttons of
// the menu are marked in the page, in the order of the menu: the first two
// are the navigation's, the rest have their place after the address.
const tools = Array.from(document.querySelectorAll(".tool"));

function placeTools(inMenu) {
  if (inMenu) return $("moreMenu").append(...tools);
  document.querySelector(".navigation").append(...tools.slice(0, 2));
  $("wasmStatus").before(...tools.slice(2));
}
const narrow = window.matchMedia("(max-width: 40rem)");
narrow.addEventListener("change", () => {
  setMenuOpen(false);
  placeTools(narrow.matches);
});
placeTools(narrow.matches);

function setMenuOpen(open) {
  if (open) alone("moreMenu");
  $("moreMenu").hidden = !open;
  $("moreButton").setAttribute("aria-expanded", String(open));
  if (!open) return;
  // A keyboard starts in the menu, at what can be done.
  tools.find((tool) => !tool.disabled)?.focus();
}

$("moreButton").onclick = () => setMenuOpen($("moreMenu").hidden);
// A choice in the menu ends it.
$("moreMenu").addEventListener("click", () => setMenuOpen(false));

// Escape closes what lies on top. The menu has no cross of its own: its
// button in the bar is where the keyboard goes back to.
document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape") return;
  if (!$("moreMenu").hidden) {
    setMenuOpen(false);
    return $("moreButton").focus();
  }
  if (!$("pingPopover").hidden) return $("closePing").click();
  if (!$("settingsPopover").hidden) return $("closeSettings").click();
  if (!$("nodePanel").hidden) return $("closeNodePanel").click();
  if (!$("logSheet").hidden) return $("closeLog").click();
});

// One button does both. At rest it starts the node; while the node runs it
// stops it. The start page has one that only starts.
$("nodeToggle").onclick = () => (running ? stopNode() : startNode());
$("startNode").onclick = () => (running ? null : startNode());

async function startNode() {
  switching = true;
  renderNodeToggle();
  try {
    const identity = await client.call("start", { privateKey: store.get("key", ""), peers: savedPeers() });
    store.set("key", identity.privateKey);
    renderIdentity(identity);
    status = null;
    setRunning(true);
    await refresh();
  } catch (err) {
    appendLog("error", `start: ${err.message}`);
  } finally {
    switching = false;
    renderNodeToggle();
  }
}

async function stopNode() {
  switching = true;
  renderNodeToggle();
  try {
    await client.call("stop");
  } catch (err) {
    appendLog("error", `stop: ${err.message}`);
  } finally {
    switching = false;
    setRunning(false);
  }
}

$("newIdentity").onclick = async () => {
  if (!confirm(t("node.confirmNewIdentity"))) return;
  if (running) await stopNode();
  store.del("key");
  renderIdentity({});
};

$("peerForm").onsubmit = async (event) => {
  event.preventDefault();
  const uri = $("peerInput").value.trim();
  try {
    if (running) await client.call("addPeer", { uri });
    store.set("peers", [...new Set([...savedPeers(), uri])]);
    $("peerInput").value = "";
    await showPeers();
  } catch (err) {
    appendLog("error", `add peer: ${err.message}`);
  }
};

// The promise settles once the session has ended; until then the probes
// stream in through client.onevent. A name is resolved on the network first;
// with several addresses behind it, the first is pinged.
$("pingForm").onsubmit = async (event) => {
  event.preventDefault();
  if (pinging) return;
  const address = $("pingAddress").value.trim();
  pinging = true;
  setPinging();
  const out = $("pingOut");
  out.textContent = `PING ${address}\n`;
  setPingStatus("");
  let target = address;
  if (!/^[0-9a-f:]+$/.test(address.replace(/^\[|\]$/g, ""))) {
    setPingStatus(t("ping.resolving", { name: address }));
    try {
      const found = await client.call("resolve", { name: address });
      target = found[0];
      out.textContent += `${t("ping.resolved", { name: address, addresses: found.join(", ") })}\n`;
      setPingStatus("");
    } catch (err) {
      setPingStatus(t("ping.failed", { error: err.message }), true);
      pinging = false;
      setPinging();
      return;
    }
  }
  try {
    const summary = await client.call("ping", { address: target, count: Number($("pingCount").value) });
    out.textContent += `\n${target}: ${describePing(summary)}\n`;
  } catch (err) {
    out.textContent += `${t("ping.failed", { error: err.message })}\n`;
  } finally {
    pinging = false;
    setPinging();
  }
};

function setPingStatus(text, bad = false) {
  $("pingStatus").textContent = text;
  $("pingStatus").classList.toggle("bad", bad);
}

// One button does both. At rest it submits the form and starts a session;
// while one runs it ends the session instead, and turns red.
$("pingToggle").onclick = () => {
  if (!pinging) return;
  client.call("pingStop").catch((err) => appendLog("error", `stop ping: ${err.message}`));
};

// pingAddress pings an address at once: the window comes out with it.
function pingAddress(address) {
  $("pingAddress").value = address;
  setPingOpen(true);
  if (!$("pingToggle").disabled) $("pingForm").requestSubmit();
}

// One button again: it submits the form and starts the forward, and ends the
// forward while one runs.
$("forwardToggle").onclick = () => {
  if (!status?.forward) return;
  client.call("forwardStop").then(refresh, (err) => appendLog("error", `stop forward: ${err.message}`));
};

$("forwardForm").onsubmit = async (event) => {
  event.preventDefault();
  if (status?.forward) return;
  try {
    status = await client.call("forwardStart", {
      url: $("forwardHelper").value.trim(),
      target: $("forwardTarget").value.trim(),
    });
    renderForward();
  } catch (err) {
    appendLog("error", `start forward: ${err.message}`);
  }
};

// The command in the panel follows the fields it is built from.
for (const id of ["forwardLocal", "forwardHelper"]) {
  $(id).addEventListener("input", renderForwardCommand);
}

// The command is to be copied, not retyped. The clipboard needs a secure page;
// without it the command is selected, for the keyboard shortcut.
$("copyCommand").onclick = async () => {
  const command = $("forwardCommand");
  try {
    await navigator.clipboard.writeText(command.textContent);
  } catch {
    const selection = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(command);
    selection.removeAllRanges();
    selection.addRange(range);
    return;
  }
  copied = true;
  renderCopyButton();
  clearTimeout(copiedTimer);
  copiedTimer = setTimeout(() => {
    copied = false;
    renderCopyButton();
  }, 1500);
};

async function removePeer(uri) {
  try {
    if (running) await client.call("removePeer", { uri });
    store.set("peers", savedPeers().filter((value) => value !== uri));
    await showPeers();
  } catch (err) {
    appendLog("error", `remove peer: ${err.message}`);
  }
}

// While running the node reports its peers; when stopped only the saved list exists.
async function showPeers() {
  if (running) await refresh();
  else renderPeers(savedPeerRows());
}

async function refresh() {
  if (!running) return;
  try {
    status = await client.call("status");
    renderNodeLight();
    renderUptime();
    $("counts").textContent = `${status.sessions} / ${status.paths}`;
    renderPeers(status.peers);
    renderForward();
  } catch (err) {
    appendLog("error", `status: ${err.message}`);
  }
}

function setRunning(value) {
  running = value;
  if (!value) status = null;
  renderNodeToggle();
  renderNodeButton();
  clearInterval(pollTimer);
  if (value) {
    pollTimer = setInterval(refresh, 1000);
  } else {
    // A session cannot outlive the node, and if the wasm exited nothing
    // settles its promise.
    pinging = false;
    $("counts").textContent = "—";
    renderPeers(savedPeerRows());
    renderForward();
  }
  window.renderBrowser?.();
  setPinging();
}

// The forward is shown as the node reports it; nothing shows while none runs.
function renderForward() {
  const forward = running ? status?.forward : null;
  const button = $("forwardToggle");
  button.disabled = !running;
  button.textContent = t(forward ? "forward.stop" : "forward.start");
  button.classList.toggle("stop", Boolean(forward));
  const line = $("forwardState");
  line.classList.toggle("bad", forward?.state === "retrying");
  if (!forward) line.textContent = "";
  else if (forward.state === "session") line.textContent = t("forward.session");
  else if (forward.state === "retrying") line.textContent = t("forward.retrying", { url: forward.url });
  else line.textContent = t("forward.waiting", { sessions: forward.sessions });
}

// The websocat command to run, filled in from the fields: websocat listens on
// Helper and on Local, and hands each local client to the node.
function renderForwardCommand() {
  const helper = $("forwardHelper").value.trim() || "ws://127.0.0.1:9002";
  const local = $("forwardLocal").value.trim() || "127.0.0.1:8081";
  const listen = helper.replace(/^wss?:\/\//, (scheme) => (scheme === "wss://" ? "wss-l:" : "ws-l:"));
  $("forwardCommand").textContent = `websocat -b ${listen} tcp-l:${local}`;
}

function renderCopyButton() {
  $("copyCommand").textContent = t(copied ? "copy.copied" : "copy.copy");
}

// The node button reads Start while the node is stopped and Stop while it runs;
// the line beside it says which it is, and for how long. The button on the
// start page is disabled by the same: nothing starts the node before the wasm
// is in, or while it is already being started.
function renderNodeToggle() {
  $("nodeToggle").disabled = !wasmReady || switching;
  $("startNode").disabled = !wasmReady || switching;
  $("nodeToggle").textContent = t(running ? "node.stop" : "node.start");
  $("nodeState").textContent = t(running ? "node.running" : "node.stopped");
  renderNodeLight();
  renderUptime();
}

function renderUptime() {
  $("nodeUptime").textContent = running && status ? t("node.runningFor", { uptime: status.uptime }) : "";
}

// The bar's button to the node shows at a glance how the node is.
function renderNodeButton() {
  $("nodeButton").disabled = !wasmReady;
  renderNodeLight();
}

function setPinging() {
  const button = $("pingToggle");
  button.disabled = !running;
  button.textContent = t(pinging ? "ping.stop" : "ping.start");
  button.classList.toggle("stop", pinging);
  // The bar's button shows that a session runs.
  $("pingButton").disabled = !running;
  $("pingButton").classList.toggle("on", pinging);
  // One session at a time: the peers' buttons wait with it.
  for (const ping of document.querySelectorAll(".peerPing")) ping.disabled = pinging;
}

function renderIdentity(identity) {
  $("address").textContent = identity.address || "—";
  $("subnet").textContent = identity.subnet || "—";
  $("publicKey").textContent = identity.publicKey || "—";
}

// renderPeers brings the list in line with what is known of the peers. A row
// that stays keeps its place: a list rebuilt every second is hard to point at.
function renderPeers(peers) {
  const list = $("peerList");
  if (!peers.length) {
    list.replaceChildren(emptyItem());
    return;
  }
  const rows = new Map([...list.children].map((item) => [item.dataset.uri, item]));
  const wanted = peers.map((peer) => {
    const item = rows.get(peer.uri) ?? peerItem(peer.uri);
    rows.delete(peer.uri);
    fillPeer(item, peer);
    return item;
  });
  for (const stale of rows.values()) stale.remove();
  wanted.forEach((item, index) => {
    if (list.children[index] !== item) list.insertBefore(item, list.children[index] ?? null);
  });
}

// peerItem is a peer's row; fillPeer says what is known of the peer in it.
function peerItem(uri) {
  const item = document.createElement("li");
  item.className = "peer";
  item.dataset.uri = uri;
  item.innerHTML = `
    <span class="dot"></span>
    <code class="peerUri"></code>
    <div class="peerActions">
      <button type="button" class="peerPing quiet"></button>
      <button type="button" class="peerRemove quiet">×</button>
    </div>
    <code class="peerAddress"></code>
    <div class="peerFacts muted small"></div>`;
  item.querySelector(".peerUri").textContent = uri;
  item.querySelector(".peerPing").onclick = () => pingAddress(item.querySelector(".peerAddress").textContent);
  item.querySelector(".peerRemove").onclick = () => removePeer(uri);
  return item;
}

// Nothing shows of a peer while the node is stopped: nothing is known of it
// then, and nothing is trying to reach it.
function fillPeer(item, peer) {
  const up = running && peer.up;
  const down = running && !peer.up;
  const dot = item.querySelector(".dot");
  dot.classList.toggle("on", up);
  dot.classList.toggle("wait", down && !peer.lastError);
  dot.classList.toggle("bad", down && Boolean(peer.lastError));
  // The address follows from the peer's key, which is known once it has connected.
  const address = item.querySelector(".peerAddress");
  address.textContent = peer.address || "";
  address.hidden = !peer.address;
  item.querySelector(".peerFacts").replaceChildren(...joinFacts(peerFacts(peer)));
  const ping = item.querySelector(".peerPing");
  ping.textContent = t("peers.ping");
  ping.hidden = !peer.address;
  ping.disabled = pinging;
  const remove = item.querySelector(".peerRemove");
  remove.title = t("peers.remove");
  remove.setAttribute("aria-label", t("peers.remove"));
}

// peerFacts is the line under a peer's address: its state, then what the node
// reports of it, or why it is down.
function peerFacts(peer) {
  if (!running) return [];
  if (!peer.up) {
    return peer.lastError
      ? [fact("", peerState(peer), true), fact(t("peers.error"), peer.lastError, true)]
      : [fact("", peerState(peer))];
  }
  return [
    fact("", peerState(peer)),
    fact(t("peers.latency"), t("units.ms", { value: peer.latencyMs.toFixed(1) })),
    fact(t("peers.cost"), t("peers.costValue", { value: peer.cost })),
    fact(t("peers.uptime"), peer.uptime),
    fact(t("peers.traffic"), `↓ ${fmtBytes(peer.rxBytes)} ↑ ${fmtBytes(peer.txBytes)}`),
  ];
}

function joinFacts(facts) {
  return facts.flatMap((fact, index) => (index ? [" · ", fact] : [fact]));
}

function fact(title, text, bad = false) {
  const span = document.createElement("span");
  if (title) span.title = title;
  span.textContent = text;
  if (bad) span.className = "bad";
  return span;
}

// The state of a peer.
function peerState(peer) {
  if (!running) return "";
  if (peer.up) return t("peers.up");
  return t(peer.lastError ? "peers.down" : "peers.connecting");
}

// A hint in place of the list while there is nothing to list.
function emptyItem() {
  const item = document.createElement("li");
  item.className = "peer muted";
  item.textContent = t("peers.empty");
  return item;
}

// One line per probe, like ping(1). A session that fails ends with its error.
function appendPingLine(probe) {
  const out = $("pingOut");
  if (probe.done) {
    out.textContent += probe.err ? `${t("ping.error", { error: probe.err })}\n` : "";
    return;
  }
  let line;
  if (probe.err === "timeout") line = t("ping.timeout", { seq: probe.seq });
  else if (probe.err) line = `seq=${probe.seq} ${probe.err}`;
  else line = t("ping.probe", { seq: probe.seq, rtt: probe.rttMs.toFixed(1) });
  out.textContent += `${line}\n`;
}

function describePing(summary) {
  const rtt = summary.received
    ? t("ping.rtt", { min: summary.minMs.toFixed(1), avg: summary.avgMs.toFixed(1), max: summary.maxMs.toFixed(1) })
    : t("ping.noReplies");
  return t("ping.summary", {
    sent: summary.sent,
    received: summary.received,
    loss: Math.round(summary.lossPct),
    rtt,
    reason: pingReason(summary.reason),
  });
}

// The reasons the node reports, translated; anything else shows as it is.
function pingReason(reason) {
  const key = `ping.reason.${reason}`;
  return lookup(yggdrasilLocales[lang], key) ?? lookup(yggdrasilLocales.en, key) ?? reason;
}

function code(text) {
  const element = document.createElement("code");
  element.textContent = text;
  return element;
}

function fmtBytes(n) {
  const units = ["B", "KiB", "MiB", "GiB"];
  let i = 0;
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i++;
  }
  return `${n.toFixed(i ? 1 : 0)} ${units[i]}`;
}

// The badge is live state, so it keeps its string key and is translated again
// whenever the language changes.
function setBadge(key, params = {}, kind = "") {
  badge = { key, params, kind };
  renderBadge();
}

function renderBadge() {
  $("wasmStatus").textContent = t(badge.key, badge.params);
  $("wasmStatus").className = `badge ${badge.kind}`;
  // Once the page is ready, the bar has better things to show.
  $("wasmStatus").hidden = badge.key === "status.ready";
}

// setLoadProgress shows how much of the wasm module has arrived. Without a
// size from the server there is no percentage: the bar runs on its own, and
// only the amount so far is written.
function setLoadProgress(loaded, total) {
  const bar = $("loadBar");
  bar.hidden = false;
  let percent = 0;
  if (total) {
    percent = Math.min(100, (100 * loaded) / total);
    bar.value = percent;
  } else {
    bar.removeAttribute("value");
  }
  setBadge(
    total ? "status.loadingProgress" : "status.loadingUnknown",
    { loaded: megabytes(loaded), total: megabytes(total), percent: Math.floor(percent) },
  );
}

function megabytes(bytes) {
  return (bytes / 1e6).toFixed(1);
}

function appendLog(level, line) {
  const log = $("log");
  const atBottom = log.scrollTop + log.clientHeight >= log.scrollHeight - 4;
  log.append(`[${level}] ${line}\n`);
  if (log.textContent.split("\n").length > 600) {
    log.textContent = log.textContent.split("\n").slice(-500).join("\n");
  }
  if (atBottom) log.scrollTop = log.scrollHeight;
}
