// Service worker of the Yggdrasil web proxy. Pages on the network live under
// its scope: http://howto.ygg/ is reached as <scope>http://howto.ygg/. The
// worker has no network of its own. It hands every request to a tab with the
// node page, which sends it through the node and answers with the page.

const SCOPE = new URL(self.registration.scope); // …/proxy/
const PAGE = new URL("../", SCOPE);             // the page with the node
const WAIT = 120000; // the node is given this long to answer

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  const target = url.href.startsWith(SCOPE.href) ? url.href.slice(SCOPE.href.length) : "";
  if (!/^https?:\/\//i.test(target)) return;
  event.respondWith(viaNode(event.request, target));
});

// A new version of this worker takes over from the one before it at once.
self.addEventListener("message", (event) => {
  if (event.data === "skipWaiting") self.skipWaiting();
});

// viaNode answers a request from the node. The answer is whatever the node
// page makes of it: the page itself, a redirect, or a notice.
async function viaNode(request, target) {
  // A tab of its own is not a place to show a page: the node page takes the
  // address from its fragment and opens it in its frame.
  if (request.destination === "document") {
    return Response.redirect(new URL(`#${target}`, PAGE).href, 302);
  }
  const tabs = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  const tab = tabs.find((client) => new URL(client.url).href.split(/[#?]/, 1)[0] === PAGE.href);
  if (!tab) return new Response("", { status: 503 });
  const body = request.method === "GET" || request.method === "HEAD" ? null : await request.arrayBuffer();
  return new Promise((resolve) => {
    const channel = new MessageChannel();
    const done = (response) => {
      clearTimeout(timer);
      channel.port1.close();
      resolve(response);
    };
    const timer = setTimeout(() => done(new Response("", { status: 504 })), WAIT);
    channel.port1.onmessage = (event) => {
      try {
        const reply = event.data;
        if (reply.error) {
          done(new Response(reply.error, { status: 502, headers: { "Content-Type": "text/plain; charset=utf-8" } }));
        } else if (reply.location) {
          done(Response.redirect(reply.location, reply.status));
        } else {
          const status = reply.status >= 200 && reply.status <= 599 ? reply.status : 502;
          done(new Response(reply.body ?? null, { status, statusText: reply.statusText, headers: reply.headers }));
        }
      } catch (err) {
        done(new Response(String(err), { status: 502 }));
      }
    };
    channel.port1.start();
    tab.postMessage(
      { type: "ygg-fetch", request: { method: request.method, url: target, headers: [...request.headers], body } },
      body ? [channel.port2, body] : [channel.port2],
    );
  });
}
