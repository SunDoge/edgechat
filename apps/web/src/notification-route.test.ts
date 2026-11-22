import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { MessageChannel } from "node:worker_threads";
import { expect, it, vi } from "vitest";
import { parseNotificationTarget } from "./notification-route";

it("routes an encrypted push's decoded target without putting message text in the notification", async () => {
  const listeners = new Map<string, (event: object) => void>();
  const focus = vi.fn();
  const openWindow = vi.fn();
  const notify = vi.fn();
  const owner = {
    focus,
    postMessage: vi.fn((message: { hash?: string }, ports?: MessagePort[]) => {
      if (message.hash) {
        expect(parseNotificationTarget(message.hash)).toEqual({ roomId: "!example-room1234:chat.example", seq: 42 });
        ports?.[0]?.postMessage("received");
        ports?.[0]?.close();
      }
    }),
  };
  const matchAll = vi.fn().mockResolvedValue([owner]);
  const source = readFileSync(new URL("../public/sw.js", import.meta.url), "utf8");
  runInNewContext(source, {
    self: {
      addEventListener: (name: string, fn: (event: object) => void) => listeners.set(name, fn),
      location: { origin: "https://chat.example" },
      clients: { matchAll, openWindow },
      registration: { showNotification: notify },
    },
    URL, URLSearchParams, MessageChannel, setTimeout, clearTimeout,
  });
  const wait = (type: string, event: object) => new Promise<void>((resolve, reject) => {
    listeners.get(type)!({ ...event, waitUntil: (task: Promise<void>) => task.then(resolve, reject) });
  });
  await wait("push", { data: { json: () => ({ type: "message", room_id: "!example-room1234:chat.example", seq: 42, plaintext: "secret" }) } });
  const options = notify.mock.calls[0]![1];
  expect(JSON.stringify(options)).not.toContain("secret");
  await wait("notificationclick", { notification: { data: options.data, close: vi.fn() } });
  expect(focus).toHaveBeenCalledOnce();
  expect(openWindow).not.toHaveBeenCalled();
  matchAll.mockResolvedValueOnce([]);
  await wait("notificationclick", { notification: { data: options.data, close: vi.fn() } });
  expect(openWindow).toHaveBeenCalledWith(`https://chat.example${options.data.url}`);
});

it("rejects invalid room IDs and sequence numbers", () => {
  expect(parseNotificationTarget("#message?room=https%3A%2F%2Fother.example&seq=42")).toBeNull();
  expect(parseNotificationTarget("#message?room=%21example-room1234%3Achat.example&seq=9007199254740992")).toBeNull();
  expect(parseNotificationTarget("#message?room=%21example-room1234%3Achat.example&seq=0")).toBeNull();
});

it("prefetches a ciphertext sync page and serves it once to the matching session and cursor", async () => {
  const roomId = "!example-room1234:chat.example";
  const page = { items: [{ room_id: roomId, seq: 42, kind: "room.event", payload: { ciphertext: "sealed" } }], next_cursor: 9, has_more: false };
  const network = vi.fn().mockImplementation(async () => Response.json(page));
  const store = new Map<string, Response>();
  const handlers = new Map<string, (event: object) => void>();
  const worker = runInNewContext(readFileSync(new URL("../public/sw.js", import.meta.url), "utf8") + `
    activePushIdentity = async () => ({ profile_id: "profile", access_token: "test-session" });
    pushCursor = async () => ({ cursor: 8, clientProtocol: 2, minServerProtocol: 2 });
    ({ prefetchPushSync, takePrefetchedSync });
  `, {
    self: { location: { origin: "https://chat.example" }, addEventListener: (name: string, listener: (event: object) => void) => handlers.set(name, listener) },
    fetch: network, URL, crypto, TextEncoder, Headers, Response, Blob, AbortSignal,
    caches: { open: async () => ({
      put: async (key: string, response: Response) => { store.set(key, response.clone()); },
      match: async (key: string) => store.get(key)?.clone(),
      delete: async (key: string) => store.delete(key),
    }) },
  });
  await worker.prefetchPushSync({ room_id: roomId, seq: 42 });
  expect(network).toHaveBeenCalledOnce();
  expect(network.mock.calls[0]?.[0]).toBe("/api/v1/sync?cursor=8");
  const request = new Request("https://chat.example/api/v1/sync?cursor=8", {
    headers: { "x-edgechat-client-protocol": "2", "x-edgechat-min-server-protocol": "2" },
  });
  await worker.takePrefetchedSync(request, "Bearer other-session", "8");
  await worker.takePrefetchedSync(request, "Bearer test-session", "7");
  expect(network).toHaveBeenCalledTimes(3);
  expect(await (await worker.takePrefetchedSync(request, "Bearer test-session", "8")).json()).toEqual(page);
  expect(network).toHaveBeenCalledTimes(3);
  await worker.takePrefetchedSync(request, "Bearer test-session", "8");
  expect(network).toHaveBeenCalledTimes(4);
});
