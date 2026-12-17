// Hosts the Go WASM node and exposes it to the page over postMessage.
//
// Incoming:  { id, method, args }  -> a call of globalThis.yggdrasil[method]
// Outgoing:  { id, result } | { id, error } | { type: "log" | "event" | "ready" | "exit" }

self.importScripts("wasm_exec.js");

self.yggdrasilLog = (level, line) => self.postMessage({ type: "log", level, line });
// Reports that the node sends while a call is pending, such as ping probes.
self.yggdrasilEvent = (event) => self.postMessage({ type: "event", event: JSON.parse(event) });
self.yggdrasilReady = () => self.postMessage({ type: "ready" });

self.onmessage = async (event) => {
  const { id, method, args } = event.data;
  try {
    const result = await self.yggdrasil[method](...(args || []));
    self.postMessage({ id, result });
  } catch (err) {
    self.postMessage({ id, error: err instanceof Error ? err.message : String(err) });
  }
};

async function boot() {
  const go = new Go();
  go.exit = (code) => self.postMessage({ type: "exit", code });

  // The module is shipped gzipped; GitHub Pages serves .wasm uncompressed.
  const moduleURL = new URL("./main.wasm", self.location.href);
  let body;
  if (typeof DecompressionStream === "function") {
    const response = await fetch(new URL("./main.wasm.gz", self.location.href));
    if (!response.ok) throw new Error(`fetch main.wasm.gz: HTTP ${response.status}`);
    body = response.body.pipeThrough(new DecompressionStream("gzip"));
  } else {
    const response = await fetch(moduleURL);
    if (!response.ok) throw new Error(`fetch main.wasm: HTTP ${response.status}`);
    body = response.body;
  }
  const { instance } = await WebAssembly.instantiateStreaming(
    new Response(body, { headers: { "Content-Type": "application/wasm" } }),
    go.importObject,
  );
  await go.run(instance);
}

boot().catch((err) => {
  console.error(err);
  self.postMessage({ type: "exit", error: err instanceof Error ? err.message : String(err) });
});
