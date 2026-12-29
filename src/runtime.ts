import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import { link, lstat, mkdir, open, rm } from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual, parseEnv, promisify } from "node:util";
import { Worker } from "node:worker_threads";
import zlib from "node:zlib";
import type { OperationKind, OperationMap } from "./app-definition.ts";
import { BackupScheduler } from "./backups.ts";
import { mutationKey } from "./mutation-key.ts";
import { fleetClientPlugin } from "./client-plugin.ts";
import {
  type EmittedEvent,
  type EmitResult,
  type EventDelivery,
  type EventHistoryEntry,
  type EventMeta,
  type EventStore,
  encodeEventPayload,
  eventRetryDelay,
  MAX_CONCURRENT_EVENTS_PER_APP,
  MAX_EVENT_ATTEMPTS,
  MAX_EVENT_DEPTH,
  MAX_PENDING_EVENTS,
  MAX_RECENT_EVENTS,
  matchesEventPattern,
  validateEventTopic,
} from "./events.ts";
import {
  type HeadMetadata,
  headMetadata,
  type JobSpec,
  manifest,
  type RegisteredApp,
  readShared,
  write,
} from "./state.ts";

interface SignatureResult {
  sources: Map<string, string>;
  stamp: string;
  publicRoot: string;
  publicFiles: Map<string, string>;
  publicInputs: string[];
}

function signature(directory: string): SignatureResult {
  const files: string[] = [];
  const sources = new Map<string, string>();
  const publicFiles = new Map<string, string>();
  const publicRoot = path.join(directory, "public");
  const publicInputs = [publicRoot];

  function walk(dir: string, isPublic = false): void {
    for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
      if (
        !isPublic &&
        (item.name.startsWith(".") || ["node_modules", "dist", "target"].includes(item.name))
      ) {
        continue;
      }
      const file = path.join(dir, item.name);
      if (item.isDirectory()) {
        if (isPublic) publicInputs.push(file);
        walk(file, isPublic || file === publicRoot);
      } else if (item.isFile()) {
        const stat = fs.lstatSync(file);
        if (!stat.isFile()) continue;
        const identity = `${stat.ino}:${stat.mtimeMs}:${stat.size}:${stat.ctimeMs}`;
        sources.set(file, identity);
        const changed = isPublic ? `:${stat.ctimeMs}` : "";
        files.push(`${file}:${stat.mtimeMs}:${stat.size}${changed}`);
        if (isPublic) {
          publicInputs.push(file);
          publicFiles.set(file, identity);
        }
      }
      if (files.length > 10000) {
        throw new Error(
          "App source exceeds 10,000 files. Keep generated files in dist or a hidden directory.",
        );
      }
    }
  }

  walk(directory);
  const env = path.join(directory, ".env.fleet.server");
  const envStamp = inputStamp([env]);
  files.push(envStamp);
  sources.set(env, envStamp);
  const stamp = createHash("sha256").update(files.sort().join("\n")).digest("hex");
  return { stamp, publicRoot, publicFiles, publicInputs, sources };
}

// A worker can outlive its build directory only for a self-contained server.
// Compare both successful builds. Only the contents of known client-only inputs
// may differ. Changes to the input set, shared files or other paths invalidate it.
function workerFingerprint(
  directory: string,
  sources: Map<string, string>,
  client: Bun.BuildMetafile | undefined,
  server: Bun.BuildMetafile | undefined,
  outputs: Array<{ name: string; bytes: Buffer }>,
  operations: OperationMap,
): string | undefined {
  if (!client || !server || outputs.length !== 1 || outputs[0].name !== "server.mjs") return;
  const serverFiles = new Set(Object.keys(server.inputs).map((file) => path.resolve(file)));
  if (
    !serverFiles.has(path.join(directory, "server", "index.ts")) ||
    [...serverFiles].some((file) => !sources.has(file)) ||
    Object.values(server.inputs).some((input) => input.imports.some((item) => item.external)) ||
    Object.values(server.outputs).some((output) => output.imports.length)
  )
    return;
  const bundle = outputs[0].bytes;
  // Computed imports and relative file access can escape the static graph.
  if (/\b(?:import\s*[.(]|require\s*\(|__dirname|__filename|Bun\s*\.)/.test(bundle.toString()))
    return;
  const clientFiles = new Set(Object.keys(client.inputs).map((file) => path.resolve(file)));
  const root = path.join(directory, "client") + path.sep;
  const hash = createHash("sha256").update(bundle).update(JSON.stringify(operations));
  hash.update(JSON.stringify([...serverFiles].sort()));
  for (const [file, stamp] of sources) {
    const clientOnly = file.startsWith(root) && clientFiles.has(file) && !serverFiles.has(file);
    hash.update(JSON.stringify([file, clientOnly ? null : stamp]));
  }
  return hash.digest("hex");
}

// A cold wake reads the environment separately from the build. Check the
// actual worker input too, including replacements with the same size and mtime.
function sameWorkerEnv(app: LocalAppState): boolean {
  const file = path.join(app.directory, ".env.fleet.server");
  try {
    const env = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
    return createHash("sha256").update(env).digest("hex") === app.workerEnv;
  } catch {
    return false;
  }
}

type PublicStamp = { source: string; digest: string };
type PublicStamps = Record<string, PublicStamp>;

function publicStamps(dir: string): PublicStamps {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, "public.json"), "utf8")) || {};
  } catch {
    // Builds from before this file existed are copied in full.
    return {};
  }
}

// Link the last build's own copy when the source file has not changed. Builds
// never link to the live file, which could be edited in place after publishing.
async function reusePublic(from: string, output: string, stamp: PublicStamp): Promise<boolean> {
  try {
    const copy = await lstat(from);
    if (!copy.isFile() || copy.size !== Number(stamp.source.split(":")[2])) return false;
    // A same-size overwrite can leave the source stamp unchanged.
    const hash = createHash("sha256");
    if (copy.size <= 64 * 1024) hash.update(await fs.promises.readFile(from));
    else await pipeline(fs.createReadStream(from), hash);
    if (hash.digest("hex") !== stamp.digest) return false;
    await link(from, output);
    return true;
  } catch {
    // The old copy is gone or this filesystem has no hard links.
    return false;
  }
}

async function copyPublic(file: string, output: string): Promise<string> {
  const flags =
    fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
  const source = await open(file, flags);
  try {
    const opened = await source.stat();
    const current = fs.lstatSync(file);
    if (
      !opened.isFile() ||
      opened.dev !== current.dev ||
      opened.ino !== current.ino ||
      fs.realpathSync(file) !== file
    ) {
      throw new Error("A public file changed during the build.");
    }
    const hash = createHash("sha256");
    const input = source.createReadStream();
    input.on("data", (chunk) => hash.update(chunk));
    await pipeline(input, fs.createWriteStream(output, { mode: 0o600 }));
    return hash.digest("hex");
  } finally {
    await source.close();
  }
}

