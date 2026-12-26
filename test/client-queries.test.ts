import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "bun:test";
import type * as ClientQueries from "../src/client-queries.ts";

type Store = typeof ClientQueries;

interface Request {
  name: string;
  /** Answer with a value and, unless the gateway is older, a data version. */
  reply: (value: unknown, version?: number) => Promise<void>;
  fail: () => Promise<void>;
}

const names = ["document", "window", "fetch"] as const;
const originals = names.map((name) => Object.getOwnPropertyDescriptor(globalThis, name));
const now = Date.now;
let copy = 0;
let store: Store;
let requests: Request[];
let events: EventTarget & { readyState: number };
let page: EventTarget & { visibilityState: string };

// Let promise callbacks run without depending on wall-clock time.
const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

beforeEach(async () => {
  requests = [];
  events = Object.assign(new EventTarget(), { readyState: 0 });
  page = Object.assign(new EventTarget(), { visibilityState: "visible" });
  const globals = {
    document: page,
    window: { __fleet: { events } },
    fetch: (route: string) =>
      new Promise<Response>((resolve, reject) => {
        requests.push({
          name: route.split("/").at(-1)!,
          reply: async (value, version) => {
            const headers: Record<string, string> =
              version === undefined ? {} : { "X-Fleet-Data-Version": String(version) };
            const response = Response.json({ value }, { headers });
            // Settle the body up front so replies only need microtasks.
            const text = await response.text();
            response.text = () => Promise.resolve(text);
            resolve(response);
            await flush();
          },
          fail: async () => {
            reject(new Error("offline"));
            await flush();
          },
        });
      }),
  };
  for (const name of names) {
    Object.defineProperty(globalThis, name, {
      value: globals[name],
      configurable: true,
      writable: true,
    });
  }
  // The store is module state, one per page, so each test loads its own copy.
  const source = `../src/client-queries.ts?test=${copy++}`;
  store = (await import(source)) as Store;
  store.wireEvents();
});

afterEach(() => {
  Date.now = now;
  names.forEach((name, index) => {
    const original = originals[index];
    if (original) Object.defineProperty(globalThis, name, original);
    else Reflect.deleteProperty(globalThis, name);
  });
});

const push = (type: string, dataVersion?: number) =>
  events.dispatchEvent(
    new MessageEvent("message", { data: JSON.stringify({ type, dataVersion }) }),
  );
const sent = () => requests.map((request) => request.name);

function watch(name: string, body = "null") {
  const seen: Array<string | undefined> = [];
  const stop = store.subscribe(name, body, (query) =>
    seen.push(query.error?.message ?? query.text),
  );
  return { seen, stop };
}

test("components with the same query and input share one request", async () => {
  const first = watch("notes");
  const second = watch("notes");
  watch("notes", '{"tag":"a"}');
  assert.equal(requests.length, 2);
  await requests[0].reply("a", 1);
  assert.deepEqual(first.seen, ['{"value":"a"}']);
  assert.deepEqual(second.seen, first.seen);
});

test("a page refreshes once for its own change, whichever signal arrives first", async () => {
  watch("notes");
  await requests[0].reply([], 1);
  push("data", 2);
  store.invalidateQueries(undefined, 2);
  await requests[1].reply(["a"], 2);
  store.invalidateQueries(undefined, 2);
  assert.equal(requests.length, 2);

  store.invalidateQueries(undefined, 3);
  push("data", 3);
  await requests[2].reply(["a", "b"], 3);
  push("data", 3);
  assert.equal(requests.length, 3);

  // Someone else's change still refreshes.
  push("data", 4);
  assert.equal(requests.length, 4);
});

test("a request that began before a change is followed by a fresh one", async () => {
  const { seen } = watch("notes");
  store.invalidateQueries(undefined, 1);
  assert.equal(requests.length, 1);
  await requests[0].reply("old", 0);
  assert.equal(requests.length, 2);
  await requests[1].reply("new", 1);
  assert.equal(requests.length, 2);
  assert.equal(seen.at(-1), '{"value":"new"}');
});

test("a burst of changes sends at most one request at a time and ends fresh", async () => {
  watch("notes");
  for (let version = 1; version <= 10; version++) push("data", version);
  assert.equal(requests.length, 1);
  await requests[0].reply("old", 3);
  assert.equal(requests.length, 2);
  await requests[1].reply("new", 10);
  assert.equal(requests.length, 2);
});

test("invalidate still selects which queries refresh before the pushed event", async () => {
  watch("notes");
  watch("tags");
  await requests[0].reply([], 1);
  await requests[1].reply([], 1);
  store.invalidateQueries(false, 2);
  assert.equal(requests.length, 2);
  store.invalidateQueries(["tags"], 2);
  assert.deepEqual(sent(), ["notes", "tags", "tags"]);
  push("data", 2);
  assert.deepEqual(sent(), ["notes", "tags", "tags", "notes"]);
});

test("replies without a version refresh again instead of risking stale data", async () => {
  watch("notes");
  store.invalidateQueries(undefined, undefined);
  assert.equal(requests.length, 1);
  await requests[0].reply("old");
  assert.equal(requests.length, 2);
  await requests[1].reply("new");
  push("data", 1);
  assert.equal(requests.length, 3);
});

test("a stuck request does not block refreshes or overwrite newer data", async () => {
  const { seen } = watch("notes");
  Date.now = () => now() + 6_000;
  push("data", 1);
  assert.equal(requests.length, 2);
  await requests[1].reply("new", 1);
  await requests[0].reply("old", 0);
  assert.deepEqual(seen, ['{"value":"new"}']);
});

test("versions that start over refresh everything", async () => {
  watch("notes");
  push("state", 9);
  await requests[0].reply("old", 9);
  push("data", 2);
  assert.equal(requests.length, 2);
  await requests[1].reply("new", 2);
  assert.equal(requests.length, 2);
  push("data", 3);
  assert.equal(requests.length, 3);
});

test("a change before the first event stream opens is not missed", async () => {
  watch("notes");
  await requests[0].reply("old", 4);
  push("state", 4);
  assert.equal(requests.length, 1);
  push("state", 5);
  assert.equal(requests.length, 2);
});

test("waking refreshes at once and reconnecting repeats it only for missed changes", async () => {
  watch("notes");
  events.dispatchEvent(new Event("open"));
  push("state", 1);
  await requests[0].reply("a", 1);
  events.dispatchEvent(new Event("error"));
  page.dispatchEvent(new Event("visibilitychange"));
  assert.equal(requests.length, 2);
  await requests[1].reply("b", 2);
  events.dispatchEvent(new Event("open"));
  push("state", 2);
  assert.equal(requests.length, 2);

  // Nothing was fetched during this loss, so the version alone is not trusted.
  events.dispatchEvent(new Event("error"));
  events.dispatchEvent(new Event("open"));
  assert.equal(requests.length, 3);
});

test("a failed refresh reports its error and the next change retries", async () => {
  const { seen } = watch("notes");
  await requests[0].reply("a", 1);
  push("data", 2);
  await requests[1].fail();
  assert.equal(seen.at(-1), "offline");
  assert.equal(requests.length, 2);
  push("data", 3);
  await requests[2].reply("b", 3);
  assert.equal(seen.at(-1), '{"value":"b"}');
});
