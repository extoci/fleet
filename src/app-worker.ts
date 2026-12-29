import { createHash } from "node:crypto";
import { keyConflict, mutationKey } from "./mutation-key.ts";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { parentPort, workerData } from "node:worker_threads";
import { loadApp, type OperationKind, operationKinds, operationNames } from "./app-definition.ts";
import {
  type EmittedEvent,
  type EventMeta,
  encodeEventPayload,
  MAX_EVENTS_PER_CALL,
  validateEventTopic,
} from "./events.ts";
import { listQuery, readPage, type PageOptions } from "./kv-range.ts";

interface WorkerInit {
  encodedReplies?: boolean;
  module: string;
  database: string;
  appName?: string;
  env?: Record<string, string | undefined>;
}

interface WorkerMessage {
  id: string;
  kind: OperationKind | "keyedMutation";
  idempotencyKey?: string;
  name: string;
  input: unknown;
  user: { id: string };
  runId?: string;
  event?: EventMeta;
}

const init = workerData as WorkerInit;
const writeDb = new DatabaseSync(init.database);
writeDb.exec(
  // synchronous=NORMAL is safe under WAL — commits stay crash-consistent and
  // only lose to an OS/power failure, skipping an fsync per commit.
  "PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
);
// WAL lets this connection read committed data while a write handler awaits.
const readDb = new DatabaseSync(init.database, { readOnly: true });
readDb.exec("PRAGMA busy_timeout=5000");

const app = await loadApp(init.module);

// Preparing a statement per db call costs more than the query itself.
const statements = new WeakMap<DatabaseSync, Map<string, StatementSync>>();
function statement(db: DatabaseSync, sql: string): StatementSync {
  let cache = statements.get(db);
  if (!cache) statements.set(db, (cache = new Map()));
  let prepared = cache.get(sql);
  if (!prepared) cache.set(sql, (prepared = db.prepare(sql)));
  return prepared;
}

const key = (value: unknown): string => {
  if (typeof value !== "string" || value.length > 512) {
    throw new Error("Data keys must be strings of at most 512 characters.");
  }
  return value;
};

// Only keyed writes create this table. It lives in the same transaction as kv.
function receipt(message: WorkerMessage) {
  const token = mutationKey("mutations", message.idempotencyKey);
  const scope = JSON.stringify([message.user.id, token]);
  const fingerprint = createHash("sha256")
    .update(JSON.stringify([message.name, message.input]))
    .digest("hex");
  writeDb.exec(`CREATE TABLE IF NOT EXISTS fleet_receipts (
    scope TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, result TEXT NOT NULL
  )`);
  const prior = statement(
    writeDb,
    "SELECT fingerprint, result FROM fleet_receipts WHERE scope=?",
  ).get(scope) as { fingerprint: string; result: string } | undefined;
  if (prior && prior.fingerprint !== fingerprint) throw new Error(keyConflict);
  return { scope, fingerprint, prior };
}

function saveReceipt(entry: ReturnType<typeof receipt>, result: string) {
  if (Buffer.byteLength(result) > 65536) throw new Error("Keyed mutation result exceeds 64 KiB.");
  statement(writeDb, "INSERT INTO fleet_receipts(scope, fingerprint, result) VALUES (?, ?, ?)").run(
    entry.scope,
    entry.fingerprint,
    result,
  );
  writeDb.exec(
    "DELETE FROM fleet_receipts WHERE rowid IN (SELECT rowid FROM fleet_receipts ORDER BY rowid DESC LIMIT -1 OFFSET 256)",
  );
}

function reply(id: string, encoded: string) {
  // A reinstall can replace this file while the previous daemon is still running.
  parentPort?.postMessage(
    init.encodedReplies ? { id, encoded } : { id, value: JSON.parse(encoded) },
  );
}

