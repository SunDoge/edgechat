const CACHE = "edgechat-shell-__BUILD_ID__";
const PRECACHE = ["__EDGECHAT_PRECACHE__"].filter(path => path.startsWith("/assets/"));
const SHARE_DATABASE = "edgechat-share-target";
const SHARE_STORE = "shares";
const PUSH_DATABASE = "edgechat-push";
const PUSH_STORE = "configs";
const PREFETCH_CACHE = "edgechat-push-prefetch-v1";
const PREFETCH_MAX_BYTES = 512 * 1024;
const PREFETCH_TTL_MS = 30_000;
const PREFETCH_SLOT = "/_edgechat-prefetch/sync";
const SHARE_TTL_MS = 24 * 60 * 60 * 1000;
const SHARE_MAX_TEXT = 16000;
const SHARE_MAX_FILE_BYTES = 25 * 1024 * 1024;
const SHARE_MAX_FILES = 10;
const SHARE_MAX_TOTAL_FILE_BYTES = 100 * 1024 * 1024;

function shareDatabase() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(SHARE_DATABASE, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(SHARE_STORE, { keyPath: "id" });
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function pushDatabase() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(PUSH_DATABASE, 2);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(PUSH_STORE)) request.result.createObjectStore(PUSH_STORE, { keyPath: "id" });
      if (!request.result.objectStoreNames.contains("settings")) request.result.createObjectStore("settings", { keyPath: "id" });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function databaseRequest(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function pushCursor(profileId, cursor) {
  const db = await pushDatabase();
  try {
    const id = `sync-cursor:${profileId}`;
    const store = db.transaction("settings", cursor === undefined ? "readonly" : "readwrite").objectStore("settings");
    if (cursor === undefined) return (await databaseRequest(store.get(id)))?.value;
    await databaseRequest(store.put({ id, value: cursor }));
  } finally { db.close(); }
}

async function activePushIdentity() {
  const request = indexedDB.open("edgechat-local-profiles");
  request.onupgradeneeded = () => request.transaction.abort();
  const db = await databaseRequest(request);
  try {
    return await new Promise((resolve, reject) => {
      const transaction = db.transaction(["settings", "profiles"], "readonly");
      const request = transaction.objectStore("settings").get("active-profile");
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const profile = request.result?.value;
        if (!profile) { resolve(null); return; }
        databaseRequest(transaction.objectStore("profiles").get(profile)).then(resolve, reject);
      };
    });
  } finally { db.close(); }
}

async function syncCacheKey(authorization, cursor, clientProtocol, minServerProtocol) {
  const key = JSON.stringify([authorization, String(cursor), String(clientProtocol), String(minServerProtocol)]);
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key));
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function prefetchPushSync(target) {
  const profile = await activePushIdentity();
  if (!profile?.access_token) return;
  const checkpoint = await pushCursor(profile.profile_id);
  if (!checkpoint || !Number.isSafeInteger(checkpoint.cursor) || checkpoint.cursor < 0) return;
  const { cursor, clientProtocol, minServerProtocol } = checkpoint;
  const authorization = `Bearer ${profile.access_token}`;
  const response = await fetch(`/api/v1/sync?cursor=${cursor}`, {
    cache: "no-store", signal: AbortSignal.timeout(3500),
    headers: { authorization, "x-edgechat-client-protocol": clientProtocol, "x-edgechat-min-server-protocol": minServerProtocol },
  });
  if (!response.ok || !response.body) return;
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > PREFETCH_MAX_BYTES) { await reader.cancel(); return; }
    chunks.push(value);
  }
  const body = new Blob(chunks);
  const page = JSON.parse(await body.text());
  if (!Array.isArray(page.items) || !page.items.some((item) =>
    item.kind === "room.event" && item.room_id === target.room_id && item.seq === target.seq)) return;
  const headers = new Headers(response.headers);
  headers.delete("content-encoding");
  headers.delete("content-length");
  headers.set("x-edgechat-prefetched-at", String(Date.now()));
  headers.set("x-edgechat-prefetch-key", await syncCacheKey(authorization, cursor, clientProtocol, minServerProtocol));
  const cache = await caches.open(PREFETCH_CACHE);
  await cache.put(PREFETCH_SLOT, new Response(body, { headers }));
}