async function snapshotPublic(
  dir: string,
  root: string,
  files: Map<string, string>,
  previous: string | null,
): Promise<void> {
  const target = path.join(dir, "public");
  const manifest = path.join(dir, "public.json");
  const existing = fs.existsSync(target);
  if (!files.size || (existing && fs.existsSync(manifest))) return;
  const last = previous ? publicStamps(previous) : {};
  const staging = fs.mkdtempSync(path.join(dir, ".public-"));
  const stamps: PublicStamps = {};
  const queue = [...files];
  let failed = false;
  const work = async () => {
    for (let next = queue.pop(); next && !failed; next = queue.pop()) {
      const [file, stamp] = next;
      const name = path.relative(root, file);
      const output = path.join(staging, name);
      try {
        await mkdir(path.dirname(output), { recursive: true, mode: 0o700 });
        const prior = last[name];
        const reused =
          previous !== null &&
          prior?.source === stamp &&
          (await reusePublic(path.join(previous, "public", name), output, prior));
        stamps[name] = reused ? prior : { source: stamp, digest: await copyPublic(file, output) };
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  };
  try {
    // Let every worker stop before the staging directory is removed.
    const results = await Promise.allSettled(Array.from({ length: 16 }, work));
    const failure = results.find((result) => result.status === "rejected");
    if (failure) throw failure.reason;
    // Older builds can have a public directory without a manifest. Keep it
    // available until the replacement is complete, then publish the manifest last.
    const legacy = staging + "-old";
    if (existing) fs.renameSync(target, legacy);
    try {
      fs.renameSync(staging, target);
    } catch (error) {
      if (existing) fs.renameSync(legacy, target);
      throw error;
    }
    if (existing) fs.rmSync(legacy, { recursive: true, force: true });
    write(manifest, stamps);
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

function inputStamp(files: string[]): string {
  return files
    .map((file) => {
      try {
        const stat = fs.statSync(file);
        return `${file}:${stat.mtimeMs}:${stat.size}`;
      } catch {
        return `${file}:missing`;
      }
    })
    .join("|");
}

function formatBuildError(error: unknown): string {
  if (error && typeof error === "object" && "errors" in error && Array.isArray(error.errors)) {
    const messages = (error.errors as Array<{ message?: string; text?: string }>)
      .map((item) => item.message || item.text)
      .filter(Boolean);
    if (messages.length) return messages.join("\n");
  }
  return error instanceof Error ? error.message : String(error);
}

interface PublishedBuild extends BuildMeta {
  previous?: BuildMeta;
  pinnedSource?: string;
}

interface BuildMeta {
  digests?: Record<string, string>;
  doctorQuery?: string;
  revision: string;
  jobs: JobSpec[];
  operations: OperationMap;
  head: HeadMetadata;
  hasPublic: boolean;
  hasClient: boolean;
  hasCss: boolean;
}

interface PendingCall {
  resolve: (encoded: string) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export interface LocalAppState extends RegisteredApp {
  worker: Worker | null;
  pending: Map<string, PendingCall>;
  lastUsed: number;
  buildError: string | null;
  building: Promise<boolean> | null;
  warming: Promise<Worker> | null;
  generation: number;
  unaffected?: string[];
  workerEnv?: string;
  workerBuild?: { revision: string; fingerprint: string };
  dataVersion: number;
  // Highest version on disk. Versions up to it need no further write.
  dataVersionReserved: number;
  dirty: boolean;
  revision?: string;
  buildDir: string | null;
  // Buffers for files in the build dir, dropped when the dir changes.
  assets?: { dir: string | null; files: Map<string, Buffer> };
  jobs: JobSpec[];
  operations?: OperationMap;
  head: HeadMetadata;
  hasPublic: boolean;
  hasClient: boolean;
  hasCss: boolean;
  watcher?: fs.FSWatcher | null;
  rebuild?: ReturnType<typeof setTimeout> | null;
  auditFiles?: string[];
  auditStamp?: string;
  checked?: string;
  buildFailureStamp?: string;
  buildFailures?: number;
  buildRetryAt?: number;
  peer?: undefined;
  online?: undefined;
}

export interface AppSummary {
  id: string;
  name: string;
  directory: string;
  running: boolean;
  building: boolean;
  revision: string | null;
  error: string | null;
  operations: OperationMap | Record<string, never>;
  jobs: JobSpec[];
  head: HeadMetadata;
  hasPublic: boolean;
  hasClient: boolean;
  hasCss: boolean;
  dataVersion: number;
}

interface JobRecord {
  due: number;
  runId?: string;
  lastRun?: string;
  error?: string;
  failures?: number;
}

const jobRetryBaseMs = 30_000;
const jobRetryCapMs = 15 * 60_000;
const buildRetryBaseMs = 2_000;
const buildRetryCapMs = 60_000;
const maxBuildRetries = 5;
const dataVersionBlock = 1_000;

function jobRetryDelay(failures: number): number {
  return Math.min(jobRetryBaseMs * 2 ** Math.max(0, failures - 1), jobRetryCapMs);
}

function buildRetryDelay(failures: number): number {
  return Math.min(buildRetryBaseMs * 2 ** Math.max(0, failures - 1), buildRetryCapMs);
}

export interface PublishedEvent {
  event: EventMeta;
  payload: unknown;
}

export interface EventStatusView {
  subscriptions: Array<{ pattern: string; app: string }>;
  pending: Array<{
    id: string;
    eventId: string;
    topic: string;
    source: string;
    targetApp: string;
    handler: string;
    failures: number;
    due: string;
    error?: string;
  }>;
  recent: EventHistoryEntry[];
}

export class Runtime {
  readonly backups = new BackupScheduler();
  home: string;
  idleMs: number;
  apps: Map<string, LocalAppState>;
  closed: boolean;
  ticking: boolean;
  terminations: Map<string, Promise<number>>;
  pruning: Set<Promise<void>>;
  runningJobs: Map<string, Promise<void>>;
  runningEvents: Map<string, Promise<void>>;
  revisionListeners: Set<(app: LocalAppState) => void>;
  dataListeners: Set<(app: LocalAppState) => void>;
  publishListeners: Set<(published: PublishedEvent) => void>;
  timer: ReturnType<typeof setInterval>;

  constructor(home: string, { idleMs = 30_000, pollMs = 1500 } = {}) {
    this.home = home;
    this.idleMs = idleMs;
    this.apps = new Map();
    this.closed = false;
    this.ticking = false;
    this.terminations = new Map();
    this.pruning = new Set();
    this.runningJobs = new Map();
    this.runningEvents = new Map();
    this.revisionListeners = new Set();
    this.dataListeners = new Set();
    this.publishListeners = new Set();
    this.timer = setInterval(
      () => this.tick().catch((e: unknown) => this.log("daemon", formatBuildError(e))),
      pollMs,
    );
    this.timer.unref();
  }

  log(id: string, text: string): void {
    fs.mkdirSync(path.join(this.home, "logs"), {
      recursive: true,
      mode: 0o700,
    });
    const file = path.join(this.home, "logs", `${id}.log`);
    if (fs.existsSync(file) && fs.statSync(file).size > 1_000_000) {
      fs.renameSync(file, `${file}.1`);
    }
    fs.appendFileSync(file, `${new Date().toISOString()} ${text}\n`, {
      mode: 0o600,
    });
  }

  sync(): void {
    const registered = readShared<RegisteredApp[]>(path.join(this.home, "apps.json"), []);
    for (const app of registered) {
      if (!this.apps.has(app.id)) {
        const last = readShared<PublishedBuild | null>(
          path.join(this.home, "builds", app.id, "current.json"),
          null,
        );
        const reserved =
          readShared<Record<string, number>>(path.join(this.home, "data-versions.json"), {})[
            app.id
          ] || 0;
        const state: LocalAppState = {
          ...app,
          worker: null,
          pending: new Map(),
          lastUsed: 0,
          buildError: null,
          building: null,
          warming: null,
          generation: 0,
          dataVersion: reserved,
          dataVersionReserved: reserved,
          dirty: true,
          revision: last?.revision,
          checked: last?.pinnedSource,
          doctorQuery: last?.doctorQuery,
          buildDir: last ? path.join(this.home, "builds", app.id, last.revision) : null,
          jobs: last?.jobs || [],
          operations: last?.operations,
          head: last?.head || {},
          hasPublic: last?.hasPublic || false,
          hasClient:
            last?.hasClient ??
            Boolean(
              last &&
              fs.existsSync(path.join(this.home, "builds", app.id, last.revision, "app.js")),
            ),
          hasCss:
            last?.hasCss ??
            Boolean(
              last &&
              fs.existsSync(path.join(this.home, "builds", app.id, last.revision, "app.css")),
            ),
        };
        try {
          state.watcher = fs.watch(app.directory, { recursive: true }, (_event, name) => {
            const parts = String(name || "").split(/[\\/]/);
            if (
              parts[0] === "public" ||
              !parts.some(
                (part) => part.startsWith(".") || ["node_modules", "dist", "target"].includes(part),
              )
            ) {
              state.dirty = true;
              this.scheduleBuild(state);
            }
          });
          state.watcher.on("error", () => {
            state.watcher?.close();
            state.watcher = null;
            state.dirty = true;
          });
        } catch {
          state.watcher = null;
        }
        this.apps.set(app.id, state);
      }
    }
    for (const [id, app] of this.apps) {
      if (!registered.some((a) => a.id === id)) {
        app.watcher?.close();
        if (app.rebuild) clearTimeout(app.rebuild);
        this.unload(app);
        this.apps.delete(id);
      }
    }
  }

  // Build soon after an edit instead of waiting for the next tick. Editors
  // emit several events per save, so wait for them to settle.
  scheduleBuild(app: LocalAppState): void {
    if (this.closed || this.apps.get(app.id) !== app) return;
    if (app.rebuild) clearTimeout(app.rebuild);
    app.rebuild = setTimeout(() => {
      app.rebuild = null;
      if (this.closed || !this.apps.has(app.id)) return;
      if (app.building) {
        app.building.then(
          () => this.scheduleBuild(app),
          () => this.scheduleBuild(app),
        );
        return;
      }
      this.build(app).catch((error: unknown) => {
        app.buildError = formatBuildError(error);
      });
    }, 250);
    app.rebuild.unref?.();
  }

  onRevision(listener: (app: LocalAppState) => void): () => void {
    this.revisionListeners.add(listener);
    return () => {
      this.revisionListeners.delete(listener);
    };
  }

  onData(listener: (app: LocalAppState) => void): () => void {
    this.dataListeners.add(listener);
    return () => {
      this.dataListeners.delete(listener);
    };
  }

  onPublish(listener: (published: PublishedEvent) => void): () => void {
    this.publishListeners.add(listener);
    return () => {
      this.publishListeners.delete(listener);
    };
  }

  dataChanged(app: LocalAppState, unaffected?: string[]): void {
    app.unaffected = unaffected;
    app.dataVersion++;
    // This runs before the caller gets its reply, so do not write a file for
    // every commit. Reserve a block of versions and start after it on the next
    // run. Versions may skip ahead after a restart or crash, but never repeat.
    if (app.dataVersion > app.dataVersionReserved) {
      const file = path.join(this.home, "data-versions.json");
      const reserved = app.dataVersion + dataVersionBlock;
      write(file, {
        ...readShared<Record<string, number>>(file, {}),
        [app.id]: reserved,
      });
      app.dataVersionReserved = reserved;
    }
    for (const listener of this.dataListeners) listener(app);
  }

  find(name: string): LocalAppState | undefined {
    this.sync();
    return [...this.apps.values()].find((a) => a.name === name);
  }

  list(): AppSummary[] {
    this.sync();
    return [...this.apps.values()].map((a) => ({
      id: a.id,
      name: a.name,
      directory: a.directory,
      running: Boolean(a.worker),
      building: Boolean(a.building),
      revision: a.revision || null,
      error: a.buildError,
      operations: a.operations || {},
      jobs: a.jobs || [],
      head: a.head,
      hasPublic: a.hasPublic,
      hasClient: a.hasClient,
      hasCss: a.hasCss,
      dataVersion: a.dataVersion,
    }));
  }

  async build(app: LocalAppState): Promise<boolean> {
    if (app.building) return app.building;
    // Atomic editor saves can replace an inode without a second watcher event
    // on Linux. Audit only known inputs, rather than walking every idle app.
    const auditFiles =
      app.auditFiles ||
      ["fleet.json", "client/index.tsx", "server/index.ts", ".env.fleet.server", "public"].map(
        (file) => path.join(app.directory, file),
      );
    const audit = inputStamp(auditFiles);
    const retryDue =
      Boolean(app.buildError) &&
      (app.buildFailures || 0) < maxBuildRetries &&
      Date.now() >= (app.buildRetryAt || 0);
    if (app.watcher && !app.dirty && audit === app.auditStamp && !retryDue) {
      return Boolean(app.revision);
    }
    app.auditStamp = audit;
    app.dirty = false;
    const current = manifest(app.directory);
    if (current.id !== app.id || current.name !== app.name) {
      throw new Error(
        "App identity changed. Restore fleet.json or explicitly unregister and register the new app.",
      );
    }
    const { stamp, publicRoot, publicFiles, publicInputs, sources } = signature(app.directory);
    if (stamp === app.checked) {
      const failed =
        Boolean(app.buildError) &&
        app.buildFailureStamp === stamp &&
        (app.buildFailures || 0) < maxBuildRetries;
      if (!failed || Date.now() < (app.buildRetryAt || 0)) return Boolean(app.revision);
    }
    app.checked = stamp;
    const dir = path.join(this.home, "builds", app.id, stamp);
    app.building = (async () => {
      let snapshot: Promise<void> | undefined;
      try {
        const clientEntry = path.join(app.directory, "client", "index.tsx");
        const hasClient = fs.existsSync(clientEntry);
        const [client, server] = await Promise.all([
          hasClient
            ? Bun.build({
                entrypoints: [clientEntry],
                target: "browser",
                format: "esm",
                minify: true,
                metafile: true,
                naming: "app.[ext]",
                plugins: [fleetClientPlugin],
                jsx: { runtime: "automatic", importSource: "preact" },
              })
            : Promise.resolve(null),
          Bun.build({
            entrypoints: [path.join(app.directory, "server", "index.ts")],
            target: "bun",
            format: "esm",
            metafile: true,
            naming: "server.mjs",
          }),
        ]);
        for (const result of client ? [client, server] : [server]) {
          if (!result.success) {
            const detail = result.logs.map((log) => log.message).join("\n");
            throw new Error(detail || "App build failed.");
          }
        }
        // Never replace the current build until all halves compile and the
        // backend module loads. Validation runs without opening the app data.
        const clientBuffers = client
          ? await Promise.all(
              client.outputs.map(async (output) => ({
                name: path.basename(output.path),
                bytes: Buffer.from(await output.arrayBuffer()),
              })),
            )
          : [];
        const serverBuffers = await Promise.all(
          server.outputs.map(async (output) => ({
            name: path.basename(output.path),
            bytes: Buffer.from(await output.arrayBuffer()),
          })),
        );
        const digests: Record<string, string> = {};
        const record = (name: string, bytes: Buffer) => {
          digests[name] = createHash("sha256").update(bytes).digest("hex");
        };
        for (const output of [...clientBuffers, ...serverBuffers]) {
          record(output.name, output.bytes);
          write(path.join(dir, output.name), output.bytes);
        }
        // Compress browser assets once per build instead of on every request.
        // Keep the synchronous compressors off the main thread — quality-11
        // brotli stalls every request for tens of milliseconds per build.
        // Validation, compression and the public snapshot are independent, so
        // they run together: the validate worker spawn no longer sits on the
        // save-to-serve critical path.
        const brotli = promisify(zlib.brotliCompress);
        const gzip = promisify(zlib.gzip);
        snapshot = snapshotPublic(dir, publicRoot, publicFiles, app.buildDir);
        const [operations] = await Promise.all([
          this.validate(path.join(dir, "server.mjs")),
          Promise.all(
            clientBuffers.map(async (output) => {
              const file = path.join(dir, output.name);
              const [br, gz] = await Promise.all([
                brotli(output.bytes, {
                  params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11 },
                }),
                gzip(output.bytes, { level: 9 }),
              ]);
              record(output.name + ".br", br);
              record(output.name + ".gz", gz);
              write(`${file}.br`, br);
              write(`${file}.gz`, gz);
            }),
          ),
          snapshot,
        ]);
        if (this.closed) return false;
        const metaInputs = [
          ...Object.keys(client?.metafile?.inputs ?? {}),
          ...Object.keys(server.metafile?.inputs ?? {}),
        ].map((file) => path.resolve(file));
        const buildInputs = [
          path.join(app.directory, "fleet.json"),
          path.join(app.directory, ".env.fleet.server"),
          clientEntry,
          ...metaInputs,
        ].filter(
          (file) =>
            file.startsWith(app.directory + path.sep) &&
            !file.includes(`${path.sep}node_modules${path.sep}`),
        );
        app.auditFiles = [...new Set([...buildInputs, ...publicInputs])];
        app.auditStamp = inputStamp(app.auditFiles);
        if (publicFiles.size) record("public.json", fs.readFileSync(path.join(dir, "public.json")));
        const pointer = path.join(this.home, "builds", app.id, "current.json");
        const active = readShared<PublishedBuild | null>(pointer, null);
        const next: BuildMeta = {
          digests,
          revision: stamp,
          doctorQuery: current.doctorQuery,
          jobs: current.jobs || [],
          operations,
          head: headMetadata(current),
          hasPublic: publicFiles.size > 0,
          hasClient,
          hasCss: clientBuffers.some((output) => output.name === "app.css"),
        };
        const fingerprint = workerFingerprint(
          app.directory,
          sources,
          client?.metafile,
          server.metafile,
          serverBuffers,
          operations,
        );
        let previous = active?.previous;
        if (active && active.revision !== stamp) {
          const { previous: _older, pinnedSource: _pin, ...last } = active;
          previous = last;
        }
        this.publish(app, dir, next, previous, undefined, fingerprint);
        this.pruneBuilds(dir, previous?.revision);
        return true;
      } catch (error) {
        // Still copying, it would recreate the directory and leave a partial
        // snapshot for the retry of this revision to publish.
        await snapshot?.catch(() => undefined);
        if (app.revision !== stamp) {
          fs.rmSync(dir, { recursive: true, force: true });
        }
        app.buildError = formatBuildError(error);
        app.buildFailures = app.buildFailureStamp === stamp ? (app.buildFailures || 0) + 1 : 1;
        app.buildFailureStamp = stamp;
        app.buildRetryAt = Date.now() + buildRetryDelay(app.buildFailures);
        this.log(app.id, `Build failed: ${app.buildError}`);
        if (!app.revision) {
          const last = readShared<PublishedBuild | null>(
            path.join(this.home, "builds", app.id, "current.json"),
            null,
          );
          if (last) {
            app.revision = last.revision;
            app.doctorQuery = last.doctorQuery;
            app.buildDir = path.join(this.home, "builds", app.id, last.revision);
            app.jobs = last.jobs;
            app.operations = last.operations;
            app.head = last.head || {};
            app.hasPublic = last.hasPublic || false;
            app.hasClient =
              last.hasClient ??
              fs.existsSync(path.join(this.home, "builds", app.id, last.revision, "app.js"));
            app.hasCss =
              last.hasCss ??
              fs.existsSync(path.join(this.home, "builds", app.id, last.revision, "app.css"));
          }
        }
        return Boolean(app.revision);
      }
    })().finally(() => {
      app.building = null;
    });
    return app.building;
  }

  private publish(
    app: LocalAppState,
    dir: string,
    next: BuildMeta,
    previous?: BuildMeta,
    pinnedSource?: string,
    fingerprint?: string,
  ) {
    const preserve =
      fingerprint &&
      app.workerBuild?.revision === app.revision &&
      app.workerBuild?.fingerprint === fingerprint &&
      app.worker &&
      !app.warming &&
      sameWorkerEnv(app);

    write(path.join(path.dirname(dir), "current.json"), { ...next, previous, pinnedSource });
    if (!preserve) this.unload(app);
    Object.assign(app, next, {
      workerBuild: fingerprint ? { revision: next.revision, fingerprint } : undefined,
      // Retained JSON omits absent fields. A probe belongs only to its own revision.
      doctorQuery: next.doctorQuery,
      buildDir: dir,
      buildError: null,
      buildFailureStamp: undefined,
      buildFailures: 0,
      buildRetryAt: 0,
      checked: pinnedSource ?? next.revision,
    });
    this.log(app.id, `Build ${next.revision.slice(0, 8)} ready`);
    for (const listener of this.revisionListeners) listener(app);
  }

  async rollback(app: LocalAppState) {
    if (app.building || app.rebuild) throw new Error("Wait for the build to finish.");
    const root = path.join(this.home, "builds", app.id);
    const pointer = path.join(root, "current.json");
    const active = readShared<PublishedBuild | null>(pointer, null);
    const target = active?.previous;
    if (
      !active ||
      active.revision !== app.revision ||
      !target?.digests ||
      !/^[a-f0-9]{64}$/.test(target.revision) ||
      target.revision === active.revision
    ) {
      throw new Error("No verified previous build is available.");
    }
    const source = signature(app.directory).stamp;
    if (source !== app.checked)
      throw new Error("The checkout changed. Wait for Fleet to build it.");
    const dir = path.resolve(root, target.revision);
    // Windows can spell the same directory with a short or long name.
    // Check each component below the build root without following links.
    if (!(await lstat(dir)).isDirectory()) throw new Error("Invalid retained build directory.");
    const signal = AbortSignal.timeout(25000);
    const check = async (name: string, digest: string) => {
      const file = path.resolve(dir, name);
      if (!file.startsWith(dir + path.sep) || !(await lstat(file)).isFile())
        throw new Error("Invalid retained build file.");
      for (let parent = path.dirname(file); parent !== dir; parent = path.dirname(parent)) {
        if (!(await lstat(parent)).isDirectory())
          throw new Error("Invalid retained build directory.");
      }
      const hash = createHash("sha256");
      await pipeline(fs.createReadStream(file), hash, { signal });
      if (hash.digest("hex") !== digest) throw new Error(`Damaged retained build file: ${name}`);
    };
    const required = ["server.mjs"];
    if (target.hasClient) required.push("app.js");
    if (target.hasCss) required.push("app.css");
    if (target.hasPublic) required.push("public.json");
    if (required.some((name) => !target.digests?.[name]))
      throw new Error("Incomplete retained build.");
    for (const [file, digest] of Object.entries(target.digests)) await check(file, digest);
    if (target.hasPublic) {
      const stamps = Object.entries(publicStamps(dir));
      if (!stamps.length) throw new Error("Incomplete retained public files.");
      for (const [file, stamp] of stamps) await check(path.join("public", file), stamp.digest);
    }
    const operations = await this.validate(path.join(dir, "server.mjs"));
    if (
      !isDeepStrictEqual(operations, target.operations) ||
      target.jobs.some((job) => !operations.jobs.includes(job.name))
    ) {
      throw new Error("The retained app does not match its operation or job definitions.");
    }
    // Do not interrupt a write or publish over a concurrent build, edit or rollback.
    if (
      this.closed ||
      this.apps.get(app.id) !== app ||
      app.building ||
      app.rebuild ||
      app.warming ||
      app.pending.size ||
      app.revision !== active.revision ||
      signature(app.directory).stamp !== source ||
      !isDeepStrictEqual(readShared<PublishedBuild | null>(pointer, null), active)
    ) {
      throw new Error("App busy or changed during rollback. Try again.");
    }
    this.publish(app, dir, target, undefined, source);
    return { previous: active.revision, revision: target.revision };
  }

  // Delete old builds in the background: a large public directory takes long
  // enough to hold up requests to every app.
  pruneBuilds(current: string, previous?: string): void {
    const parent = path.dirname(current);
    const entries = fs.readdirSync(parent, { withFileTypes: true }).filter((e) => e.isDirectory());
    // Left by a daemon that stopped partway through deleting them.
    const removed = entries.filter((e) => e.name.startsWith(".")).map((e) => e.name);
    const older = entries
      .filter((e) => !e.name.startsWith(".") && e.name !== path.basename(current))
      .map((e) => ({ name: e.name, time: fs.statSync(path.join(parent, e.name)).mtimeMs }))
      .sort((a, b) => Number(b.name === previous) - Number(a.name === previous) || b.time - a.time);
    for (const old of older.slice(2)) {
      // Move it aside first so a new build can use the same revision right away.
      const aside = `.old-${randomUUID()}`;
      try {
        fs.renameSync(path.join(parent, old.name), path.join(parent, aside));
        removed.push(aside);
      } catch {
        // Windows refuses while a file is open. The next build tries again.
      }
    }
    for (const name of removed) {
      const pruning = rm(path.join(parent, name), { recursive: true, force: true })
        .catch(() => undefined)
        .finally(() => this.pruning.delete(pruning));
      this.pruning.add(pruning);
    }
  }

  async settleBuild(app: LocalAppState): Promise<boolean> {
    let result = Boolean(app.revision);
    for (let attempt = 0; attempt < 10; attempt++) {
      if (app.rebuild) {
        clearTimeout(app.rebuild);
        app.rebuild = null;
      }
      result = await this.build(app);
      if (!app.dirty && !app.rebuild) return result;
    }
    return result;
  }

  validate(modulePath: string): Promise<OperationMap> {
    return new Promise((resolve, reject) => {
      const worker = new Worker(new URL("./validate-worker.ts", import.meta.url), {
        workerData: pathToFileURL(modulePath).href,
        resourceLimits: { maxOldGenerationSizeMb: 128 },
      });
      let operations: OperationMap | undefined;
      worker.on("message", (message: { operations?: OperationMap }) => {
        if (message?.operations) operations = message.operations;
      });
      const timer = setTimeout(() => {
        void worker.terminate();
        reject(new Error("App module initialization exceeded five seconds."));
      }, 5000);
      worker.once("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      worker.once("exit", (code) => {
        clearTimeout(timer);
        if (code !== 0) reject(new Error(`App module exited with code ${code}.`));
        else if (!operations) reject(new Error("App definition did not load."));
        else resolve(operations);
      });
    });
  }

  async wake(app: LocalAppState): Promise<Worker> {
    if (app.warming) return app.warming;
    if (app.worker) {
      app.lastUsed = Date.now();
      return app.worker;
    }
    app.warming = (async () => {
      if (!(await this.build(app)) || !app.buildDir) {
        throw new Error("App has no successful build. Run fleet logs.");
      }
      // Let the old worker release its SQLite connections before reopening them.
      const stopping = this.terminations.get(app.id);
      if (stopping) await stopping;
      if (this.closed) throw new Error("Fleet is stopping.");
      if (this.apps.get(app.id) !== app) throw new Error("App was unregistered.");
      const database = path.join(this.home, "data", app.id, "app.sqlite");
      fs.mkdirSync(path.dirname(database), { recursive: true, mode: 0o700 });
      const envFile = path.join(app.directory, ".env.fleet.server");
      const env = fs.existsSync(envFile) ? fs.readFileSync(envFile, "utf8") : "";
      const worker = new Worker(new URL("./app-worker.ts", import.meta.url), {
        workerData: {
          encodedReplies: true,
          module: pathToFileURL(path.join(app.buildDir, "server.mjs")).href,
          database,
          appName: app.name,
          env: parseEnv(env),
        },
        resourceLimits: { maxOldGenerationSizeMb: 128 },
      });
      app.workerEnv = createHash("sha256").update(env).digest("hex");
      app.worker = worker;
      app.lastUsed = Date.now();
      app.generation++;
      const ready = new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new Error("App startup exceeded five seconds."));
          if (app.worker === worker) this.unload(app);
        }, 5000);
        worker.on(
          "message",
          (message: {
            ready?: boolean;
            operations?: OperationMap;
            log?: string;
            data?: boolean;
            unaffected?: string[];
            emitted?: EmittedEvent[];
            depth?: number;
            id?: string;
            error?: string;
            encoded?: string;
            value?: unknown;
          }) => {
            if (app.worker !== worker) return;
            if (message.ready) {
              clearTimeout(timer);
              app.lastUsed = Date.now();
              app.operations ??= message.operations;
              resolve();
            } else if (message.log) {
              this.log(app.id, message.log);
            } else if (message.data) {
              this.dataChanged(app, message.unaffected);
              if (message.emitted?.length) {
                const depth = message.depth ?? 0;
                for (const item of message.emitted) {
                  try {
                    this.emitEvent(app.name, item.topic, item.payload, depth);
                  } catch (error) {
                    this.log(app.id, `Dropped event ${item.topic}: ${formatBuildError(error)}`);
                  }
                }
              }
            } else if (message.id) {
              const pending = app.pending.get(message.id);
              if (pending) {
                clearTimeout(pending.timer);
                app.pending.delete(message.id);
                app.lastUsed = Date.now();
                if (message.encoded !== undefined) pending.resolve(message.encoded);
                else if ("value" in message) pending.resolve(JSON.stringify(message.value));
                else pending.reject(new Error(message.error));
              }
            }
          },
        );
        worker.once("error", (error: unknown) => {
          clearTimeout(timer);
          const err = error instanceof Error ? error : new Error(String(error));
          this.log(app.id, err.message);
          reject(err);
          if (app.worker === worker) this.unload(app);
        });
        worker.once("exit", () => {
          clearTimeout(timer);
          reject(new Error("App worker stopped."));
          if (app.worker === worker) this.unload(app);
        });
      });
      await ready;
      return worker;
    })().finally(() => {
      app.warming = null;
    });
    return app.warming;
  }

  // Boot the worker while the browser is still loading the page, so the first
  // query does not wait for it. Best effort: a failed start is reported by the
  // operation that needs the worker, and the idle timer still unloads it.
  prewarm(app: LocalAppState): void {
    if (this.closed || app.operations?.queries?.length === 0) return;
    this.wake(app).catch(() => {});
  }

  async call(...args: Parameters<Runtime["callEncoded"]>): Promise<unknown> {
    return JSON.parse(await this.callEncoded(...args));
  }

  // The result as the JSON text the worker produced. HTTP routes send it as is,
  // because decoding a large result only to encode it again stalls every app.
  async callEncoded(
    app: LocalAppState,
    kind: OperationKind,
    name: string,
    input: unknown,
    {
      user = { id: "owner" },
      runId,
      event,
      idempotencyKey,
      queryToken,
    }: {
      user?: { id: string };
      runId?: string;
      event?: EventMeta;
      idempotencyKey?: string;
      queryToken?: string;
    } = {},
  ): Promise<string> {
    if (idempotencyKey !== undefined) mutationKey(kind, idempotencyKey);
    const worker = await this.wake(app);
    if (app.worker !== worker) {
      throw new Error("App stopped or updated. The operation was not retried.");
    }
    if (app.pending.size >= 32) {
      throw new Error("App is busy. Try again shortly.");
    }
    return new Promise((resolve, reject) => {
      const id = randomUUID();
      const timer = setTimeout(
        () => {
          this.log(
            app.id,
            `${kind}.${name} timed out. Its external side effects may have completed.`,
          );
          this.unload(app);
        },
        kind === "jobs" || kind === "events" ? 30_000 : 15_000,
      );
      app.pending.set(id, { resolve, reject, timer });
      // An older worker must reject this kind rather than ignore the key.
      worker.postMessage({
        id,
        kind: idempotencyKey === undefined ? kind : "keyedMutation",
        name,
        input,
        user,
        runId,
        event,
        idempotencyKey,
        queryToken,
      });
    });
  }

  unload(app: LocalAppState): void {
    const worker = app.worker;
    app.worker = null;
    app.workerEnv = undefined;
    for (const pending of app.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error("App stopped or updated. The operation was not retried."));
    }
    app.pending.clear();
    if (worker) {
      const ending = worker.terminate();
      this.terminations.set(app.id, ending);
      const clear = () => {
        this.terminations.delete(app.id);
      };
      ending.then(clear, clear);
    }
  }

  finishJob(key: string, runId: string, update: (old: JobRecord) => JobRecord): void {
    const jobsFile = path.join(this.home, "jobs.json");
    const state = { ...readShared<Record<string, JobRecord>>(jobsFile, {}) };
    const old = state[key];
    if (!old || old.runId !== runId) return;
    state[key] = update(old);
    write(jobsFile, state);
  }

  async runJob(app: LocalAppState, job: JobSpec, key: string, runId: string): Promise<void> {
    try {
      await this.call(app, "jobs", job.name, null, { runId });
      this.finishJob(key, runId, () => ({
        due: Date.now() + job.everySeconds * 1000,
        lastRun: new Date().toISOString(),
      }));
      this.log(app.id, `Job ${job.name} completed`);
    } catch (error) {
      const message = formatBuildError(error);
      this.finishJob(key, runId, (old) => {
        const failures = (old.failures || 0) + 1;
        return {
          ...old,
          due: Date.now() + jobRetryDelay(failures),
          error: message,
          failures,
        };
      });
      this.log(app.id, `Job ${job.name} failed: ${message}`);
    }
  }

  startJob(app: LocalAppState, job: JobSpec, key: string, runId: string): void {
    const running = this.runJob(app, job, key, runId).catch((error: unknown) => {
      this.log("daemon", `Job state update failed: ${formatBuildError(error)}`);
    });
    this.runningJobs.set(key, running);
    const clear = () => {
      if (this.runningJobs.get(key) === running) this.runningJobs.delete(key);
    };
    running.then(clear, clear);
  }

  hasRunningJob(app: LocalAppState): boolean {
    const prefix = `${app.id}/`;
    for (const key of this.runningJobs.keys()) {
      if (key.startsWith(prefix)) return true;
    }
    return false;
  }

  runningEventCount(app: LocalAppState): number {
    const prefix = `${app.id}/`;
    let count = 0;
    for (const key of this.runningEvents.keys()) {
      if (key.startsWith(prefix)) count++;
    }
    return count;
  }

  hasRunningEvent(app: LocalAppState): boolean {
    return this.runningEventCount(app) > 0;
  }

  canStartEvent(app: LocalAppState): boolean {
    return (
      !this.closed &&
      this.runningEventCount(app) < MAX_CONCURRENT_EVENTS_PER_APP &&
      app.pending.size < 16
    );
  }

  readEventStore(): EventStore {
    const file = path.join(this.home, "events.json");
    const raw = readShared<Partial<EventStore>>(file, {});
    return {
      pending: Array.isArray(raw.pending) ? [...raw.pending] : [],
      recent: Array.isArray(raw.recent) ? [...raw.recent] : [],
    };
  }

  writeEventStore(store: EventStore): void {
    write(path.join(this.home, "events.json"), {
      pending: store.pending,
      recent: store.recent.slice(0, MAX_RECENT_EVENTS),
    });
  }

  pumpAppEvents(app: LocalAppState): void {
    if (!this.canStartEvent(app)) return;
    const now = Date.now();
    const store = this.readEventStore();
    for (const delivery of store.pending) {
      if (!this.canStartEvent(app)) break;
      if (
        delivery.targetAppId === app.id &&
        delivery.due <= now &&
        !this.runningEvents.has(`${app.id}/${delivery.id}`) &&
        app.operations?.events?.includes(delivery.handler)
      ) {
        this.startEventDelivery(app, delivery);
      }
    }
  }

  enqueueLocalEvent(event: EventMeta, payload: unknown): Array<{ app: string; handler: string }> {
    this.sync();
    const targets: Array<{ app: string; handler: string }> = [];
    const deliveries: Array<{ app: LocalAppState; delivery: EventDelivery }> = [];
    const now = Date.now();
    for (const app of this.apps.values()) {
      const patterns = app.operations?.events || [];
      for (const handler of patterns) {
        if (!matchesEventPattern(handler, event.topic)) continue;
        const delivery: EventDelivery = {
          id: randomUUID(),
          eventId: event.id,
          topic: event.topic,
          source: event.source,
          payload,
          at: event.at,
          depth: event.depth,
          targetAppId: app.id,
          targetAppName: app.name,
          handler,
          due: now,
          failures: 0,
        };
        targets.push({ app: app.name, handler });
        deliveries.push({ app, delivery });
      }
    }
    if (!deliveries.length) return targets;
    const store = this.readEventStore();
    if (store.pending.length + deliveries.length > MAX_PENDING_EVENTS) {
      throw new Error(
        `Event queue is at capacity (${MAX_PENDING_EVENTS} pending deliveries). Wait for pending events to drain.`,
      );
    }
    for (const { delivery } of deliveries) store.pending.push(delivery);
    this.writeEventStore(store);
    if (!this.closed) {
      const touched = new Set(deliveries.map((item) => item.app));
      for (const app of touched) this.pumpAppEvents(app);
    }
    return targets;
  }

  emitEvent(
    source: string,
    rawTopic: string,
    rawPayload: unknown = null,
    depth = 0,
    options: { notifyPeers?: boolean; eventId?: string; at?: string } = {},
  ): EmitResult {
    const topic = validateEventTopic(rawTopic);
    const payload = encodeEventPayload(rawPayload);
    const eventId = options.eventId || randomUUID();
    const at = options.at || new Date().toISOString();
    if (depth >= MAX_EVENT_DEPTH) {
      const reason = `Max event hop depth (${MAX_EVENT_DEPTH}) reached.`;
      this.log("daemon", `Dropped event ${topic} from ${source}: ${reason}`);
      const store = this.readEventStore();
      store.recent.unshift({
        eventId,
        topic,
        source,
        targetApp: "*",
        handler: "*",
        status: "dropped",
        at,
        finishedAt: new Date().toISOString(),
        attempts: 0,
        error: reason,
      });
      this.writeEventStore(store);
      return { eventId, topic, source, at, matched: 0, dropped: true, targets: [] };
    }
    const event: EventMeta = { id: eventId, topic, source, at, depth };
    const targets = this.enqueueLocalEvent(event, payload);
    if (options.notifyPeers !== false) {
      for (const listener of this.publishListeners) listener({ event, payload });
    }
    return { eventId, topic, source, at, matched: targets.length, targets };
  }

  eventsStatus(): EventStatusView {
    this.sync();
    const subscriptions: Array<{ pattern: string; app: string }> = [];
    for (const app of this.apps.values()) {
      for (const pattern of app.operations?.events || []) {
        subscriptions.push({ pattern, app: app.name });
      }
    }
    subscriptions.sort((a, b) => a.pattern.localeCompare(b.pattern) || a.app.localeCompare(b.app));
    const store = this.readEventStore();
    return {
      subscriptions,
      pending: store.pending.map((item) => ({
        id: item.id,
        eventId: item.eventId,
        topic: item.topic,
        source: item.source,
        targetApp: item.targetAppName,
        handler: item.handler,
        failures: item.failures,
        due: new Date(item.due).toISOString(),
        ...(item.error ? { error: item.error } : {}),
      })),
      recent: store.recent,
    };
  }

  finishEventDelivery(
    deliveryId: string,
    update: (delivery: EventDelivery, store: EventStore) => void,
  ): void {
    const store = this.readEventStore();
    const index = store.pending.findIndex((item) => item.id === deliveryId);
    if (index === -1) return;
    const delivery = store.pending[index];
    update(delivery, store);
    this.writeEventStore(store);
  }

  async runEventDelivery(app: LocalAppState, delivery: EventDelivery): Promise<void> {
    const event: EventMeta = {
      id: delivery.eventId,
      topic: delivery.topic,
      source: delivery.source,
      at: delivery.at,
      depth: delivery.depth,
    };
    try {
      await this.call(app, "events", delivery.handler, delivery.payload, { event });
      this.finishEventDelivery(delivery.id, (current, store) => {
        store.pending = store.pending.filter((item) => item.id !== current.id);
        store.recent.unshift({
          eventId: current.eventId,
          topic: current.topic,
          source: current.source,
          targetApp: current.targetAppName,
          handler: current.handler,
          status: "delivered",
          at: current.at,
          finishedAt: new Date().toISOString(),
          attempts: current.failures + 1,
        });
      });
      this.log(app.id, `Event ${delivery.topic} (${delivery.handler}) delivered`);
    } catch (error) {
      const message = formatBuildError(error);
      this.finishEventDelivery(delivery.id, (current, store) => {
        const failures = current.failures + 1;
        if (failures >= MAX_EVENT_ATTEMPTS) {
          store.pending = store.pending.filter((item) => item.id !== current.id);
          store.recent.unshift({
            eventId: current.eventId,
            topic: current.topic,
            source: current.source,
            targetApp: current.targetAppName,
            handler: current.handler,
            status: "failed",
            at: current.at,
            finishedAt: new Date().toISOString(),
            attempts: failures,
            error: message,
          });
        } else {
          store.pending = store.pending.map((item) =>
            item.id === current.id
              ? {
                  ...item,
                  failures,
                  due: Date.now() + eventRetryDelay(failures),
                  error: message,
                }
              : item,
          );
        }
      });
      this.log(app.id, `Event ${delivery.topic} (${delivery.handler}) failed: ${message}`);
    }
  }

  startEventDelivery(app: LocalAppState, delivery: EventDelivery): void {
    const key = `${app.id}/${delivery.id}`;
    if (this.runningEvents.has(key)) return;
    const running = this.runEventDelivery(app, delivery).catch((error: unknown) => {
      this.log("daemon", `Event delivery update failed: ${formatBuildError(error)}`);
    });
    this.runningEvents.set(key, running);
    const clear = () => {
      if (this.runningEvents.get(key) === running) this.runningEvents.delete(key);
      if (!this.closed && this.apps.get(app.id) === app) this.pumpAppEvents(app);
    };
    running.then(clear, clear);
  }

  async tick(): Promise<void> {
    if (this.ticking || this.closed) return;
    this.ticking = true;
    try {
      this.sync();
      try {
        this.backups.tick(this.home, this.apps, (id, error) =>
          this.log(id, "Scheduled backup: " + error),
        );
      } catch (error) {
        this.log("daemon", "Scheduled backup: " + String(error));
      }
      const jobsFile = path.join(this.home, "jobs.json");
      // Entries are replaced, never mutated in place, so a shallow copy keeps
      // the shared snapshot intact.
      const state = { ...readShared<Record<string, JobRecord>>(jobsFile, {}) };
      let dirty = false;
      // Builds are independent per app — start them together so boot rebuilds
      // overlap instead of serializing on the save-to-serve path. Apps with a
      // debounced rebuild pending are left alone.
      for (const app of this.apps.values()) {
        if (!app.rebuild) {
          void this.build(app).then(
            () => undefined,
            (error: unknown) => {
              app.buildError = formatBuildError(error);
            },
          );
        }
      }
      for (const app of this.apps.values()) {
        for (const job of app.jobs || []) {
          const key = `${app.id}/${job.name}`;
          const old = state[key];
          const now = Date.now();
          const nextDue = now + job.everySeconds * 1000;
          if (!old) {
            state[key] = { due: nextDue };
            dirty = true;
            continue;
          }
          if (this.runningJobs.has(key)) continue;
          if (old.due > now) {
            if (!old.runId && old.due > nextDue) {
              state[key] = { ...old, due: nextDue };
              dirty = true;
            }
            continue;
          }
          const runId = old.runId || randomUUID();
          // Persist the occurrence before execution. An interrupted job retries
          // with the same runId after restart. External effects need idempotency.
          state[key] = { ...old, runId };
          write(jobsFile, state);
          this.startJob(app, job, key, runId);
        }
      }
      if (dirty) write(jobsFile, state);

      const eventStore = this.readEventStore();
      if (eventStore.pending.length) {
        const now = Date.now();
        let mutated = false;
        const kept: EventDelivery[] = [];
        const appsToPump = new Set<LocalAppState>();
        for (const delivery of eventStore.pending) {
          const app = this.apps.get(delivery.targetAppId);
          if (!app) {
            mutated = true;
            continue;
          }
          const handlerRemoved =
            Boolean(app.revision) &&
            !app.building &&
            !app.buildError &&
            !this.runningEvents.has(`${app.id}/${delivery.id}`) &&
            !app.operations?.events?.includes(delivery.handler);
          if (handlerRemoved) {
            mutated = true;
            eventStore.recent.unshift({
              eventId: delivery.eventId,
              topic: delivery.topic,
              source: delivery.source,
              targetApp: delivery.targetAppName,
              handler: delivery.handler,
              status: "dropped",
              at: delivery.at,
              finishedAt: new Date().toISOString(),
              attempts: delivery.failures,
              error: `Handler ${delivery.handler} was removed.`,
            });
            continue;
          }
          kept.push(delivery);
          if (
            delivery.due <= now &&
            !this.runningEvents.has(`${app.id}/${delivery.id}`) &&
            app.operations?.events?.includes(delivery.handler)
          ) {
            appsToPump.add(app);
          }
        }
        if (mutated) this.writeEventStore({ ...eventStore, pending: kept });
        for (const app of appsToPump) this.pumpAppEvents(app);
      }

      for (const app of this.apps.values()) {
        if (
          app.worker &&
          !app.warming &&
          !app.pending.size &&
          !this.hasRunningJob(app) &&
          !this.hasRunningEvent(app) &&
          Date.now() - app.lastUsed > this.idleMs
        ) {
          this.unload(app);
        }
      }
    } finally {
      this.ticking = false;
    }
  }

  async settleBuilds(): Promise<void> {
    await Promise.allSettled([...this.apps.values()].map((app) => app.building).filter(Boolean));
  }

  async settleEvents(): Promise<void> {
    while (this.runningEvents.size) {
      await Promise.allSettled([...this.runningEvents.values()]);
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    clearInterval(this.timer);
    for (const app of this.apps.values()) {
      app.watcher?.close();
      if (app.rebuild) clearTimeout(app.rebuild);
      this.unload(app);
    }
    await Promise.allSettled([...this.apps.values()].map((app) => app.building).filter(Boolean));
    await this.backups.running;
    await Promise.allSettled(this.pruning);
    await Promise.allSettled(this.runningJobs.values());
    await Promise.allSettled(this.runningEvents.values());
    await Promise.allSettled(this.terminations.values());
    while (this.ticking) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
}
