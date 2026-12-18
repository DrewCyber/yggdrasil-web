// Pages of the Yggdrasil network, shown inside this page. The service worker
// sw.js answers for every address under proxy/, and hands each request here:
// the page sends it through the node and rewrites what comes back, so that
// the page's own addresses lead through the proxy as well. Nothing in a page
// from the network runs as script: a page shares this origin with the node,
// and with the node's key.

// …/proxy/, under which the network's addresses live.
const PROXY_SCOPE = new URL("proxy/", document.baseURI);

// Headers of a request that are the server's business. The node adds what
// the rest needs, and never asks for an encoding: the answer comes whole.
const SENT_HEADERS = new Set([
  "accept",
  "accept-language",
  "cache-control",
  "content-type",
  "if-modified-since",
  "if-none-match",
  "if-range",
  "pragma",
  "range",
  "user-agent",
]);

// Headers of an answer that do not pass on as they came: the page sets its
// own policy, and the worker sizes the body itself.
const DROPPED_HEADERS = new Set([
  "content-length",
  "content-security-policy",
  "content-security-policy-report-only",
  "strict-transport-security",
  "x-frame-options",
  "refresh",
  "alt-svc",
]);

const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const NO_BODY = new Set([204, 205, 304]);

// The policy of every page shown: no script, no plugin, and forms stay on
// this origin.
const PAGE_POLICY = "script-src 'none'; object-src 'none'; base-uri 'self'; form-action 'self'";

// Attributes that hold an address, by name wherever they appear.
const URL_ATTRIBUTES = new Set([
  "href",
  "src",
  "action",
  "formaction",
  "poster",
  "data",
  "cite",
  "longdesc",
  "background",
  "manifest",
  "profile",
  "codebase",
  "classid",
  "usemap",
  "xlink:href",
  "xml:base",
]);

// Pages kept in the bookmarks from one visit to the next.
const DEFAULT_BOOKMARKS = ["http://howto.ygg/", "http://portal.ygg/", "http://myip.ygg/"];
const bookmarked = () => store.get("bookmarks", DEFAULT_BOOKMARKS);
let bookmarksKey = ""; // what the tiles were last built from

let workerReady = false;
let workerError = "";
let pending = "";

// What the frame shows. A page once opened stays in it, also under the start
// page, so that coming back to it needs no second load.
let pageOpen = false;
let cover = false; // the start page lies over the frame, whatever arrives in it
let loading = false;
let loadTimer = null;

// The history as far as the page keeps track of it: the addresses it has
// shown and where among them the frame is. The browser keeps the entries
// itself, and knows more than this: the page counts only its own.
let shown = [];
let cursor = -1;
let stepping = 0; // steps asked of the history and not taken yet; back is negative
let stepTimer = null; // gives up waiting for a step that leads nowhere
let fresh = false; // a page is on its way to an entry of its own
let reloading = false;

$("browserForm").onsubmit = (event) => {
  event.preventDefault();
  const url = addressURL($("browserAddress").value);
  if (url) openAddress(url);
};
$("startForm").onsubmit = (event) => {
  event.preventDefault();
  const url = addressURL($("startAddress").value);
  if (url) openAddress(url);
};
$("startAddress").addEventListener("input", renderStars);

// The star in the bar stands for the page shown; the one on the start page,
// for the address typed there.
$("bookmarkPage").onclick = () => toggleBookmark(shown[cursor]);
$("addBookmark").onclick = () => toggleBookmark(addressURL($("startAddress").value)?.href);

$("goHome").onclick = showStart;
// The history is one chain for the page and the frame in it, and the page
// asks for every step itself.
$("goBack").onclick = () => {
  // From the start page, back is the page it lies over.
  if (!pageOpen) {
    if (cursor >= 0) uncover();
    return;
  }
  step(-1);
};
$("goForward").onclick = () => step(1);

