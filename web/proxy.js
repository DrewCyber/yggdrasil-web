// Pages of the Yggdrasil network, shown inside this page. They come from an
// origin of their own, yggdrasil-web-proxy, where a service worker answers for
// every address under proxy/<token>/: http://howto.ygg/ is reached as
// <proxy>proxy/<token>/http://howto.ygg/. The worker hands each request to a
// bridge page of that origin, kept out of sight in this page, which passes it
// on to here: the page sends it through the node and rewrites what comes
// back, so that the page's own addresses lead through the proxy as well. A
// page from the network runs its scripts there, on that origin. This page,
// and the node's key, are on this one, and no page from the network reaches
// them.

// Where the pages of the network come from, apart from this page: the
// repository of yggdrasil-web-proxy, in the directory of its project. Locally
// it is two ports of one machine, laid out the same way (`make serve`).
const LOCAL = ["127.0.0.1", "localhost"].includes(location.hostname);
const PROXY = `${LOCAL ? "http://127.0.0.1:8081" : "https://yabliznyk.github.io"}/yggdrasil-web-proxy/`;
const PROXY_ORIGIN = new URL(PROXY).origin;

// Every load of this page gets a token of its own, which its pages' addresses
// carry: the proxy's worker tells them from those of another tab's load.
const TOKEN = Array.from(crypto.getRandomValues(new Uint8Array(12)), (byte) => byte.toString(16).padStart(2, "0")).join("");

// …/proxy/<token>/, under which the network's addresses live.
const PROXY_SCOPE = new URL(`proxy/${TOKEN}/`, PROXY);

// Headers of a request that are the server's business. The node adds what
// the rest needs, and never asks for an encoding: the answer comes whole.
// A token the server gave the page, to have it sent back with a request, is
// the server's as well: without it a server that asks for one answers that
// the request is not the page's.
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
  "x-csrf-token",
]);

// Headers of an answer that do not pass on as they came: the page sets its
// own policy, there are no cookies, and the worker sizes the body itself.
const DROPPED_HEADERS = new Set([
  "alt-svc",
  "clear-site-data",
  "content-length",
  "content-security-policy",
  "content-security-policy-report-only",
  "cross-origin-embedder-policy",
  "cross-origin-opener-policy",
  "cross-origin-resource-policy",
  "refresh",
  "service-worker-allowed",
  "set-cookie",
  "set-cookie2",
  "strict-transport-security",
  "x-frame-options",
]);

const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const NO_BODY = new Set([204, 205, 304]);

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

// Pages kept in the bookmarks from one visit to the next, until the visitor
// keeps some of their own.
const DEFAULT_BOOKMARKS = [
  "http://howto.ygg/",
  "http://portal.ygg/",
  "http://catalog.ygg/",
  "http://atlas.ygg/",
  "http://myip.ygg/",
];
const bookmarked = () => store.get("bookmarks", DEFAULT_BOOKMARKS);
let bookmarksKey = ""; // what the tiles were last built from

let workerReady = false; // the proxy's bridge has said it is there
let workerError = ""; // why no page can be shown, as far as the bridge has said
let bridgeTimer = null; // gives up on a bridge that says nothing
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
let stepTimer = null; // forgets a step that led nowhere after as long as a page may take
let fresh = false; // a page is on its way to an entry of its own
let reloading = false;
let pendingNavigation = ""; // the address the frame is on its way to, as its request said
let htmlPage = false; // the page in the frame has the proxy's runtime in it
let blanking = false; // the frame is being emptied of a page that left the network
let left = false; // the page in the frame left the network by its own means
let pageTitle = ""; // what the page in the frame calls itself
let frameAddress = ""; // where the page in the frame says it is, by its last word
let awaiting = false; // a page asked for from the start page has not come yet: the start page stays till then
let opening = ""; // the address of that page, for the bar while it is on its way
let arriving = ""; // where a page just come says it is, for the load that is to tell of it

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

