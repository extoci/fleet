import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "bun:test";
import type * as ClientQueries from "../src/client-queries.ts";

type Store = typeof ClientQueries;

interface Request {
  name: string;
  signal?: AbortSignal;
  /** Answer with a value and, unless the gateway is older, a data version. */
  reply: (value: unknown, version?: number, token?: string) => Promise<void>;
  fail: () => Promise<void>;
}

class FakeStream extends EventTarget {
  readyState = 0;
  onmessage: unknown = null;
  close() {
    this.readyState = 2;
  }
}

const names = ["document", "window", "fetch", "setInterval"] as const;
const originals = names.map((name) => Object.getOwnPropertyDescriptor(globalThis, name));
const now = Date.now;
let copy = 0;
let store: Store;
let requests: Request[];
let events: FakeStream;
let streams: FakeStream[];
let page: EventTarget & { visibilityState: string };

// Let promise callbacks run without depending on wall-clock time.
const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

beforeEach(async () => {
  requests = [];
  streams = [];
  page = Object.assign(new EventTarget(), { visibilityState: "visible" });
  const globals = {
    document: page,
    window: {
      __fleet: {
        connect(this: { events?: FakeStream }) {
          if (!this.events) {
            events = this.events = new FakeStream();
            streams.push(events);
          }
          return this.events;
        },
      },
    },
    setInterval: () => 0,
    fetch: (route: string, options?: RequestInit) =>
      new Promise<Response>((resolve, reject) => {
        requests.push({
          name: route.split("/").at(-1)!,
          signal: options?.signal ?? undefined,
          reply: async (value, version, token) => {
            const headers: Record<string, string> =
              version === undefined ? {} : { "X-Fleet-Data-Version": String(version) };
            if (token) headers["X-Fleet-Query"] = token;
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

test("a silent event stream is replaced and missed changes are fetched", async () => {
  let time = now();
  Date.now = () => time;
  watch("notes");
  await requests[0].reply("a", 1);
  events.dispatchEvent(new Event("open"));
  push("state", 1);
  time += 60_000;
  store.checkStream();
  assert.equal(streams.length, 1, "a gateway that never pings is not replaced");

  events.dispatchEvent(new Event("ping"));
  time += 5_000;
  store.checkStream();
  assert.equal(streams.length, 1);
  page.visibilityState = "hidden";
  time += 5_000;
  store.checkStream();
  assert.equal(streams.length, 1, "a hidden page does not reconnect");
  page.visibilityState = "visible";
  store.checkStream();
  assert.equal(streams.length, 2);
  assert.equal(streams[0].readyState, 2);
  events.dispatchEvent(new Event("open"));
  assert.equal(requests.length, 2);
  await requests[1].reply("b", 2);
  push("state", 2);
  assert.equal(requests.length, 2);
  push("data", 3);
  assert.equal(requests.length, 3);
});

test("a refresh stuck on a dead connection is retried after the stream is replaced", async () => {
  let time = now();
  Date.now = () => time;
  const { seen } = watch("notes");
  await requests[0].reply("a", 1);
  events.dispatchEvent(new Event("open"));
  events.dispatchEvent(new Event("ping"));
  time += 6_000;
  store.checkStream();
  events.dispatchEvent(new Event("open"));
  assert.equal(requests.length, 2);
  time += 5_000;
  events.dispatchEvent(new Event("ping"));
  store.checkStream();
  assert.equal(requests.length, 3);
  assert.equal(requests[1].signal?.aborted, true);
  await requests[1].fail();
  await requests[2].reply("b", 2);
  assert.deepEqual(seen, ['{"value":"a"}', '{"value":"b"}']);

  // A slow query on a healthy connection is left alone.
  time += 60_000;
  events.dispatchEvent(new Event("ping"));
  push("data", 3);
  time += 5_500;
  events.dispatchEvent(new Event("ping"));
  store.checkStream();
  assert.equal(requests.length, 4);
  assert.equal(requests[3].signal?.aborted, false);
});

test("waking replaces a silent stream at once and refreshes only once", async () => {
  let time = now();
  Date.now = () => time;
  watch("notes");
  await requests[0].reply("a", 1);
  events.dispatchEvent(new Event("open"));
  events.dispatchEvent(new Event("ping"));
  time += 4_000;
  page.dispatchEvent(new Event("visibilitychange"));
  assert.equal(streams.length, 2);
  assert.equal(requests.length, 2);
  await requests[1].reply("b", 2);
  events.dispatchEvent(new Event("open"));
  push("state", 2);
  assert.equal(requests.length, 2);
});

test("a stream the browser gave up on is replaced", () => {
  let time = now();
  Date.now = () => time;
  events.readyState = 2;
  time += 6_000;
  store.checkStream();
  assert.equal(streams.length, 2);

  // Replacements that do not open are given longer each time.
  time += 3_000;
  store.checkStream();
  assert.equal(streams.length, 3);
  time += 3_000;
  store.checkStream();
  assert.equal(streams.length, 3);
  time += 3_000;
  store.checkStream();
  assert.equal(streams.length, 4);
});

test("a view that comes back shows its last result while a fresh one loads", async () => {
  events.readyState = 1;
  const first = watch("notes");
  await requests[0].reply("a", 1);
  first.stop();
  assert.equal(store.peek("notes", "null"), '{"value":"a"}');
  assert.equal(store.peek("notes", '"other"'), undefined);
  watch("notes");
  assert.equal(requests.length, 2);
});

test("an unmounted result is forgotten once it may be out of date", async () => {
  events.readyState = 1;
  const visit = async (version?: number) => {
    const { stop } = watch("notes");
    await requests.at(-1)!.reply("a", version);
    stop();
  };
  const kept = () => store.peek("notes", "null") !== undefined;

  await visit(1);
  store.invalidateQueries(false, 2);
  assert.equal(kept(), false);

  await visit(2);
  push("data", 3);
  assert.equal(kept(), false);

  await visit(3);
  page.dispatchEvent(new Event("visibilitychange"));
  assert.equal(kept(), false);

  await visit(3);
  push("data", 1);
  assert.equal(kept(), false);

  await visit(1);
  assert.equal(kept(), true);
  events.readyState = 0;
  assert.equal(kept(), false);
  events.readyState = 1;

  await visit();
  assert.equal(kept(), false, "a result without a version cannot be checked");
});

test("a result that is already out of date when it arrives is not kept", async () => {
  events.readyState = 1;
  const { stop } = watch("notes");
  stop();
  push("data", 5);
  await requests[0].reply("old", 4);
  assert.equal(store.peek("notes", "null"), undefined);
});

test("only the most recent unmounted results are kept", async () => {
  events.readyState = 1;
  for (let i = 0; i <= 50; i++) {
    const { stop } = watch("note", String(i));
    await requests[i].reply(i, 1);
    stop();
  }
  assert.equal(store.peek("note", "0"), undefined);
  assert.equal(store.peek("note", "1"), '{"value":1}');
  const big = "x".repeat(4_000_001);
  const { stop } = watch("big");
  await requests.at(-1)!.reply(big, 1);
  stop();
  assert.equal(store.peek("big", "null"), undefined);
});

test("a queued change gets a bounded retry even while the stream keeps pinging", async () => {
  let time = now();
  Date.now = () => time;
  const { seen } = watch("notes");
  push("data", 4);
  store.invalidateQueries(["notes"], 4);
  watch("tags");
  store.invalidateQueries(["tags"], undefined);
  watch("slow");
  const tick = () => {
    time += 2_000;
    events.dispatchEvent(new Event("ping"));
    store.checkStream();
  };
  tick();
  tick();
  assert.equal(requests.length, 3);
  tick();
  assert.deepEqual(sent(), ["notes", "tags", "slow", "notes", "tags"]);
  assert.equal(requests[2].signal?.aborted, false);
  for (let i = 0; i < 30; i++) tick();
  assert.equal(requests.length, 5);
  await requests[3].reply("new", 4);
  await requests[0].reply("old", 3);
  assert.deepEqual(seen, ['{"value":"new"}']);
});

test("the first stream state verifies older gateway replies on either side of the event", async () => {
  watch("early");
  watch("late");
  watch("current");
  await requests[0].reply("old");
  events.dispatchEvent(new Event("open"));
  push("state", 3);
  await requests[1].reply("old");
  await requests[2].reply("new", 3);
  assert.deepEqual(sent(), ["early", "late", "current", "early", "late"]);
  await requests[3].reply("new");
  await requests[4].reply("new");
  assert.equal(requests.length, 5);
});

test("idle queries share one character budget for inputs and replies", async () => {
  events.readyState = 1;
  const inputs = Array.from({ length: 5 }, (_, i) => JSON.stringify(i + "x".repeat(800_000)));
  for (const body of inputs) {
    const { stop } = watch("search", body);
    await requests.at(-1)!.reply(1, 1);
    stop();
  }
  assert.equal(store.peek("search", inputs[0]), undefined);
  assert.equal(store.peek("search", inputs[1]), '{"value":1}');
});

test("only consecutive local pushes can spare reads and explicit refresh still wins", async () => {
  for (let i = 0; i < 20; i++) watch("row" + i);
  push("state", 1);
  const tokens = Array.from({ length: 20 }, (_, i) => "token" + i);
  await Promise.all(requests.map((req, i) => req.reply(i, 1, tokens[i])));
  const commit = (dataVersion: number) =>
    events.dispatchEvent(
      new MessageEvent("message", {
        data: JSON.stringify({ type: "data", dataVersion, unaffected: tokens.slice(1) }),
      }),
    );
  commit(2);
  assert.deepEqual(sent().slice(20), ["row0"]);
  store.invalidateQueries(["row1"], 2);
  assert.deepEqual(sent().slice(20), ["row0", "row1"]);
  await requests[20].reply(99, 2, tokens[0]);
  await requests[21].reply(1, 2, tokens[1]);
  commit(4);
  assert.equal(requests.length, 42);
  await Promise.all(requests.slice(22).map((req, i) => req.reply(i, 4, tokens[i])));
  push("data", 5);
  assert.equal(requests.length, 62);
});

test("optimistic edits rebase on pushes and settle in reverse order", async () => {
  const { seen } = watch("notes");
  await requests[0].reply([1, 2], 1);
  const remove = (id: number) =>
    store.preview({ query: "notes", update: (rows: number[]) => rows.filter((n) => n !== id) })!;
  const first = remove(1),
    second = remove(2);
  assert.equal(seen.at(-1), '{"value":[]}');
  push("data", 2);
  await requests[1].reply([1, 2, 3], 2);
  assert.equal(seen.at(-1), '{"value":[3]}');
  second(true);
  first(false);
  assert.equal(seen.at(-1), '{"value":[1,3]}');
  await requests[2].reply([1, 3, 4], 3);
  assert.equal(seen.at(-1), '{"value":[1,3,4]}');
});