// A page gone back to comes through the node again, like one newly opened.
function step(direction) {
  stepping += direction;
  cover = false;
  setLoading(true);
  // Should the history have nowhere to step to, the bar does not wait.
  clearTimeout(stepTimer);
  stepTimer = setTimeout(() => {
    stepping = 0;
    setLoading(false);
  }, 3000);
  if (direction < 0) history.back();
  else history.forward();
}

// One button again: it reloads the page, and stops the loading of one.
$("reloadPage").onclick = () => {
  const frame = $("page");
  if (loading) {
    frame.contentWindow.stop();
    // The page that was on its way is not coming: nothing is waited for.
    stepping = 0;
    clearTimeout(stepTimer);
    fresh = false;
    reloading = false;
    setLoading(false);
  } else {
    reloading = true;
    frame.contentWindow.location.reload();
  }
};

// The address bar follows the page, wherever a link or a form led.
$("page").addEventListener("load", () => {
  setLoading(false);
  const address = frameAddress();
  const direction = Math.sign(stepping);
  stepping = 0;
  clearTimeout(stepTimer);
  // The frame before its first page: the entry the page started from.
  if (!address) {
    fresh = false;
    reloading = false;
    cover = false;
    pageOpen = false;
    renderBrowser();
    return;
  }
  watchFrame();
  if (reloading) {
    reloading = false;
    if (cursor < 0) {
      shown = [address];
      cursor = 0;
    } else {
      shown[cursor] = address;
    }
  } else if (direction) {
    // An entry the browser had: the nearest one in the step's direction that
    // shows the address, for a step may come to nothing when another follows
    // it at once. The entry may also be older than this page's memory of it.
    const found = nearest(address, direction);
    cursor = found ?? Math.min(Math.max(cursor + direction, 0), shown.length);
    shown[cursor] = address;
  } else if (!fresh && shown[cursor - 1] === address) {
    cursor -= 1; // the browser's own back
  } else if (!fresh && shown[cursor + 1] === address) {
    cursor += 1; // the browser's own forward
  } else {
    // An entry the browser added.
    shown = shown.slice(0, cursor + 1);
    shown.push(address);
    cursor = shown.length - 1;
  }
  fresh = false;
  pageOpen = !cover;
  // The page's own address, so that a reload opens the same page.
  if (!cover) history.replaceState(null, "", `#${address}`);
  renderBrowser();
});

// The page the frame shows sets off for another: the bar says so until it
// has arrived.
function watchFrame() {
  let doc;
  try {
    doc = $("page").contentDocument;
  } catch {
    return;
  }
  if (!doc) return;
  doc.addEventListener("click", (event) => {
    if (followsLink(event)) leaving();
  }, true);
  doc.addEventListener("submit", () => leaving(), true);
  // The page on its way out: a step has been taken, and its page is coming.
  doc.addEventListener("pagehide", () => clearTimeout(stepTimer), true);
}

// nearest is the place nearest to the cursor, in a direction, that shows the
// address; null when no place in that direction does.
function nearest(address, direction) {
  for (let i = cursor + direction; i >= 0 && i < shown.length; i += direction) {
    if (shown[i] === address) return i;
  }
  return null;
}

// leaving: the page sets off for another, by a link or a form. A step asked
// of the history, should one still be waited for, is not what brings it.
function leaving() {
  stepping = 0;
  clearTimeout(stepTimer);
  fresh = true;
  setLoading(true);
}

// followsLink tells whether a click takes the page to another address.
function followsLink(event) {
  if (event.defaultPrevented || event.button !== 0) return false;
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return false;
  const link = event.target?.closest?.("a[href]");
  if (!link || link.hasAttribute("download")) return false;
  if (link.target && link.target !== "_self") return false;
  return !/^\s*#/.test(link.getAttribute("href") || "");
}

// An address opened in a tab of its own, or left in the address of this page,
// comes here in the fragment.
const handed = location.hash.slice(1);
if (/^https?:\/\//i.test(handed)) {
  pending = handed;
  history.replaceState(null, "", location.pathname + location.search);
}