// A page gone back to comes through the node again, and may take as long as a
// page newly opened; the step is kept until it has come, or given up after
// as long as a page may take.
function step(direction) {
  stepping += direction;
  cover = false;
  setLoading(true);
  clearTimeout(stepTimer);
  stepTimer = setTimeout(() => {
    stepping = 0;
    setLoading(false);
  }, 60000);
  if (direction < 0) history.back();
  else history.forward();
}

// One button again: it reloads the page, and stops the loading of one. Both
// are asked of the page itself, which is on another origin: the proxy's
// runtime in it listens. A page without the runtime is asked for again.
$("reloadPage").onclick = () => {
  const frame = $("page");
  if (loading) {
    tellPage("ygg-stop");
    // Nothing is waited for. The page that was on its way may have come
    // already, and be stopped where it is: the proxy's worker says which page
    // the frame is at.
    const asked = pendingNavigation;
    pendingNavigation = "";
    arriving = "";
    stepping = 0;
    clearTimeout(stepTimer);
    fresh = false;
    reloading = false;
    setLoading(false);
    whereFrame().then((url) => {
      if (url && url === asked.split("#")[0] && !loading && !fresh) {
        arrive(asked);
        frameAddress = asked;
      } else {
        awaiting = false;
        opening = "";
        renderBrowser();
      }
    });
  } else {
    reloading = true;
    setLoading(true);
    if (htmlPage) tellPage("ygg-reload");
    else frame.src = toProxy(shown[cursor]);
  }
};

// The frame has loaded what it was on its way to. Its address is not to be
// read off it, being on another origin: the request that asked for it said
// so here before. A request carries no fragment, and so the page's own word
// is taken where it has spoken: the runtime in it says where it is as it
// starts. What nothing here asked for is either a step of the history within
// the page, which is a load too, or the page gone off the network: the
// proxy's worker tells the two apart, by the frame still being a page of the
// network.
$("page").addEventListener("load", () => {
  const said = arriving;
  const address =
    pendingNavigation && said.split("#")[0] === pendingNavigation.split("#")[0] ? said : pendingNavigation;
  pendingNavigation = "";
  arriving = "";
  if (address) {
    arrive(address);
    frameAddress = address;
    return;
  }
  if (blanking) return arrive("");
  whereFrame().then((url) => {
    // Within its page: the page says of that itself, as it goes. On its way
    // elsewhere by now: that is waited for instead.
    if (loading || fresh || (url && url === shown[cursor]?.split("#")[0])) return;
    arrive(url);
    if (url) frameAddress = url;
  });
});

// whereFrame asks the proxy's worker at which address of the network the
// frame is: "" when it is at none, or when nothing answered.
function whereFrame() {
  return new Promise((resolve) => {
    if (!workerReady) return resolve("");
    const channel = new MessageChannel();
    const finish = (url) => {
      clearTimeout(timer);
      channel.port1.close();
      resolve(typeof url === "string" ? url : "");
    };
    const timer = setTimeout(() => finish(""), 5000);
    channel.port1.onmessage = ({ data }) => finish(data?.url);
    channel.port1.start();
    bridge.contentWindow.postMessage({ type: "ygg-where" }, PROXY_ORIGIN, [channel.port2]);
  });
}

// arrive: the frame has loaded what it was on its way to. Its address is not
// to be read off it, being on another origin: the request that asked for it
// said so here before.
function arrive(address) {
  setLoading(false);
  const direction = Math.sign(stepping);
  stepping = 0;
  clearTimeout(stepTimer);
  if (!address) {
    fresh = false;
    reloading = false;
    htmlPage = false;
    pageTitle = "";
    frameAddress = "";
    awaiting = false;
    opening = "";
    if (direction) {
      // A step to the entry before the first page.
      cursor = -1;
    } else if (cursor >= 0 && !blanking) {
      // A page is open, and the frame loaded something this page never asked
      // for: the page sent its frame off the network by its own means. What
      // came is not shown, and is put out of the frame.
      blanking = true;
      $("page").src = "about:blank";
      cursor = -1;
      left = true;
      history.replaceState(null, "", location.pathname + location.search);
    } else {
      blanking = false;
    }
    cover = false;
    pageOpen = false;
    renderBrowser();
    return;
  }
  enter(address);
}

