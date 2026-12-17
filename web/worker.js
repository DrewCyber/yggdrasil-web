// Hosts the Go WASM node and exposes it to the page over postMessage.
//
// Incoming:  { id, method, args }  -> a call of globalThis.yggdrasil[method]
// Outgoing:  { id, result } | { id, error } | { type: "log" | "event" | "load" | "ready" | "exit" }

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
  const compressible = typeof DecompressionStream === "function";
  const url = new URL(compressible ? "./main.wasm.gz" : "./main.wasm", self.location.href);
  let body = await download(url);
  if (compressible) body = body.pipeThrough(new DecompressionStream("gzip"));
  const { instance } = await WebAssembly.instantiateStreaming(
    new Response(body, { headers: { "Content-Type": "application/wasm" } }),
    go.importObject,
  );
  await go.run(instance);
}

// download fetches the module and reports how much of it has arrived, so that
// the page can show the download: the module is several megabytes, and on a
// slow link that takes a while.
async function download(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`fetch ${url.pathname}: HTTP ${response.status}`);
  const total = Number(response.headers.get("Content-Length")) || 0;
  const reader = response.body.getReader();
  let loaded = 0;
  return new ReadableStream({
    async pull(controller) {
      const { done, value } = await reader.read();
      if (done) return controller.close();
      loaded += value.byteLength;
      self.postMessage({ type: "load", loaded, total });
      controller.enqueue(value);
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
}

boot().catch((err) => {
  console.error(err);
  self.postMessage({ type: "exit", error: err instanceof Error ? err.message : String(err) });
});
