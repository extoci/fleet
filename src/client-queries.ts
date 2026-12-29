import { mutationKey } from "./mutation-key.ts";

const VERSION_HEADER = "X-Fleet-Data-Version";

export interface Reply<T> {
  token?: string;
  value: T;
  text: string;
  /** Data version this reply is known to include, or undefined from an older gateway. */
  version: number | undefined;
}

export async function send<T>(
  kind: "queries" | "mutations",
  name: string,
  body: string,
  {
    keepalive,
    signal,
    idempotencyKey,
  }: { keepalive?: boolean; signal?: AbortSignal; idempotencyKey?: string } = {},
): Promise<Reply<T>> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (idempotencyKey !== undefined) headers["Idempotency-Key"] = mutationKey(kind, idempotencyKey);
  const route = idempotencyKey === undefined ? kind : "keyed-mutations";
  const response = await fetch(`/__fleet/api/${route}/${encodeURIComponent(name)}`, {
    method: "POST",
    headers,
    body,
    keepalive,
    signal,
  });
  if (response.status === 401) {
    location.reload();
    throw new Error("Connect this browser through Fleet Gate.");
  }
  const text = await response.text();
  let result: { value?: T; error?: string };
  try {
    result = JSON.parse(text) as { value?: T; error?: string };
  } catch {
    if (!response.ok) {
      const detail = text.trim().replace(/\s+/g, " ").slice(0, 200);
      throw new Error(detail || `The app request failed with status ${response.status}.`);
    }
    throw new Error("The app returned an invalid response.");
  }
  if (!response.ok) throw new Error(result.error || "The app request failed.");
  const header = response.headers.get(VERSION_HEADER);
  const version = header && /^\d+$/.test(header) ? Number(header) : undefined;
  return {
    value: result.value as T,
    text,
    version,
    token: response.headers.get("X-Fleet-Query") ?? undefined,
  };
}

// A request this old may be stuck on a dead connection, so stop waiting for it.
const STALLED_MS = 5_000;

interface Flight {
  /** `known` when the request started. The server had already committed it. */
  known: number;
  generation: number;
  losses: number;
  startedAt: number;
  /** Refetch if the reply has no version to compare with the event stream. */
  verify?: "initial" | "reconnect";
  abort: AbortController;
}

/** One name and input, shared by every component that shows it. */
interface Layer {
  update: (value: unknown) => unknown;
  confirmedAfter?: number;
}

export interface Query {
  token?: string;
  readVersion?: number;
  layers?: Layer[];
  base?: string;
  name: string;
  body: string;
  listeners: Set<(query: Query) => void>;
  flight: Flight | null;
  /** Another refresh was asked for while `flight` was running. */
  again: boolean;
  /** Newest pushed data version this query must include. */
  need: number;
  /** Data version of `text`, when the server reported one. */
  have: number | undefined;
  losses: number;
  requested: number;
  /** Requests abandoned as stuck since the last reply. */
  retries: number;
  settled: number;
  text: string | undefined;
  error: Error | null;
}

// Results kept after their last component unmounts, oldest first.
const MAX_IDLE = 50;
const MAX_IDLE_CHARS = 4_000_000;

const queries = new Map<string, Query>();
/** Newest data version this page has seen committed. */
let known = 0;
/** Changes when versions start over, such as when an app moves computers. */
let generation = 0;
/** Counts lost event streams, during which changes are not pushed. */
let losses = 0;

// Connections open when a stream went silent are probably dead too. A request
// can hang on one and keep its slot in the browser's connection limit.
const SUSPECT_MS = 30_000;
const MAX_RETRIES = 2;
let replacedAt = -Infinity;

/** Whether the running request looks stuck. A slow query still gets to finish. */
function stuck(query: Query): boolean {
  return Boolean(
    query.flight &&
    !pending(query) &&
    (Date.now() - replacedAt < SUSPECT_MS ||
      (query.listeners.size > 0 && (query.again || query.need > query.flight.known))) &&
    query.retries < MAX_RETRIES,
  );
}