// enter: the frame shows a page of the network, one it has loaded or one it
// has only just come to and still loads. The address bar and the page's count
// of the history follow.
function enter(address) {
  const direction = Math.sign(stepping);
  blanking = false;
  left = false;
  // The page asked for from the start page has come: the start page goes,
  // and the page in the frame is seen from then on and not before. A start
  // page asked for meanwhile stays, whatever comes.
  if (awaiting) {
    awaiting = false;
    opening = "";
    cover = false;
  }
  // A page without the runtime in it says nothing of its name.
  if (!htmlPage) pageTitle = "";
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
  } else if (fresh || (shown[cursor] !== address && shown[cursor - 1] !== address && shown[cursor + 1] !== address)) {
    // An entry the browser added.
    shown = shown.slice(0, cursor + 1);
    shown.push(address);
    cursor = shown.length - 1;
  } else if (shown[cursor - 1] === address) {
    cursor -= 1; // the browser's own back
  } else if (shown[cursor + 1] === address) {
    cursor += 1; // the browser's own forward
  }
  // Else it is the same page again.
  fresh = false;
  pageOpen = !cover;
  mirror(address);
  renderBrowser();
}

// nearest is the place nearest to the cursor, in a direction, that shows the
// address; null when no place in that direction does.
function nearest(address, direction) {
  for (let i = cursor + direction; i >= 0 && i < shown.length; i += direction) {
    if (shown[i] === address) return i;
  }
  return null;
}

// leaving: the page in the frame sets off for another. The bar says so until
// it has come. A step asked of the history, should one still be waited for,
// is not what brings it.
function leaving() {
  stepping = 0;
  clearTimeout(stepTimer);
  fresh = true;
  pageTitle = "";
  renderTitle();
  setLoading(true);
}

// navigating: the frame is on its way to another page, by a link, a form or
// a script in it. A page this page asked for itself, a step of the history
// and a reload are accounted for already.
function navigating(url) {
  pendingNavigation = url;
  arriving = "";
  if (stepping || reloading || fresh) return;
  leaving();
}

// receive answers one request of the frame's: through the node, and back by
// the port it came by.
async function receive(request, port) {
  try {
    if (request.page) navigating(request.url);
    const reply = await serve(request);
    port.postMessage(reply, reply.body instanceof ArrayBuffer ? [reply.body] : []);
  } catch (err) {
    port.postMessage({ error: String(err?.message ?? err) });
  }
}

// tellPage asks something of the page in the frame; the proxy's runtime in
// it listens. The frame is on another origin, and nothing of it is reached
// but this way.
function tellPage(type, data = {}) {
  $("page").contentWindow.postMessage({ type, ...data }, PROXY_ORIGIN);
}

// reported: the page in the frame says where it is. It is believed as far as
// the site it is on: a page may say where on its site it is, not that it is
// on another. A page just come says so before it has loaded: that is kept for
// the load, and is no arrival. A step of the history that ends within a page
// counts as arrived. A change the page's scripts made is an entry of its own,
// as pushState is in a browser, and a step back or forth within the page
// leads to the entry that has the address.
function reported(url, change) {
  const current = pendingNavigation || shown[cursor];
  try {
    if (!current || new URL(url).origin !== new URL(current).origin) return;
  } catch {
    return;
  }
  frameAddress = url;
  if (change.start) arriving = url;
  // A page asked for from the start page has come as far as its first bytes:
  // the start page goes, though the page still loads.
  if (change.start && awaiting) return enter(url);
  // A step of the history is an arrival; a step of a page on its way out is
  // nothing.
  if (!change.start && (stepping || (change.step && !fresh))) return arrive(url);
  if (!pageOpen || fresh || cursor < 0 || shown[cursor] === url) return;
  if (change.push) {
    shown = shown.slice(0, cursor + 1);
    shown.push(url);
    cursor = shown.length - 1;
  }
  shown[cursor] = url;
  mirror(url);
  renderBrowser();
}

// titled: the page in the frame says what it is called. It is kept for the
// start page to be taken off again.
function titled(title) {
  if (!title) return;
  pageTitle = title;
  renderTitle();
}