// The worker hands requests over; each is answered through the port it came by.
navigator.serviceWorker?.addEventListener("message", (event) => {
  const port = event.ports[0];
  const message = event.data;
  if (message?.type !== "ygg-fetch" || !port) return;
  serve(message.request).then(
    (reply) => port.postMessage(reply, reply.body instanceof ArrayBuffer ? [reply.body] : []),
    (err) => port.postMessage({ error: String(err?.message ?? err) }),
  );
});

(async () => {
  if ("serviceWorker" in navigator) {
    try {
      await startWorker();
      workerReady = true;
    } catch (err) {
      workerError = err.message;
    }
  } else {
    workerError = "navigator.serviceWorker is missing";
  }
  renderBrowser();
})();

// renderBrowser brings the bar, the frame and the start page in line with the
// page's state. app.js calls it whenever the node changes.
function renderBrowser() {
  $("browserAddress").disabled = !workerReady;
  $("startAddress").disabled = !workerReady;
  $("browserAddress").value = pageOpen ? shown[cursor] ?? "" : "";
  $("goHome").disabled = !pageOpen;
  $("reloadPage").disabled = !pageOpen;
  $("reloadPage").textContent = loading ? "×" : "↻";
  $("reloadPage").title = t(loading ? "browser.stop" : "browser.reload");
  // From the start page, back leads to the page it lies over.
  $("goBack").disabled = pageOpen ? cursor <= 0 : cursor < 0;
  $("goForward").disabled = !pageOpen || cursor >= shown.length - 1;
  $("pageProgress").classList.toggle("active", loading);
  $("page").hidden = !pageOpen;
  $("start").hidden = pageOpen;
  renderStars();
  renderBookmarks();

  // Without the worker no page can be shown. With the node stopped, the start
  // page says so and starts it; nothing opens until then.
  const unsupported = workerError ? `${t("browser.unsupported")} (${workerError})` : "";
  $("browserMessage").textContent = unsupported;
  $("nodeNotice").hidden = running;
  $("openAddress").disabled = !running;
  if (unsupported || !running) return;
  // An address handed over by a tab of its own waited for this moment. It is
  // taken first: showing a page renders the browser again.
  if (pending) {
    const handed = pending;
    pending = "";
    showPage(new URL(handed));
  }
}

// setLoading says whether a page is on its way. Should the frame never say
// it arrived, the bar gives up on its own.
function setLoading(value) {
  clearTimeout(loadTimer);
  loading = value;
  if (value) loadTimer = setTimeout(() => setLoading(false), 90000);
  renderBrowser();
}