async function takePrefetchedSync(request, authorization, cursor) {
  try {
    const cache = await caches.open(PREFETCH_CACHE);
    const key = await syncCacheKey(authorization, cursor, request.headers.get("x-edgechat-client-protocol"), request.headers.get("x-edgechat-min-server-protocol"));
    const hit = await cache.match(PREFETCH_SLOT);
    if (hit) {
      const age = Date.now() - Number(hit.headers.get("x-edgechat-prefetched-at"));
      const matches = hit.headers.get("x-edgechat-prefetch-key") === key;
      if (matches || age >= PREFETCH_TTL_MS) await cache.delete(PREFETCH_SLOT);
      if (matches && age >= 0 && age < PREFETCH_TTL_MS) return hit;
    }
  } catch { /* Background prefetch is optional. */ }
  return fetch(request);
}

async function pushConfig(operation, value) {
  const db = await pushDatabase();
  try {
    return await new Promise((resolve, reject) => {
      const transaction = db.transaction([PUSH_STORE, "settings"], operation === "get" ? "readonly" : "readwrite");
      const activeRequest = transaction.objectStore("settings").get("active-profile");
      activeRequest.onerror = () => reject(activeRequest.error);
      activeRequest.onsuccess = () => {
        const profileId = activeRequest.result?.value;
        if (!profileId) { resolve(undefined); return; }
        const request = operation === "get" ? transaction.objectStore(PUSH_STORE).get(profileId) : transaction.objectStore(PUSH_STORE).put({ ...value, id: profileId });
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      };
    });
  } finally { db.close(); }
}

function decodeBase64Url(value) {
  const raw = atob(value.replaceAll("-", "+").replaceAll("_", "/").padEnd(Math.ceil(value.length / 4) * 4, "="));
  return Uint8Array.from(raw, character => character.charCodeAt(0));
}

async function renewPushSubscription(event) {
  const config = await pushConfig("get");
  if (!config?.enabled || !config.renewal_token || !config.vapid_public_key) return;
  const subscription = event.newSubscription || await self.registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: decodeBase64Url(config.vapid_public_key) });
  const serialized = subscription.toJSON();
  const response = await fetch("/api/v1/push/renew", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ renewal_token: config.renewal_token, endpoint: serialized.endpoint, p256dh: serialized.keys?.p256dh, auth: serialized.keys?.auth }),
  });
  if (!response.ok) throw new Error(`Push renewal failed (${response.status})`);
  await pushConfig("put", { ...config, endpoint: subscription.endpoint, updated_at: Date.now() });
}

function commitShare(db, share) {
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(SHARE_STORE, "readwrite");
    const store = transaction.objectStore(SHARE_STORE);
    store.put(share);
    const cursor = store.openCursor();
    cursor.onsuccess = () => {
      const value = cursor.result;
      if (!value) return;
      if (share.created_at - Number(value.value?.created_at ?? 0) > SHARE_TTL_MS) value.delete();
      value.continue();
    };
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
  });
}