function renderTitle() {
  document.title = pageOpen && pageTitle ? `${pageTitle} — ${t("title")}` : t("title");
}

// mirror keeps the page's own address in the address of this page, so that a
// reload opens the same page.
function mirror(address) {
  if (!cover) history.replaceState(null, "", `#${address}`);
}

// An address opened in a tab of its own, or left in the address of this page,
// comes here in the fragment.
const handed = location.hash.slice(1);
if (/^https?:\/\//i.test(handed)) {
  pending = handed;
  history.replaceState(null, "", location.pathname + location.search);
}

// The pages of the network used to live on this origin, under a service
// worker of this page's own. Nothing is left of that but its registration,
// which is taken away.
(async () => {
  for (const registration of (await navigator.serviceWorker?.getRegistrations()) ?? []) registration.unregister();
})();

// The bridge: a page of the proxy's origin, out of sight in this page. The
// proxy's worker hands it the requests of the frame, and it passes them on to
// here; the answers go back by the port the worker sent with each.
const bridge = document.createElement("iframe");
bridge.hidden = true;
const BRIDGE = new URL("bridge.html", PROXY).href;
bridge.src = BRIDGE;
expectBridge();
document.body.append(bridge);

// The bridge is on the proxy's origin, where the pages of the network are
// too, and a page from there could send it elsewhere. It is put back.
let bridgeLoads = 0;
bridge.addEventListener("load", () => {
  if (bridgeLoads++ === 0) return;
  bridge.src = BRIDGE;
  expectBridge();
  renderBrowser();
});

// expectBridge waits for the bridge to say it is there. A bridge that says
// nothing, as when the proxy's site is not up, leaves the bar saying so.
function expectBridge() {
  workerReady = false;
  clearTimeout(bridgeTimer);
  bridgeTimer = setTimeout(() => {
    if (workerReady || workerError) return;
    workerError = t("browser.noproxy");
    renderBrowser();
  }, 15000);
}

// What the bridge and the frame say. Each is heard from its own window alone,
// and believed only as far as it is harmless to believe a page from the
// network: the bridge carries requests, which any page could make; the frame
// says where it is, on the site the node saw it go to, what it is called, and
// when a link of it to a place beyond the network was followed.
window.addEventListener("message", (event) => {
  if (event.origin !== PROXY_ORIGIN) return;
  const message = event.data;
  if (event.source === bridge.contentWindow) {
    if (message?.type === "ygg-ready") {
      workerReady = true;
      workerError = "";
      event.source.postMessage({ type: "ygg-node", token: TOKEN }, PROXY_ORIGIN);
      renderBrowser();
    } else if (message?.type === "ygg-failed") {
      workerError = message.error;
      renderBrowser();
    } else if (message?.type === "ygg-fetch" && message.token === TOKEN && event.ports[0]) {
      receive(message.request, event.ports[0]);
    }
  } else if (event.source === $("page").contentWindow && message?.token === TOKEN) {
    if (message.type === "ygg-url") reported(message.url, message);
    else if (message.type === "ygg-title") titled(message.title);
    else if (message.type === "ygg-open") openOutside(message.url);
  }
});