// startWorker brings the worker up. A newer version of it takes over from the
// one in place as soon as it is installed, and before the page shows any:
// nothing in the old one is worth keeping.
async function startWorker() {
  const registration = await navigator.serviceWorker.register("sw.js", { scope: PROXY_SCOPE.pathname });
  const was = registration.active;
  const takeOver = () => {
    for (const worker of [registration.installing, registration.waiting]) worker?.postMessage("skipWaiting");
  };
  registration.addEventListener("updatefound", () => registration.installing?.addEventListener("statechange", takeOver));
  await registration.update().catch(() => {});
  takeOver();
  const arriving = registration.installing ?? registration.waiting;
  for (let i = 0; i < 100; i++) {
    const ready = arriving
      ? registration.active && registration.active !== was && (!registration.installing && !registration.waiting)
      : registration.active;
    if (ready) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  if (!registration.active) throw new Error("the service worker did not start");
}

// Pages open through the node. With it stopped, the start page is what comes
// up, and its button that starts the node draws the eye.
function openAddress(url) {
  if (running) return showPage(url);
  if (pageOpen) showStart();
  pointAtStart();
}

let attentionTimer = null;

function pointAtStart() {
  const button = $("startNode");
  button.classList.remove("attention");
  void button.offsetWidth; // read, so that the animation starts over
  button.classList.add("attention");
  button.focus();
  clearTimeout(attentionTimer);
  attentionTimer = setTimeout(() => button.classList.remove("attention"), 1500);
}

// toggleBookmark puts a page among the bookmarks or takes it out; it says
// which it did.
function toggleBookmark(url) {
  if (!url) return false;
  // Pages are kept as the browser writes their addresses, so that one is not
  // kept twice under two spellings.
  const page = new URL(url).href;
  const pages = bookmarked();
  const marked = pages.includes(page);
  store.set("bookmarks", marked ? pages.filter((kept) => kept !== page) : [...pages, page]);
  renderStars();
  renderBookmarks();
  return !marked;
}

// renderStars fills the two stars for the pages they stand for.
function renderStars() {
  const pages = bookmarked();
  const shownPage = pageOpen ? shown[cursor] : "";
  fillStar($("bookmarkPage"), shownPage, pages);
  $("bookmarkPage").disabled = !shownPage;
  fillStar($("addBookmark"), addressURL($("startAddress").value)?.href ?? "", pages);
}

function fillStar(button, page, pages) {
  const marked = Boolean(page) && pages.includes(page);
  button.textContent = marked ? "★" : "☆";
  button.classList.toggle("marked", marked);
  button.setAttribute("aria-pressed", String(marked));
  button.title = t(marked ? "start.remove" : "start.add");
}

// renderBookmarks lays the bookmarks out as tiles, and lets them wait while
// the node is stopped.
function renderBookmarks() {
  const pages = bookmarked();
  const key = `${lang}\n${pages.join("\n")}`;
  if (key !== bookmarksKey) {
    bookmarksKey = key;
    $("bookmarks").replaceChildren(...pages.map(bookmarkItem));
    $("bookmarksEmpty").hidden = pages.length > 0;
  }
  $("bookmarksBlock").classList.toggle("inert", !running);
}

function bookmarkItem(url) {
  const page = new URL(url);
  const item = document.createElement("li");
  item.className = "bookmarkItem";
  item.innerHTML = `
    <button type="button" class="bookmark">
      <strong></strong>
      <span class="muted small"></span>
    </button>
    <button type="button" class="bookmarkRemove quiet">×</button>`;
  item.querySelector("strong").textContent = page.hostname;
  item.querySelector("span").textContent = url;
  item.querySelector(".bookmark").onclick = () => openAddress(page);
  const remove = item.querySelector(".bookmarkRemove");
  remove.title = t("start.remove");
  remove.setAttribute("aria-label", t("start.remove"));
  remove.onclick = () => toggleBookmark(url);
  return item;
}

// shownHost is the host of the page the frame shows: the address the ping's
// window starts from.
window.shownHost = () => (pageOpen && shown[cursor] ? new URL(shown[cursor]).hostname.replace(/^\[|\]$/g, "") : "");

// showPage opens an address of the network in the frame.
function showPage(url) {
  stepping = 0;
  fresh = true;
  cover = false;
  pageOpen = true;
  setLoading(true);
  $("page").src = toProxy(url.href);
}

// showStart lays the start page over the frame. The page in the frame stays
// where it is, in the history too: back from the start page is that page,
// back from that the one before.
function showStart() {
  if (!pageOpen) return;
  pageOpen = false;
  cover = true;
  history.replaceState(null, "", location.pathname + location.search);
  renderBrowser();
}

// uncover takes the start page off the page in the frame.
function uncover() {
  cover = false;
  pageOpen = true;
  history.replaceState(null, "", `#${shown[cursor]}`);
  renderBrowser();
}

// frameAddress is the address of the network the frame shows, if it is one.
function frameAddress() {
  try {
    return fromProxy($("page").contentWindow.location.href);
  } catch {
    // A page that is not ours to read.
    return "";
  }
}

// addressURL reads an address as typed: a bare name gets http:// in front.
function addressURL(text) {
  const typed = text.trim();
  if (!typed) return null;
  try {
    const url = new URL(/^[a-z][\w+.-]*:/i.test(typed) ? typed : `http://${typed}`);
    return url.hostname ? url : null;
  } catch {
    return null;
  }
}

// serve sends one request of the worker's through the node, and shapes the
// answer for the worker: the page, a redirect, or a notice.
async function serve({ method, url, headers, body }) {
  if (!running) return notice(503, t("browser.stopped"));
  const sent = {};
  let referer = "";
  for (const [name, value] of headers) {
    const lower = name.toLowerCase();
    if (SENT_HEADERS.has(lower)) sent[lower] = value;
    // Where the request came from on the network, which the browser knows
    // only as an address under the proxy.
    if (lower === "referer") referer = fromProxy(value);
  }
  if (referer) sent.referer = referer;
  try {
    const reply = await client.call("fetch", {
      method,
      url,
      headers: sent,
      body: body ? encodeBase64(new Uint8Array(body)) : "",
    });
    return await shape(reply, method);
  } catch (err) {
    return notice(502, t("browser.failed", { error: err.message }));
  }
}

// shape filters the node's answer. A redirect goes back as one, to the
// address it leads to under the proxy, so that the browser goes there and
// knows it did. A page or a stylesheet has its addresses rewritten.
async function shape(reply, method) {
  const headers = {};
  for (const [name, value] of Object.entries(reply.headers)) {
    if (!DROPPED_HEADERS.has(name)) headers[name] = value;
  }
  if (REDIRECTS.has(reply.status) && headers.location) {
    return { status: reply.status, location: toProxy(headers.location) };
  }
  const status = reply.status;
  const statusText = reply.statusText;
  if (method === "HEAD" || NO_BODY.has(status)) return { status, statusText, headers, body: null };

  const bytes = reply.body ? decodeBase64(reply.body) : null;
  const type = charsetOf(headers["content-type"]);
  if (bytes && type.name === "text/html") {
    headers["content-type"] = "text/html; charset=utf-8";
    const page = rewriteHTML(type.decode(bytes), new URL(reply.url));
    return { status, statusText, headers, body: page };
  }
  if (bytes && type.name === "text/css") {
    headers["content-type"] = "text/css; charset=utf-8";
    return { status, statusText, headers, body: rewriteCSS(type.decode(bytes), new URL(reply.url)) };
  }
  // Anything else is the server's bytes, handed over as they are.
  return { status, statusText, headers, body: bytes ? bytes.buffer : null };
}

// notice is an answer that says why nothing else came.
function notice(status, message) {
  return { status, headers: { "Content-Type": "text/html; charset=utf-8" }, body: noticePage(message) };
}

function noticePage(message) {
  return (
    `<!doctype html><html lang="${lang}"><head><meta charset="utf-8">` +
    `<meta http-equiv="Content-Security-Policy" content="${PAGE_POLICY}">` +
    `<meta name="viewport" content="width=device-width"><title>${escapeHTML(message)}</title></head>` +
    `<body style="margin:2rem;font:15px/1.5 system-ui,sans-serif;background:#14161a;color:#d7dae0">` +
    `<p>${escapeHTML(message)}</p></body></html>`
  );
}

// charsetOf tells a text's type and how to read it; UTF-8 when nothing says.
function charsetOf(contentType) {
  const [name, ...parameters] = String(contentType || "")
    .toLowerCase()
    .split(";")
    .map((part) => part.trim());
  const charset = parameters.find((parameter) => parameter.startsWith("charset="))?.slice(8).replace(/^["']|["']$/g, "");
  let decode = (bytes) => new TextDecoder().decode(bytes);
  if (charset && charset !== "utf-8" && charset !== "utf8") {
    try {
      const decoder = new TextDecoder(charset);
      decode = (bytes) => decoder.decode(bytes);
    } catch {
      // A charset the browser does not know: read it as UTF-8.
    }
  }
  return { name: name || "", decode };
}

// toProxy is the address of a page on the network under the worker's scope,
// and fromProxy reads one back.
function toProxy(url) {
  return PROXY_SCOPE.href + url;
}

function fromProxy(url) {
  const text = String(url);
  return text.startsWith(PROXY_SCOPE.href) ? text.slice(PROXY_SCOPE.href.length) : "";
}

// rewriteHTML makes a page from the network work under the proxy: its
// addresses lead through the proxy, and nothing in it runs as script. The
// browser's own parser reads it, as it would read the page itself.
function rewriteHTML(text, url) {
  const doc = new DOMParser().parseFromString(text, "text/html");
  for (const element of doc.querySelectorAll("*")) {
    for (const attribute of Array.from(element.attributes)) {
      const name = attribute.name.toLowerCase();
      const value = attribute.value;
      if (name.startsWith("on") || (URL_ATTRIBUTES.has(name) && /^\s*javascript:/i.test(value))) {
        element.removeAttributeNode(attribute);
      } else if (URL_ATTRIBUTES.has(name)) {
        element.setAttributeNS(attribute.namespaceURI, attribute.name, proxied(value, url));
      } else if (name === "srcset" || name === "imagesrcset") {
        element.setAttributeNS(attribute.namespaceURI, attribute.name, proxiedList(value, url));
      } else if (name === "style") {
        element.setAttributeNS(attribute.namespaceURI, attribute.name, rewriteCSS(value, url));
      }
    }
    if (element.localName === "style") element.textContent = rewriteCSS(element.textContent, url);
  }

  // No script and no plugin, and no stylesheet that would fetch either.
  doc.querySelectorAll(
    "script, base, object, embed, applet, link[rel~='preload'][as='script'], link[rel~='modulepreload'], meta[http-equiv='content-security-policy' i]",
  ).forEach((element) => element.remove());

  // The page comes as UTF-8, whatever it came as.
  for (const meta of doc.querySelectorAll("meta[charset]")) meta.setAttribute("charset", "utf-8");
  for (const meta of doc.querySelectorAll("meta[http-equiv='content-type' i]")) {
    meta.setAttribute("content", "text/html; charset=utf-8");
  }
  for (const meta of doc.querySelectorAll("meta[http-equiv='refresh' i]")) {
    meta.setAttribute(
      "content",
      meta.getAttribute("content").replace(/url\s*=\s*(.*?)\s*$/i, (match, target) => `url=${proxied(target.trim().replace(/^["']|["']$/g, ""), url)}`),
    );
  }

  // A link or a form opens where it was clicked, as in a tab of its own.
  doc.querySelectorAll("a[target], area[target], form[target]").forEach((element) => element.removeAttribute("target"));

  const policy = doc.createElement("meta");
  policy.httpEquiv = "Content-Security-Policy";
  policy.content = PAGE_POLICY;
  const base = doc.createElement("base");
  base.href = toProxy(url.href.slice(0, url.href.lastIndexOf("/") + 1));
  doc.head.prepend(policy, base);
  return `<!doctype html>\n${doc.documentElement.outerHTML}`;
}

// rewriteCSS leads the addresses of a stylesheet through the proxy.
function rewriteCSS(text, base) {
  return text
    .replace(/@charset\s+[^;]+;/gi, "")
    .replace(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^'")\s]+))\s*\)/gi, (match, double, single, bare) => {
      return `url("${proxied(double ?? single ?? bare, base)}")`;
    })
    .replace(/(@import\s+)(?:"([^"]*)"|'([^']*)')/gi, (match, lead, double, single) => {
      return `${lead}"${proxied(double ?? single, base)}"`;
    });
}

// proxied is an address as the proxy reaches it, left as it is when the
// proxy reaches nothing there: the page itself, or another scheme.
function proxied(value, base) {
  const typed = value.trim();
  if (!typed || typed.startsWith("#")) return value;
  try {
    const target = new URL(typed, base);
    return /^https?:$/.test(target.protocol) ? toProxy(target.href) : value;
  } catch {
    return value;
  }
}

// proxiedList is for srcset: addresses separated by commas, each followed
// by its descriptors.
function proxiedList(value, base) {
  return value
    .split(",")
    .map((candidate) => candidate.replace(/^\s*(\S+)/, (address) => proxied(address, base)))
    .join(",");
}

function decodeBase64(text) {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function encodeBase64(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

function escapeHTML(text) {
  return String(text).replace(/[&<>"]/g, (character) => `&#${character.charCodeAt(0)};`);
}
