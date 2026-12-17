// Page-side driver for the Web Worker that hosts the node.

const $ = (id) => document.getElementById(id);

// Identity and peers survive reloads. The private key lives in localStorage,
// which is enough for a spike and not for a release.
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

const savedPeers = () => store.get("peers", []);
const savedPeerRows = () => savedPeers().map((uri) => ({ uri }));

class NodeClient {
  constructor() {
    this.worker = new Worker("./worker.js");
    this.pending = new Map();
    this.seq = 0;
    this.onlog = () => {};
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
let running = false;
let pollTimer = null;

client.onlog = (level, line) => appendLog(level, line);
client.onexit = (message) => {
  setBadge(`wasm exited${message.error ? `: ${message.error}` : ""}`, "bad");
  setRunning(false);
};

client.ready
  .then(async () => {
    const info = await client.call("version");
    $("version").textContent = `${info.version} · yggdrasil-go ${info.upstream}`;
    setBadge("wasm ready", "ok");
    $("start").disabled = false;
    renderPeers(savedPeerRows());
  })
  .catch((err) => {
    setBadge(`wasm failed: ${err.message}`, "bad");
    appendLog("error", String(err));
  });

$("start").onclick = async () => {
  $("start").disabled = true;
  try {
    const identity = await client.call("start", { privateKey: store.get("key", ""), peers: savedPeers() });
    store.set("key", identity.privateKey);
    renderIdentity(identity);
    setRunning(true);
    await refresh();
  } catch (err) {
    appendLog("error", `start: ${err.message}`);
    $("start").disabled = false;
  }
};

$("stop").onclick = async () => {
  try {
    await client.call("stop");
  } catch (err) {
    appendLog("error", `stop: ${err.message}`);
  }
  setRunning(false);
};

$("newIdentity").onclick = async () => {
  if (!confirm("Forget the current identity? The node gets a new address.")) return;
  if (running) await $("stop").onclick();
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

$("echoForm").onsubmit = async (event) => {
  event.preventDefault();
  $("echoResult").textContent = "waiting…";
  try {
    const { rttMs } = await client.call("echo", {
      address: $("echoAddress").value.trim(),
      payload: $("echoPayload").value,
    });
    $("echoResult").textContent = `ok, round trip ${rttMs.toFixed(0)} ms`;
  } catch (err) {
    $("echoResult").textContent = `failed: ${err.message}`;
  }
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
    const status = await client.call("status");
    $("uptime").textContent = status.uptime;
    $("counts").textContent = `${status.sessions} / ${status.paths}`;
    renderPeers(status.peers);
  } catch (err) {
    appendLog("error", `status: ${err.message}`);
  }
}

function setRunning(value) {
  running = value;
  $("start").disabled = value;
  $("stop").disabled = !value;
  $("echoForm").querySelector("button").disabled = !value;
  clearInterval(pollTimer);
  if (value) {
    pollTimer = setInterval(refresh, 1000);
  } else {
    $("uptime").textContent = $("counts").textContent = "—";
    renderPeers(savedPeerRows());
  }
}

function renderIdentity(identity) {
  $("address").textContent = identity.address || "—";
  $("subnet").textContent = identity.subnet || "—";
  $("publicKey").textContent = identity.publicKey || "—";
}

function renderPeers(peers) {
  $("peerTable").querySelector("tbody").replaceChildren(...peers.map(peerRow));
}

function peerRow(peer) {
  const row = document.createElement("tr");
  row.append(
    cell(peer.uri, "code"),
    cell(peer.up ? "up" : peer.lastError ? `down: ${peer.lastError}` : "connecting"),
    cell(peer.up ? `${fmtBytes(peer.rxBytes)} / ${fmtBytes(peer.txBytes)}` : "—"),
    cell(peer.up ? `${peer.latencyMs.toFixed(1)} ms` : "—"),
    cell(peer.uptime || "—"),
  );
  const remove = document.createElement("button");
  remove.textContent = "Remove";
  remove.onclick = () => removePeer(peer.uri);
  const last = document.createElement("td");
  last.append(remove);
  row.append(last);
  return row;
}

function cell(text, tag) {
  const td = document.createElement("td");
  if (tag) {
    const element = document.createElement(tag);
    element.textContent = text;
    td.append(element);
  } else {
    td.textContent = text;
  }
  return td;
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

function setBadge(text, kind) {
  $("wasmStatus").textContent = text;
  $("wasmStatus").className = `badge ${kind}`;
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