// renderBrowser brings the bar, the frame and the start page in line with the
// page's state. app.js calls it whenever the node changes.
function renderBrowser() {
  const field = $("browserAddress");
  field.disabled = !workerReady;
  $("startAddress").disabled = !workerReady;
  // The bar shows the page, or the one on its way. A field that is being typed
  // in keeps what is typed: with neither, the bar has nothing to put in its
  // place, whatever brings the page to be drawn again, as a peer coming up.
  const bar = pageOpen ? shown[cursor] ?? "" : loading ? opening : "";
  if (bar || document.activeElement !== field) field.value = bar;
  $("goHome").disabled = !pageOpen;
  // A page on its way from the start page can be stopped there, as any other.
  $("reloadPage").disabled = !pageOpen && !loading;
  $("reloadPage").textContent = loading ? "×" : "↻";
  $("reloadPage").title = t(loading ? "browser.stop" : "browser.reload");
  // From the start page, back leads to the page it lies over.
  $("goBack").disabled = pageOpen ? cursor <= 0 : cursor < 0;
  $("goForward").disabled = !pageOpen || cursor >= shown.length - 1;
  $("pageProgress").classList.toggle("active", loading);
  $("page").hidden = !pageOpen;
  $("start").hidden = pageOpen;
  renderTitle();
  renderStars();
  renderBookmarks();

  // Without the proxy's worker no page can be shown. With the node stopped,
  // the start page says so and starts it; nothing opens until then.
  $("browserMessage").textContent = workerError
    ? t("browser.unsupported", { error: workerError })
    : left && !pageOpen
      ? t("browser.left")
      : window.nodeLight?.() === "alone"
        ? t("browser.alone")
        : "";
  $("nodeNotice").hidden = running;
  $("openAddress").disabled = !running;
  if (workerError || !running) return;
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

// showPage opens an address of the network in the frame. One that the page
// there is at, but for its fragment, is gone to within the page, as it is in
// a tab of its own: asked for anew, the frame would only jump to the
// fragment, which is no load to go by.
function showPage(url) {
  const at = htmlPage && frameAddress ? frameAddress : fromProxy($("page").src);
  if (!loading && !fresh && url.hash && at.split("#")[0] === url.href.split("#")[0] && at !== url.href) {
    cover = false;
    pageOpen = true;
    if (htmlPage) tellPage("ygg-go", { url: toProxy(url.href) });
    else reported(url.href, {});
    renderBrowser();
    return;
  }
  stepping = 0;
  fresh = true;
  // Asked for from the start page, with another page still in the frame: the
  // start page stays until the page asked for has come. That one is not to
  // be seen on the way.
  const fromStart = !pageOpen;
  cover = fromStart;
  awaiting = fromStart;
  opening = fromStart ? url.href : "";
  pageOpen = !fromStart;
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
  awaiting = false;
  opening = "";
  history.replaceState(null, "", location.pathname + location.search);
  renderBrowser();
}

// uncover takes the start page off the page in the frame.
function uncover() {
  cover = false;
  awaiting = false;
  opening = "";
  pageOpen = true;
  history.replaceState(null, "", `#${shown[cursor]}`);
  renderBrowser();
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

// serve sends one request of the frame's through the node, and shapes the
// answer for the proxy's worker: the page, a redirect, or a notice.
async function serve({ method, url, headers, body, page = false }) {
  if (!running) {
    if (page) htmlPage = false;
    return notice(503, t("browser.stopped"));
  }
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
    return await shape(reply, method, page);
  } catch (err) {
    if (page) htmlPage = false;
    return notice(502, t("browser.failed", { error: err.message }));
  }
}

// shape filters the node's answer. A redirect goes back as one, to the
// address it leads to under the proxy, so that the browser goes there and
// knows it did. A page or a stylesheet has its addresses rewritten.
async function shape(reply, method, page = false) {
  const headers = {};
  for (const [name, value] of Object.entries(reply.headers)) {
    if (!DROPPED_HEADERS.has(name)) headers[name] = value;
  }
  if (REDIRECTS.has(reply.status) && headers.location) {
    return { status: reply.status, location: toProxy(headers.location) };
  }
  const status = reply.status;
  const statusText = reply.statusText;
  if (page) htmlPage = false;
  if (method === "HEAD" || NO_BODY.has(status)) return { status, statusText, headers, body: null };

  const bytes = reply.body ? decodeBase64(reply.body) : null;
  const type = charsetOf(headers["content-type"]);
  if (bytes && type.name === "text/html") {
    headers["content-type"] = "text/html; charset=utf-8";
    if (page) htmlPage = true;
    const html = rewriteHTML(type.decode(bytes), new URL(reply.url));
    return { status, statusText, headers, body: html };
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
  // In the look of the page, as it is at the time.
  const look = getComputedStyle(document.documentElement);
  const color = (name) => look.getPropertyValue(name).trim() || "inherit";
  return (
    `<!doctype html><html lang="${lang}"><head><meta charset="utf-8">` +
    `<meta name="viewport" content="width=device-width"><title>${escapeHTML(message)}</title></head>` +
    `<body style="margin:2rem;font:15px/1.5 system-ui,sans-serif;background:${color("--bg")};color:${color("--text")}">` +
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

// toProxy is the address of a page on the network under the proxy's origin,
// and fromProxy reads one back.
function toProxy(url) {
  return PROXY_SCOPE.href + url;
}

function fromProxy(url) {
  const text = String(url);
  return text.startsWith(PROXY_SCOPE.href) ? text.slice(PROXY_SCOPE.href.length) : "";
}

// onNetwork tells a place on the network by its address, as the runtime of
// the pages does: the addresses are in 200::/7, and the names end in .ygg.
const onNetwork = (url) => /^[23][0-9a-f]{2}:|\.ygg$/i.test(url.hostname.replace(/^\[|\]$/g, ""));

// openOutside opens an address beyond the network in a tab of the browser's
// own, as a link of the page was followed there: the page's runtime says so
// for a click of the user's. The tab is the browser's affair from the first:
// it knows neither this page as its opener nor its address as a referrer.
// Nothing else opens so: not a place the frame shows, nor the proxy's own
// site, where an address of the network would come to another node page,
// nor this page's own origin, where the node is. Nor without the user's
// hand: the browser opens a tab only as the page was just touched, and the
// touch of a click in the frame is told to this page as well. Without the
// hand there would be the browser's word that a popup was blocked, and
// nothing else.
function openOutside(text) {
  let target;
  try {
    target = new URL(text);
  } catch {
    return;
  }
  if (!/^https?:$/.test(target.protocol) || onNetwork(target)) return;
  if (target.origin === location.origin || target.origin === PROXY_ORIGIN) return;
  if (!navigator.userActivation?.isActive) return;
  window.open(target.href, "_blank", "noopener,noreferrer");
}

// rewriteHTML makes a page from the network work under the proxy: its
// addresses lead through the proxy, and the proxy's runtime sits at its top.
// Its scripts stay, and run on the proxy's origin, apart from this page. The
// browser's own parser reads it, as it would read the page itself.
function rewriteHTML(text, url) {
  const doc = new DOMParser().parseFromString(text, "text/html");
  for (const element of doc.querySelectorAll("*")) {
    for (const attribute of Array.from(element.attributes)) {
      const name = attribute.name.toLowerCase();
      const value = attribute.value;
      if (URL_ATTRIBUTES.has(name)) {
        element.setAttributeNS(attribute.namespaceURI, attribute.name, proxied(value, url));
      } else if (name === "srcset" || name === "imagesrcset") {
        element.setAttributeNS(attribute.namespaceURI, attribute.name, proxiedList(value, url));
      } else if (name === "style") {
        element.setAttributeNS(attribute.namespaceURI, attribute.name, rewriteCSS(value, url));
      } else if (name === "integrity") {
        // A hash of the server's answer says nothing of one that came through
        // the proxy changed, as a stylesheet's does.
        element.removeAttributeNode(attribute);
      }
    }
    if (element.localName === "style") element.textContent = rewriteCSS(element.textContent, url);
  }

  // No base of the page's own and no plugin; the page's policy gives way to
  // the proxy's, which comes with the answer.
  doc.querySelectorAll("base, object, embed, applet, meta[http-equiv='content-security-policy' i]").forEach((element) =>
    element.remove(),
  );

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

  const base = doc.createElement("base");
  base.href = toProxy(url.href.slice(0, url.href.lastIndexOf("/") + 1));
  const runtime = doc.createElement("script");
  runtime.src = new URL("runtime.js", PROXY).href;
  runtime.dataset.yggNode = location.origin;
  doc.head.prepend(base, runtime);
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
// proxy reaches nothing there: the page itself, another scheme, or a place
// beyond the network, as the clearnet is. Of such a place nothing is asked
// of the node: a link to it opens in a tab of the browser's own (openOutside).
function proxied(value, base) {
  const typed = value.trim();
  if (!typed || typed.startsWith("#")) return value;
  try {
    const target = new URL(typed, base);
    return /^https?:$/.test(target.protocol) && onNetwork(target) ? toProxy(target.href) : value;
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