function start(query: Query): void {
  if (stuck(query)) {
    query.retries++;
    query.flight!.abort.abort();
  }
  const request = ++query.requested;
  const flight: Flight = {
    known,
    generation,
    losses,
    startedAt: Date.now(),
    abort: new AbortController(),
  };
  query.flight = flight;
  query.again = false;
  const settle = (reply: Reply<unknown> | null, error: Error | null) => {
    // A replacement is already running.
    if (flight.abort.signal.aborted) return;
    query.retries = 0;
    const version = reply?.version;
    const covered = flight.generation === generation ? Math.max(flight.known, version ?? 0) : -1;
    if (request > query.settled) {
      query.settled = request;
      query.losses = flight.losses;
      query.token = reply?.token;
      query.readVersion = version;
      query.have = version === undefined || covered < 0 ? undefined : covered;
      if (reply) query.base = reply.text;
      if (query.layers)
        query.layers = query.layers.filter(
          (layer) => layer.confirmedAfter === undefined || request <= layer.confirmedAfter,
        );
      project(query);
      query.error = error;
      for (const listener of [...query.listeners]) listener(query);
    }
    if (query.flight !== flight) return;
    query.flight = null;
    if (!query.listeners.size) {
      trimIdle();
      return;
    }
    // A failed initial load has no result to verify. Keep its error visible.
    const verify = flight.verify === "reconnect" || (flight.verify === "initial" && reply !== null);
    if (query.again || covered < query.need || (version === undefined ? verify : covered < known)) {
      start(query);
    }
  };
  send("queries", query.name, query.body, { signal: flight.abort.signal }).then(
    (reply) => settle(reply, null),
    (error: unknown) => settle(null, error instanceof Error ? error : new Error(String(error))),
  );
}

// Keep the authoritative result separate so a push or failure can rebase
// every remaining edit in submission order, even when replies arrive reversed.
function project(query: Query) {
  query.text = query.base;
  if (!query.base || !query.layers?.length) return;
  try {
    let value = JSON.parse(query.base).value;
    for (const layer of query.layers) value = layer.update(value);
    if (value !== undefined) query.text = JSON.stringify({ value });
  } catch {
    // An incompatible result must never prevent a write or break refreshes.
    query.text = query.base;
  }
}

export function preview<Data>(edit?: {
  query: string;
  input?: unknown;
  update: (current: Data) => Data;
}) {
  if (!edit) return;
  const query = queries.get(`${edit.query}:${JSON.stringify(edit.input ?? null)}`);
  if (!query?.listeners.size || !query.base) return;
  const layer: Layer = { update: (value) => edit.update(value as Data) };
  (query.layers ??= []).push(layer);
  const notify = () => {
    project(query);
    for (const listener of [...query.listeners]) listener(query);
  };
  notify();
  return (success: boolean) => {
    if (!query.layers?.includes(layer)) return;
    if (success) layer.confirmedAfter = query.requested;
    else {
      query.layers = query.layers.filter((item) => item !== layer);
      notify();
    }
    // A lost response can also mean the write committed. Only a read started
    // after settlement is guaranteed to include the outcome.
    refresh(query);
  };
}

/** Whether the result includes every change this page knows about. */
function isCurrent(query: Query): boolean {
  return (
    !query.error && query.text !== undefined && query.have !== undefined && query.have >= known
  );
}

/** Forget unmounted results that are out of date or over the limits. */
function trimIdle(keep = isCurrent): void {
  let count = 0;
  let chars = 0;
  for (const [key, query] of [...queries].reverse()) {
    if (query.listeners.size || (query.flight && keep === isCurrent)) continue;
    count++;
    // The key includes the query name and serialized input.
    chars += key.length + (query.text?.length ?? 0);
    if (!keep(query) || count > MAX_IDLE || chars > MAX_IDLE_CHARS) queries.delete(key);
  }
}