async function stageShareTarget(request) {
  const id = crypto.randomUUID();
  const createdAt = Date.now();
  try {
    const form = await request.formData();
    const value = name => typeof form.get(name) === "string" ? form.get(name).trim() : "";
    const title = value("title");
    const text = value("text");
    const url = value("url");
    const files = form.getAll("files").filter(entry => typeof entry !== "string" && (entry.size > 0 || entry.name));
    const combinedText = [title, text, url].filter(Boolean).filter((entry, index, values) => values.indexOf(entry) === index).join("\n");
    let error;
    if (files.length > SHARE_MAX_FILES) error = "too_many_files";
    else if (files.some(file => file.size > SHARE_MAX_FILE_BYTES)) error = "file_too_large";
    else if (files.reduce((total, file) => total + file.size, 0) > SHARE_MAX_TOTAL_FILE_BYTES) error = "files_too_large";
    else if (combinedText.length > SHARE_MAX_TEXT) error = "text_too_long";
    else if (!combinedText && !files.length) error = "empty";
    // WebKit cannot reliably structured-clone a Blob derived from the File
    // returned by ServiceWorker FormData into IndexedDB. Persist owned buffers
    // and reconstruct Blobs in the page. Read sequentially to bound transient
    // memory after the count/size checks. Bytes never leave the device or reach R2.
    const stagedFiles = [];
    if (!error) for (const file of files) stagedFiles.push({
      bytes: await file.arrayBuffer(), name: file.name.slice(0, 255), type: file.type.slice(0, 255),
      size: file.size, last_modified: Number.isFinite(file.lastModified) ? file.lastModified : createdAt,
    });
    const db = await shareDatabase();
    try { await commitShare(db, { version: 2, id, created_at: createdAt, ...(error ? { title: "", text: "", url: "", files: [], error } : { title, text, url, files: stagedFiles }) }); }
    finally { db.close(); }
    return Response.redirect(new URL(`/?share_target=${encodeURIComponent(id)}`, request.url), 303);
  } catch {
    return Response.redirect(new URL("/?share_error=storage", request.url), 303);
  }
}

async function precacheApplicationShell() {
  const cache = await caches.open(CACHE);
  // Keep first-run PGlite/OpenMLS fetches from competing with dozens of
  // simultaneous install requests on constrained links. The install still
  // fails closed if any required offline asset cannot be cached.
  for (const path of ["/", "/icon.svg", "/icon-192.png", "/icon-512.png", "/icon-maskable-512.png", "/apple-touch-icon.png", "/manifest.webmanifest", ...PRECACHE]) {
    await cache.add(path);
  }
}

