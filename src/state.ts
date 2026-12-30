import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface JobSpec {
  name: string;
  everySeconds: number;
}

export interface HeadMetadata {
  title?: string;
  themeColor?: string;
  icon?: string;
  manifest?: string;
}

export interface AppManifest extends HeadMetadata {
  version: 2;
  id: string;
  name: string;
  jobs?: JobSpec[];
  doctorQuery?: string;
}

export interface RegisteredApp extends AppManifest {
  directory: string;
}

export interface FleetAlias {
  name: string;
  target: string;
}

export interface FleetProxy {
  name: string;
  /** The service's origin, without a trailing slash. */
  target: string;
}

export interface GatewayConfig {
  address: string;
  port: number;
  ca: string;
  joinToken?: string;
}

export interface FleetConfig {
  version: 2;
  addresses: string[];
  dnsName?: string;
  userId?: number;
  httpsPort: number;
  dnsPort: number;
  adminPort: number;
  adminToken: string;
  mode?: "node";
  nodeId?: string;
  nodeToken?: string;
  nodePort?: number;
  gateway?: GatewayConfig;
}

export interface RunningInfo {
  version?: string;
  pid: number;
  httpsPort: number;
  adminPort: number;
  setupPath: string;
  started: string;
}

export const root = (): string =>
  process.env.FLEET_V2_HOME || process.env.FLEET_HOME || path.join(os.homedir(), ".fleet", "v2");

export const read = <T>(file: string, fallback: T): T => {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return fallback;
    throw error;
  }
};

const readCache = new Map<string, { stamp: string; value: unknown }>();

// Skip the file read and parse while the inode, mtime, and size are unchanged.
// The return value is shared. Copy it before making changes.
export function readShared<T>(file: string, fallback: T): T {
  const stat = fs.statSync(file, { bigint: true, throwIfNoEntry: false });
  if (!stat?.isFile()) {
    readCache.delete(file);
    return fallback;
  }
  const stamp = `${stat.ino}:${stat.mtimeNs}:${stat.size}`;
  const cached = readCache.get(file);
  if (cached?.stamp === stamp) return cached.value as T;
  const value = JSON.parse(fs.readFileSync(file, "utf8")) as T;
  if (readCache.size > 256) readCache.clear();
  readCache.set(file, { stamp, value });
  return value;
}