function forgetIdle(): void {
  trimIdle(() => false);
}

/** The last result, if it can be shown while a fresh one loads. */
export function peek(name: string, body: string): string | undefined {
  const query = queries.get(`${name}:${body}`);
  // Without an open stream there is no way to know whether the data changed.
  return query && wiredSource?.readyState === 1 && isCurrent(query) ? query.text : undefined;
}

function pending(query: Query): Flight | null {
  const { flight } = query;
  return flight && Date.now() - flight.startedAt < STALLED_MS ? flight : null;
}

/** Fetch now, or once more after the running request, which may predate the change. */
function refresh(query: Query): void {
  if (pending(query)) query.again = true;
  else start(query);
}

/** Refresh only if neither the result nor the running request includes `version`. */
function catchUp(query: Query, version: number): void {
  const flight = query.flight;
  if (flight ? flight.known >= version : (query.have ?? -1) >= version) return;
  query.need = Math.max(query.need, version);
  if (!pending(query)) start(query);
}

let lastPushed = 0;

function onPush(type: string | undefined, version: number | undefined, unaffected?: unknown): void {
  if (version === undefined) {
    if (type !== "data") return;
    forgetIdle();
    for (const query of queries.values()) refresh(query);
    return;
  }
  const skip =
    type === "data" &&
    version === lastPushed + 1 &&
    Array.isArray(unaffected) &&
    unaffected.length <= 64
      ? new Set(unaffected)
      : undefined;
  const restarted = version < lastPushed;
  lastPushed = version;
  if (restarted) {
    generation++;
    known = version;
    forgetIdle();
    for (const query of queries.values()) {
      query.need = 0;
      query.have = undefined;
      refresh(query);
    }
    return;
  }
  known = Math.max(known, version);
  if (skip) {
    for (const query of queries.values()) {
      if (
        query.token &&
        skip.has(query.token) &&
        !query.flight &&
        !query.error &&
        query.losses === losses &&
        query.have === version - 1
      )
        query.have = version;
    }
  }
  trimIdle();
  for (const query of queries.values()) {
    // The first event on a stream reports its version even when nothing changed.
    // A running request compares itself with `known` when it settles.
    if (type === "data" || (!query.flight && query.have !== undefined)) catchUp(query, version);
  }
}

function onStreamOpen(): void {
  if (sourceWasOpen) forgetIdle();
  for (const query of queries.values()) {
    if (!query.listeners.size) continue;
    const flight = sourceWasOpen ? pending(query) : query.flight;
    // A write can land between the first query and the stream opening, too.
    // Only replies with a version can be checked against the initial state.
    if (!sourceWasOpen && !flight && query.error) continue;
    if (flight?.losses === losses) flight.verify = sourceWasOpen ? "reconnect" : "initial";
    else if (flight || query.have === undefined || query.losses !== losses) refresh(query);
  }
}

interface FleetPageState {
  revision?: string | null;
  events?: EventSource;
  connect?: () => EventSource;
}

function fleetEvents(): EventSource {
  const target = window as Window & { __fleet?: FleetPageState };
  if (target.__fleet?.connect) return target.__fleet.connect();
  if (!target.__fleet?.events) {
    target.__fleet = {
      ...target.__fleet,
      events: new EventSource("/__fleet/events"),
    };
  }
  return target.__fleet.events!;
}

let wiredSource: EventSource | null = null;
let sourceWasOpen = false;
let sourceLost = false;
let visibilityWired = false;
let lastHeard = 0;
let pinged = false;
/** Streams replaced since one last opened. */
let replacements = 0;

// The gateway sends something every 1.5 seconds.
const SILENT_MS = 6_000;

/**
 * Replace a stream that died without an error, as happens when a phone sleeps or
 * changes networks, or one the browser gave up on after an error response.
 */