self.addEventListener("install", event => {
  event.waitUntil((async () => {
    await precacheApplicationShell();
    if (!self.registration.active) await self.skipWaiting();
  })());
});
self.addEventListener("activate", event => { event.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(key => key.startsWith("edgechat-shell-") && key !== CACHE).map(key => caches.delete(key))))); self.clients.claim(); });
self.addEventListener("message", event => {
  if (event.data?.type === "SKIP_WAITING") event.waitUntil(self.skipWaiting());
  const { type, profileId, cursor, clientProtocol, minServerProtocol } = event.data ?? {};
  if (type === "EDGECHAT_SYNC_CHECKPOINT" && /^[a-f0-9-]{36}$/i.test(profileId)
      && Number.isSafeInteger(cursor) && cursor >= 0 && /^\d{1,6}$/.test(clientProtocol) && /^\d{1,6}$/.test(minServerProtocol)) {
    event.waitUntil(pushCursor(profileId, { cursor, clientProtocol, minServerProtocol }).catch(() => undefined));
  }
});
self.addEventListener("fetch", event => {
  const url = new URL(event.request.url);
  const authorization = event.request.headers.get("authorization");
  const cursor = url.searchParams.get("cursor");
  if (event.request.method === "GET" && url.origin === self.location.origin && url.pathname === "/api/v1/sync"
      && authorization?.startsWith("Bearer ") && cursor && /^\d+$/.test(cursor)) {
    event.respondWith(takePrefetchedSync(event.request, authorization, cursor));
    return;
  }
  if (url.origin === self.location.origin && url.pathname === "/share-target" && event.request.method === "POST") {
    event.respondWith(stageShareTarget(event.request));
    return;
  }
  if (event.request.method !== "GET" || url.origin !== self.location.origin || url.pathname.startsWith("/api/")) return;
  const cacheKey = event.request.mode === "navigate" ? new Request("/") : event.request;
  if (url.pathname.startsWith("/assets/")) {
    // A full cached 200 response must never satisfy a byte-range request.
    // Let the browser/network handle ranges; offline callers must fail instead
    // of receiving subtly invalid framing for Wasm or other binary assets.
    if (event.request.headers.has("range")) return;
    event.respondWith(caches.match(cacheKey).then(async hit => {
      if (hit) return hit;
      const response = await fetch(event.request);
      if (response.ok) await (await caches.open(CACHE)).put(cacheKey, response.clone());
      return response;
    }));
    return;
  }
  const network = fetch(event.request);
  event.waitUntil(network.then(async response => {
    if (response.ok) await (await caches.open(CACHE)).put(cacheKey, response.clone());
  }).catch(() => undefined));
  event.respondWith(network.catch(async error => {
    const hit = await caches.match(cacheKey);
    if (hit) return hit;
    if (event.request.mode === "navigate") {
      const shell = await caches.match("/");
      if (shell) return shell;
    }
    throw error;
  }));
});
self.addEventListener("push", event => {
  let target = null;
  try {
    const data = event.data?.json();
    if (data?.type === "message" && typeof data.room_id === "string" && data.room_id.startsWith("!")
        && data.room_id.length <= 255 && Number.isSafeInteger(data.seq) && data.seq > 0) {
      target = { room_id: data.room_id, seq: data.seq };
    }
  } catch { /* Keep generic notifications for payload-free or older pushes. */ }
  const url = target ? `/#message?${new URLSearchParams({ room: target.room_id, seq: String(target.seq) })}` : "/";
  const badge = typeof self.navigator?.setAppBadge === "function" ? self.navigator.setAppBadge().catch(() => undefined) : Promise.resolve();
  const wakeClients = self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(async clients => {
    clients.forEach(client => client.postMessage({ type: "EDGECHAT_SYNC_HINT" }));
    if (target && !clients.some(client => client.visibilityState === "visible")) await prefetchPushSync(target);
  }).catch(() => undefined);
  event.waitUntil(Promise.all([
    self.registration.showNotification("EdgeChat", { body: "有新的加密活动，打开后即可同步", icon: "/icon.svg",
      tag: target ? `edgechat:${target.room_id}:${target.seq}` : "edgechat-sync", data: { url } }),
    badge, wakeClients,
  ]));
});
self.addEventListener("pushsubscriptionchange", event => {
  event.waitUntil(renewPushSubscription(event));
});
async function openNotification(data) {
  const destination = new URL(typeof data?.url === "string" && data.url.startsWith("/#message?") ? data.url : "/", self.location.origin);
  const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  if (!destination.hash && windows[0]) {
    await windows[0].focus();
    return;
  }
  if (destination.hash && windows.length) {
    // Only the tab owning local messaging state acknowledges. Queueing tabs
    // never receive routing state or restart the active tab.
    const channels = [];
    let timer;
    const owner = await new Promise((resolve) => {
      timer = setTimeout(() => resolve(null), 500);
      for (const client of windows) {
        const channel = new MessageChannel();
        channels.push(channel.port1);
        channel.port1.onmessage = (message) => { if (message.data === "received") resolve(client); };
        try { client.postMessage({ type: "EDGECHAT_OPEN_MESSAGE", hash: destination.hash }, [channel.port2]); }
        catch { channel.port2.close(); }
      }
    });
    clearTimeout(timer);
    for (const port of channels) port.close();
    if (owner) {
      await owner.focus();
      return;
    }
    try {
      const navigated = await windows[0].navigate(destination.href);
      if (navigated) { await navigated.focus(); return; }
    } catch { /* Open a fresh window when the existing one cannot navigate. */ }
  }
  await self.clients.openWindow(destination.href);
}

self.addEventListener("notificationclick", event => {
  event.notification.close();
  const clearBadge = typeof self.navigator?.clearAppBadge === "function" ? self.navigator.clearAppBadge().catch(() => undefined) : Promise.resolve();
  event.waitUntil(Promise.all([clearBadge, openNotification(event.notification.data)]));
});