async function run(message: WorkerMessage): Promise<void> {
  let transaction = false;
  try {
    const { id, name, input, user, runId, event } = message;
    const kind = message.kind === "keyedMutation" ? "mutations" : message.kind;
    if (!operationKinds.includes(kind)) {
      throw new Error("Unknown operation kind.");
    }
    const writable = kind !== "queries";
    const db = writable ? writeDb : readDb;
    const emitted: EmittedEvent[] = [];
    const permit = () => {
      if (!writable) {
        throw new Error("Queries cannot change data. Use a mutation.");
      }
    };
    const ctx = {
      user,
      env: Object.freeze(init.env || {}),
      runId,
      event: event ? Object.freeze({ ...event }) : undefined,
      eventId: event?.id,
      emit: (topic: string, payload: unknown = null) => {
        if (!writable) {
          throw new Error("Queries cannot emit events. Use a mutation.");
        }
        if (emitted.length >= MAX_EVENTS_PER_CALL) {
          throw new Error(`Cannot emit more than ${MAX_EVENTS_PER_CALL} events in one operation.`);
        }
        emitted.push({
          topic: validateEventTopic(topic),
          payload: encodeEventPayload(payload),
        });
      },
      db: {
        get: (nameKey: string) => {
          const row = statement(db, "SELECT value FROM kv WHERE key=?").get(key(nameKey)) as
            { value: string } | undefined;
          return row ? JSON.parse(row.value) : null;
        },
        set: (nameKey: string, value: unknown) => {
          permit();
          const encoded = JSON.stringify(value);
          if (encoded === undefined || encoded.length > 2_000_000) {
            throw new Error("Store JSON values of at most 2 MB.");
          }
          statement(
            db,
            "INSERT INTO kv VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
          ).run(key(nameKey), encoded);
          return value;
        },
        delete: (nameKey: string) => {
          permit();
          const result = statement(db, "DELETE FROM kv WHERE key=?").run(key(nameKey));
          return Number(result.changes) > 0;
        },
        page: (prefix = "", options?: PageOptions) => readPage(db, key(prefix), options),
        list: (prefix = "") => {
          const validPrefix = key(prefix);
          const query = listQuery(validPrefix);
          const rows = statement(db, query.sql).all(...query.params) as Array<{
            key: string;
            value: string;
          }>;
          return rows.map((row) => ({ key: row.key, value: JSON.parse(row.value) }));
        },
      },
      log: (...args: unknown[]) =>
        parentPort?.postMessage({
          log: args
            .map((v) => (typeof v === "string" ? v : JSON.stringify(v)))
            .join(" ")
            .slice(0, 4096),
        }),
    };
    if (writable) {
      db.exec("BEGIN IMMEDIATE");
      transaction = true;
    }
    const entry = message.kind === "keyedMutation" ? receipt(message) : undefined;
    if (entry?.prior) {
      db.exec("COMMIT");
      transaction = false;
      return reply(id, entry.prior.result);
    }
    const handlers = app[kind] || {};
    if (!Object.hasOwn(handlers, name) || typeof handlers[name] !== "function") {
      throw new Error(`No ${kind} handler named ${name}.`);
    }
    const value = await handlers[name](ctx, input);
    const encoded = JSON.stringify(value ?? null);
    if (encoded.length > 2_000_000) {
      throw new Error("Operation response exceeds 2 MB.");
    }
    if (entry) saveReceipt(entry, encoded);
    if (transaction) {
      db.exec("COMMIT");
      transaction = false;
      parentPort?.postMessage({
        data: true,
        ...(emitted.length ? { emitted, depth: event ? event.depth + 1 : 0 } : {}),
      });
    }
    reply(id, encoded);
  } catch (error) {
    if (transaction) writeDb.exec("ROLLBACK");
    throw error;
  }
}

let queue: Promise<void> = Promise.resolve();
parentPort?.on("message", (message: WorkerMessage) => {
  const execute = () =>
    run(message).catch((error: unknown) =>
      parentPort?.postMessage({
        id: message.id,
        error: error instanceof Error ? error.message : String(error),
      }),
    );
  if (message.kind === "queries") void execute();
  else queue = queue.then(execute);
});

parentPort?.postMessage({
  ready: true,
  operations: operationNames(app),
});
