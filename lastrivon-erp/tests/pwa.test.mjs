import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";

const root = new URL("../", import.meta.url);
const read = (path) => readFile(new URL(path, root), "utf8");

function createWorkerHarness(fetchImpl = async () => new Response("network")) {
  const listeners = new Map();
  const stores = new Map();
  const deleted = [];
  const cacheFor = (name) => {
    if (!stores.has(name)) {
      const entries = new Map();
      stores.set(name, {
        entries,
        async addAll(urls) {
          for (const url of urls) entries.set(String(url), new Response(`precached ${url}`));
        },
        async match(request) {
          const key = typeof request === "string" ? request : request.url;
          return entries.get(key);
        },
        async put(request, response) { entries.set(typeof request === "string" ? request : request.url, response); },
      });
    }
    return stores.get(name);
  };
  const caches = {
    async open(name) { return cacheFor(name); },
    async keys() { return [...stores.keys()]; },
    async delete(name) { deleted.push(name); return stores.delete(name); },
  };
  const self = {
    location: { origin: "https://erp.test" },
    clients: { claim: async () => {} },
    skipWaiting: async () => {},
    addEventListener(type, callback) { listeners.set(type, callback); },
  };
  const context = vm.createContext({ self, caches, fetch: fetchImpl, Response, URL, console });
  return {
    listeners, stores, deleted,
    async load() { vm.runInContext((await read("public/sw.js")).replaceAll("__APP_BUILD_ID__", "test-build"), context); },
    async dispatch(type, event) { listeners.get(type)(event); if (event.pending) await Promise.all(event.pending); },
    cacheFor,
  };
}

function lifecycleEvent() {
  const pending = [];
  return { pending, waitUntil(promise) { pending.push(Promise.resolve(promise)); } };
}

test("manifest declares standalone app and every icon resource exists at its advertised dimensions", async () => {
  const manifest = JSON.parse(await read("public/manifest.webmanifest"));
  assert.equal(manifest.display, "standalone");
  assert.equal(manifest.scope, "/");
  assert.ok(manifest.start_url.startsWith("/"));
  assert.ok(manifest.icons.some((icon) => icon.purpose === "maskable"));
  for (const icon of manifest.icons) {
    const path = `public${icon.src}`;
    const png = await readFile(new URL(path, root));
    assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a", `${path} must be a PNG`);
    const width = png.readUInt32BE(16);
    const height = png.readUInt32BE(20);
    assert.equal(`${width}x${height}`, icon.sizes);
  }
  const offlineHtml = await read("src/app/offline/page.tsx");
  assert.match(offlineHtml, /You’re offline/);
});

test("public login and landing screens do not disclose demo passwords", async () => {
  const [login, landing, readme] = await Promise.all([read("src/app/login/page.tsx"), read("src/app/page.tsx"), read("README.md")]);
  const pagesHttp = await read("e2e/pages-http.mjs");
  const flowPy = await readFile(new URL("../scripts/e2e_business_flow.py", root), "utf8");
  for (const source of [login, landing, readme, pagesHttp, flowPy]) {
    assert.doesNotMatch(source, /forge123|manager123|staff123|engineer123|dept123|operator123/);
  }
  assert.doesNotMatch(await read("../README.md"), /six-role|src\/middleware\.ts/);
});

test("worker precaches only the public shell and removes older Lastrivon cache versions", async () => {
  const h = createWorkerHarness();
  h.cacheFor("lastrivon-pwa-old");
  await h.load();
  await h.dispatch("install", lifecycleEvent());
  const cache = h.cacheFor("lastrivon-pwa-test-build");
  assert.ok(await cache.match("/offline"));
  assert.ok(await cache.match("/manifest.webmanifest"));
  assert.equal([...cache.entries.keys()].some((key) => key.startsWith("/api/")), false);
  const activation = lifecycleEvent();
  await h.dispatch("activate", activation);
  assert.deepEqual(h.deleted, ["lastrivon-pwa-old"]);
});

test("API and private requests are not intercepted; online navigations use the network", async () => {
  let fetchCount = 0;
  const h = createWorkerHarness(async () => { fetchCount += 1; return new Response("server page"); });
  await h.load();
  const apiEvent = { request: { method: "GET", url: "https://erp.test/api/private", mode: "cors" }, respondWith() { throw new Error("API must not be handled by the service worker"); } };
  h.listeners.get("fetch")(apiEvent);
  const navigation = { request: { method: "GET", url: "https://erp.test/home", mode: "navigate" }, promise: null, respondWith(promise) { this.promise = promise; } };
  h.listeners.get("fetch")(navigation);
  assert.equal((await navigation.promise).status, 200);
  assert.equal(fetchCount, 1);
});

test("offline navigation returns the generic offline page and never claims a business mutation", async () => {
  const h = createWorkerHarness(async () => { throw new Error("offline"); });
  await h.load();
  await h.dispatch("install", lifecycleEvent());
  const event = { request: { method: "GET", url: "https://erp.test/invoices/42", mode: "navigate" }, promise: null, respondWith(promise) { this.promise = promise; } };
  h.listeners.get("fetch")(event);
  const response = await event.promise;
  assert.equal(response.status, 200);
  assert.match(await response.text(), /precached \/offline/);
  assert.doesNotMatch(await read("public/sw.js"), /localStorage|indexedDB|BackgroundSync|pushManager/);
});

test("versioned static assets are cached without caching HTML or APIs", async () => {
  let fetchCount = 0;
  const h = createWorkerHarness(async () => { fetchCount += 1; return new Response("hashed bundle"); });
  await h.load();
  const request = { method: "GET", url: "https://erp.test/_next/static/chunks/app.hash.js", mode: "cors" };
  const first = { request, promise: null, respondWith(promise) { this.promise = promise; } };
  h.listeners.get("fetch")(first);
  assert.equal(await (await first.promise).text(), "hashed bundle");
  const second = { request, promise: null, respondWith(promise) { this.promise = promise; } };
  h.listeners.get("fetch")(second);
  assert.equal(await (await second.promise).text(), "hashed bundle");
  assert.equal(fetchCount, 1);
});