export function write(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(
      temp,
      typeof value === "string" || ArrayBuffer.isView(value)
        ? (value as string | NodeJS.ArrayBufferView)
        : JSON.stringify(value, null, 2),
      { mode: 0o600, flag: "wx" },
    );
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

export function configuration(home = root()): FleetConfig | null {
  return read<FleetConfig | null>(path.join(home, "config.json"), null);
}

export function validateName(name: string): string {
  if (
    !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(name) ||
    ["gate", "setup", "trust-check", "www"].includes(name)
  ) {
    throw new Error(
      "Use a name with lowercase letters, digits, and interior hyphens. gate, setup, trust-check, and www are reserved.",
    );
  }
  return name;
}

export function manifest(directory: string): AppManifest {
  const app = read<AppManifest | null>(path.join(directory, "fleet.json"), null);
  if (!app || app.version !== 2) {
    throw new Error(`No Fleet app in ${directory}. Run fleet init.`);
  }
  validateName(app.name);
  if (!/^[0-9a-f-]{36}$/i.test(app.id)) {
    throw new Error("Invalid app ID in fleet.json.");
  }
  if (
    app.jobs &&
    (!Array.isArray(app.jobs) ||
      app.jobs.some(
        (j) =>
          !/^[a-zA-Z][\w-]{0,63}$/.test(j.name) ||
          !Number.isInteger(j.everySeconds) ||
          j.everySeconds < 5,
      ))
  ) {
    throw new Error("Each job needs a name and an everySeconds interval of at least 5.");
  }
  if (
    app.doctorQuery !== undefined &&
    (typeof app.doctorQuery !== "string" || !/^[a-zA-Z][\w-]{0,63}$/.test(app.doctorQuery))
  ) {
    throw new Error("doctorQuery must name a query.");
  }
  return app;
}

export function headMetadata(value: unknown): HeadMetadata {
  const source = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
  return Object.fromEntries(
    (["title", "themeColor", "icon", "manifest"] as const)
      .filter((key) => typeof source[key] === "string")
      .map((key) => [key, source[key] as string]),
  );
}

export function register(home: string, directory: string): AppManifest {
  return withStateLock(home, () => registerUnlocked(home, directory));
}

export function readAliases(home: string, { shared = false } = {}): FleetAlias[] {
  const file = path.join(home, "aliases.json");
  return shared ? readShared<FleetAlias[]>(file, []) : read<FleetAlias[]>(file, []);
}

export function registerAlias(home: string, name: string, destination: string): FleetAlias {
  validateName(name);
  const target = /^https?:\/\//i.test(destination) ? URL.parse(destination) : null;
  if (!target || target.username || target.password) {
    throw new Error("Use a full HTTP or HTTPS URL without credentials.");
  }
  if (target.hostname.replace(/\.$/, "") === `${name}.fleet`) {
    throw new Error("An alias cannot redirect to itself.");
  }
  return withStateLock(home, () => {
    const names = read<Record<string, string>>(path.join(home, "names.json"), {});
    const apps = read<RegisteredApp[]>(path.join(home, "apps.json"), []);
    if (readProxies(home).some((proxy) => proxy.name === name) || peerProxyNames(home).has(name)) {
      throw new Error(`${name} is a proxied service. Run fleet unregister ${name} first.`);
    }
    // A redirect runs nothing on the name's origin, so it may follow a removed proxy.
    if (
      (Object.hasOwn(names, name) && names[name] !== proxyOwner) ||
      apps.some((app) => app.name === name) ||
      peerAppNames(home).has(name)
    ) {
      throw new Error(`${name} belongs to a Fleet app. Choose another alias name.`);
    }
    const alias = { name, target: target.href };
    const aliases = readAliases(home);
    const index = aliases.findIndex((entry) => entry.name === name);
    if (index === -1) aliases.push(alias);
    else aliases[index] = alias;
    write(path.join(home, "aliases.json"), aliases);
    return alias;
  });
}

interface PeerNames {
  apps: Array<{ name: string }>;
  proxies?: Array<{ name: string }>;
}

const readPeerNames = (home: string) => read<PeerNames[]>(path.join(home, "peers.json"), []);
const peerAppNames = (home: string) =>
  new Set(readPeerNames(home).flatMap((peer) => peer.apps.map((app) => app.name)));
const peerProxyNames = (home: string) =>
  new Set(readPeerNames(home).flatMap((peer) => (peer.proxies ?? []).map((proxy) => proxy.name)));

// Marks a name in names.json as used by a proxy. An app cannot take the name
// later, because the service's cookies and service workers stay in browsers.
export const proxyOwner = "proxy";

export function readProxies(home: string, { shared = false } = {}): FleetProxy[] {
  const file = path.join(home, "proxies.json");
  return shared ? readShared<FleetProxy[]>(file, []) : read<FleetProxy[]>(file, []);
}

/** Accepts a port, host:port, or an http(s) origin. */
export function proxyTarget(destination: string): string {
  const text = /^\d+$/.test(destination) ? `localhost:${destination}` : destination;
  const url = URL.parse(/^[a-z][a-z\d+.-]*:\/\//i.test(text) ? text : `http://${text}`);
  if (
    !url ||
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.port === "0"
  ) {
    throw new Error("Use a port, HOST:PORT, or an http:// or https:// address.");
  }
  if (url.pathname !== "/" || url.search || url.hash) {
    throw new Error("Leave out the path. Fleet serves the whole service at its own name.");
  }
  if (/\.fleet\.?$/.test(url.hostname)) {
    throw new Error("A proxy cannot point at a .fleet name. Use the service's own address.");
  }
  return url.origin;
}

export function registerProxy(
  home: string,
  name: string,
  destination: string,
): FleetProxy & { previous?: string } {
  validateName(name);
  const target = proxyTarget(destination);
  return withStateLock(home, () => {
    if (readAliases(home).some((alias) => alias.name === name)) {
      throw new Error(`${name} is a Fleet alias. Run fleet unregister ${name} first.`);
    }
    const namesFile = path.join(home, "names.json");
    const names = read<Record<string, string>>(namesFile, {});
    if ((names[name] && names[name] !== proxyOwner) || peerAppNames(home).has(name)) {
      throw new Error(`${name} belongs to a Fleet app. Choose another name.`);
    }
    if (peerProxyNames(home).has(name)) {
      throw new Error(`${name} is a service on another Fleet computer. Choose another name.`);
    }
    const proxies = readProxies(home);
    const previous = proxies.find((proxy) => proxy.name === name)?.target;
    names[name] = proxyOwner;
    write(namesFile, names);
    write(path.join(home, "proxies.json"), [
      ...proxies.filter((proxy) => proxy.name !== name),
      { name, target },
    ]);
    return { name, target, previous };
  });
}

/** Undoes a registration that the gateway refused. */
export function revertProxy(home: string, name: string, previous?: string): void {
  withStateLock(home, () => {
    const others = readProxies(home).filter((proxy) => proxy.name !== name);
    write(
      path.join(home, "proxies.json"),
      previous ? [...others, { name, target: previous }] : others,
    );
    if (previous) return;
    const namesFile = path.join(home, "names.json");
    const names = read<Record<string, string>>(namesFile, {});
    delete names[name];
    write(namesFile, names);
  });
}

export function unregister(home: string, name: string): "app" | "alias" | "proxy" {
  return withStateLock(home, () => {
    const file = path.join(home, "apps.json");
    const apps = read<RegisteredApp[]>(file, []);
    if (apps.some((app) => app.name === name)) {
      write(
        file,
        apps.filter((app) => app.name !== name),
      );
      return "app";
    }
    const proxies = readProxies(home);
    if (proxies.some((proxy) => proxy.name === name)) {
      write(
        path.join(home, "proxies.json"),
        proxies.filter((proxy) => proxy.name !== name),
      );
      return "proxy";
    }
    const aliases = readAliases(home);
    const remaining = aliases.filter((alias) => alias.name !== name);
    if (remaining.length === aliases.length) {
      if (peerProxyNames(home).has(name)) {
        throw new Error(`Run fleet unregister ${name} on the computer that hosts the service.`);
      }
      throw new Error("Unknown app, service, or alias.");
    }
    write(path.join(home, "aliases.json"), remaining);
    return "alias";
  });
}

export function withStateLock<T>(home: string, operation: () => T): T {
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  const lock = path.join(home, "registry.lock");
  const deadline = Date.now() + 5000;
  while (true) {
    try {
      fs.mkdirSync(lock);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const owner = read<number | null>(path.join(lock, "pid.json"), null);
      if (owner) {
        try {
          process.kill(owner, 0);
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code === "ESRCH") {
            fs.rmSync(lock, { recursive: true, force: true });
            continue;
          }
        }
      }
      if (Date.now() >= deadline) {
        throw new Error("Another Fleet command is updating the registry. Retry shortly.", {
          cause: error,
        });
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
  }
  try {
    write(path.join(lock, "pid.json"), process.pid);
    return operation();
  } finally {
    fs.rmSync(lock, { recursive: true, force: true });
  }
}

function registerUnlocked(home: string, directory: string): AppManifest {
  directory = fs.realpathSync(directory);
  const app = manifest(directory);
  if (readAliases(home).some((alias) => alias.name === app.name)) {
    throw new Error(`${app.name} is a Fleet alias. Choose another app name.`);
  }
  if (
    readProxies(home).some((proxy) => proxy.name === app.name) ||
    peerProxyNames(home).has(app.name)
  ) {
    throw new Error(`${app.name} is a proxied service. Choose another app name.`);
  }
  const file = path.join(home, "apps.json");
  const apps = read<RegisteredApp[]>(file, []);
  if (peerAppNames(home).has(app.name)) {
    throw new Error(`${app.name} is registered on another Fleet computer.`);
  }
  const namesFile = path.join(home, "names.json");
  const names = read<Record<string, string>>(namesFile, {});
  if (names[app.name] && names[app.name] !== app.id) {
    throw new Error(
      `${app.name} belongs to a previous app. Choose a new name to keep browser data separate.`,
    );
  }
  const conflict = apps.find(
    (a) => (a.name === app.name || a.id === app.id) && a.directory !== directory,
  );
  if (conflict) {
    throw new Error(`${app.name} is already registered from ${conflict.directory}.`);
  }
  const next = apps.filter((a) => a.directory !== directory);
  next.push({ ...app, directory });
  names[app.name] = app.id;
  write(namesFile, names);
  write(file, next);
  return app;
}

export function hostname(authority = ""): string {
  // Only ASCII DNS names are valid app authorities. Never accept credentials,
  // URLs, duplicate authorities, or an arbitrary destination.
  const match = /^([a-z0-9.-]+)(?::([0-9]{1,5}))?$/i.exec(authority);
  return match ? match[1].toLowerCase().replace(/\.$/, "") : "";
}

export const secret = (): string => randomBytes(32).toString("base64url");

export function acquire(home: string): () => void {
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  const lock = path.join(home, "daemon.lock");
  try {
    fs.mkdirSync(lock);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const pid = read<number | null>(path.join(lock, "pid.json"), null);
    try {
      if (pid) {
        process.kill(pid, 0);
        throw new Error("Fleet is already running.", { cause: error });
      }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ESRCH") throw e;
    }
    if (!pid) {
      throw new Error(
        "Fleet has an incomplete daemon lock. Check for a running daemon before removing it.",
        { cause: error },
      );
    }
    fs.rmSync(lock, { recursive: true });
    fs.mkdirSync(lock);
  }
  write(path.join(lock, "pid.json"), process.pid);
  return () => fs.rmSync(lock, { recursive: true, force: true });
}