export function checkStream(silentMs = SILENT_MS): void {
  const source = wiredSource;
  if (!source || document.visibilityState !== "visible") return;
  for (const query of queries.values()) if (stuck(query)) start(query);
  // Older gateways send no pings, so their silence means nothing.
  if (!pinged && !replacements && source.readyState !== 2) return;
  // A replacement can hang on another dead connection, so give it less time at
  // first, then longer in case the network is just slow.
  const limit = replacements ? (SILENT_MS / 2) * 2 ** Math.min(replacements - 1, 3) : silentMs;
  if (Date.now() - lastHeard < limit) return;
  replacements++;
  replacedAt = Date.now();
  const { onmessage } = source;
  source.close();
  (window as Window & { __fleet?: FleetPageState }).__fleet!.events = undefined;
  if (!sourceLost) losses++;
  wireEvents();
  wiredSource!.onmessage ??= onmessage;
  sourceWasOpen = true;
  sourceLost = true;
}

export function wireEvents(): void {
  const source = fleetEvents();
  if (!visibilityWired) {
    visibilityWired = true;
    setInterval(checkStream, SILENT_MS / 3);
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") {
        replacements = 0;
        checkStream(SILENT_MS / 2);
        forgetIdle();
        // Requests from before the page was suspended may never finish.
        for (const query of queries.values()) start(query);
      }
    });
  }
  if (wiredSource === source) return;
  wiredSource = source;
  sourceWasOpen = source.readyState === 1;
  lastHeard = Date.now();
  source.addEventListener("ping", () => {
    pinged = true;
    lastHeard = Date.now();
  });
  source.addEventListener("error", () => {
    if (!sourceLost) losses++;
    sourceLost = true;
  });
  source.addEventListener("open", () => {
    if (sourceWasOpen && !sourceLost) losses++;
    onStreamOpen();
    sourceWasOpen = true;
    sourceLost = false;
    replacements = 0;
    lastHeard = Date.now();
  });
  source.addEventListener("message", (event) => {
    lastHeard = Date.now();
    try {
      const state = JSON.parse(event.data) as {
        type?: string;
        dataVersion?: number;
        unaffected?: unknown;
      };
      onPush(state.type, state.dataVersion, state.unaffected);
    } catch {
      // Keepalive comments and malformed intermediary frames carry no data.
    }
  });
}

export function subscribe(
  name: string,
  body: string,
  listener: (query: Query) => void,
): () => void {
  const key = `${name}:${body}`;
  let query = queries.get(key);
  if (!query) {
    query = {
      name,
      body,
      listeners: new Set(),
      flight: null,
      again: false,
      need: 0,
      have: undefined,
      losses,
      requested: 0,
      retries: 0,
      settled: 0,
      text: undefined,
      error: null,
    };
    queries.set(key, query);
  }
  const current = query;
  current.listeners.add(listener);
  // Components that mount together share one request.
  if (pending(current)?.known !== known) refresh(current);
  return () => {
    current.listeners.delete(listener);
    if (current.listeners.size || queries.get(key) !== current) return;
    if (current.layers?.length) {
      queries.delete(key);
      return;
    }
    // Move it to the end so the least recently shown result is dropped first.
    queries.delete(key);
    queries.set(key, current);
    trimIdle();
  };
}

/** Refresh on a timer, unless a request is already running. */
export function poll(name: string, body: string): void {
  const query = queries.get(`${name}:${body}`);
  if (query && document.visibilityState === "visible" && !pending(query)) start(query);
}

/** Refresh after this page's own change. */
export function invalidateQueries(
  names: string[] | false | undefined,
  version: number | undefined,
): void {
  if (version === undefined) forgetIdle();
  else {
    known = Math.max(known, version);
    trimIdle();
  }
  if (names === false) return;
  for (const query of queries.values()) {
    if (names && !names.includes(query.name)) continue;
    // The pushed event for this change may have refreshed the query already.
    if (version === undefined || (names && !query.flight && (query.readVersion ?? -1) < version))
      refresh(query);
    else catchUp(query, version);
  }
}
