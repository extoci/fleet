import { createHash, randomBytes } from "node:crypto";
import type { IncomingMessage, OutgoingHttpHeaders } from "node:http";
import https from "node:https";
import net from "node:net";
import path from "node:path";
import tls from "node:tls";
import { operationKinds } from "./app-definition.ts";
import { sameSecret } from "./gate.ts";
import { proxyNameHeader, proxyOriginHeader, proxyTokenHeader } from "./proxy.ts";
import type { Runtime } from "./runtime.ts";
import {
  type FleetConfig,
  type HeadMetadata,
  headMetadata,
  proxyOwner,
  read,
  readAliases,
  readProxies,
  readShared,
  secret,
  validateName,
  withStateLock,
  write,
} from "./state.ts";

const JOIN_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

export function caFingerprint(pem: string): string {
  const body = pem
    .replace(/-----BEGIN CERTIFICATE-----/g, "")
    .replace(/-----END CERTIFICATE-----/g, "")
    .replace(/\s+/g, "");
  const digest = createHash("sha256")
    .update(Buffer.from(body, "base64"))
    .digest("hex")
    .toUpperCase()
    .slice(0, 16);
  return digest.match(/.{1,4}/g)?.join(":") || digest;
}

export function normalizeJoinCode(value: unknown): string {
  return String(value || "")
    .trim()
    .toUpperCase()
    .replace(/[\s-]+/g, "");
}

export function formatJoinCode(raw: string): string {
  const clean = normalizeJoinCode(raw);
  return clean.length === 8 ? `${clean.slice(0, 4)}-${clean.slice(4)}` : clean;
}

function generateJoinCode(): string {
  const bytes = randomBytes(8);
  let raw = "";
  for (let i = 0; i < 8; i++) {
    raw += JOIN_CODE_ALPHABET[bytes[i]! % JOIN_CODE_ALPHABET.length];
  }
  return formatJoinCode(raw);
}

function sanitizeHostname(value: unknown): string {
  const cleaned = String(value || "")
    .replace(/[^\x20-\x7e]+/g, "")
    .trim()
    .slice(0, 64);
  return cleaned || "another computer";
}

export interface PeerInvite {
  version: 2;
  address: string | undefined;
  port: number;
  ca: string;
  token: string;
  expires: number;
}

export interface PendingJoinView {
  code: string;
  hostname: string;
  address?: string;
  expires: number;
  status: "pending" | "approved" | "denied";
}

interface PendingJoinRecord extends PendingJoinView {
  pollToken: string;
  invite?: PeerInvite;
}

export interface PeerTarget {
  address: string;
  port: number;
  ca: string;
  token: string;
  route?: string;
}

export interface PeerAppRecord {
  id: string;
  name: string;
  revision: string | null;
  running: boolean;
  error: string | null;
  head: HeadMetadata;
  hasPublic: boolean;
  hasClient: boolean;
  hasCss: boolean;
  operations: Record<string, string[]>;
  dataVersion: number;
}

export interface PeerProxyRecord {
  name: string;
  up: boolean;
}

export interface PeerProxyView extends PeerProxyRecord {
  peer: string;
  online: boolean;
}

export interface PeerRecord extends PeerTarget {
  id: string;
  apps: PeerAppRecord[];
  /** Missing from computers on an older Fleet. */
  proxies?: PeerProxyRecord[];
  seen: number;
}

export interface PeerComputerView {
  id: string;
  address: string;
  port: number;
  online: boolean;
  seen: number;
  apps: Array<{
    id: string;
    name: string;
    revision: string | null;
    running: boolean;
    error: string | null;
  }>;
  proxies: PeerProxyRecord[];
}

export interface PeerAppView extends PeerAppRecord {
  peer: string;
  directory: string;
  online: boolean;
}

export function privateAddress(address: unknown): address is string {
  if (typeof address !== "string") return false;
  if (net.isIP(address) === 6) return /^fd7a:115c:a1e0:/i.test(address);
  if (net.isIP(address) !== 4) return false;
  const parts = address.split(".");
  return (
    parts.length === 4 &&
    parts.every((v) => /^\d{1,3}$/.test(v) && Number(v) <= 255) &&
    +parts[0] === 100 &&
    +parts[1] >= 64 &&
    +parts[1] <= 127
  );
}

// Reuse TLS connections between computers — a fresh handshake per call costs
// more than the call itself on a tailnet.
const agent = new https.Agent({ keepAlive: true, keepAliveMsecs: 30_000 });

export function peerRequest(
  target: PeerTarget,
  method: string,
  args: Record<string, unknown> = {},
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify({ method, args });
    const request = https.request(
      {
        host: target.address,
        port: target.port,
        servername: "gate.fleet",
        ca: target.ca,
        agent,
        path: target.route || "/node",
        method: "POST",
        headers: {
          Host: "gate.fleet",
          Authorization: `Bearer ${target.token}`,
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(data),
        },
      },
      (response: IncomingMessage) => {
        response.on("error", reject);
        if (
          method === "asset" &&
          args.publicPath &&
          response.headers["x-fleet-public-asset"] === "1"
        ) {
          resolve(response);
          return;
        }
        let size = 0;
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > 8_000_000) {
            request.destroy(new Error("Fleet peer response exceeds 8 MB."));
          } else {
            chunks.push(chunk);
          }
        });
        response.on("end", () => {
          try {
            const result = JSON.parse(Buffer.concat(chunks).toString()) as { error?: string };
            if (response.statusCode !== 200) {
              reject(new Error(result.error || "Fleet peer refused the request."));
            } else {
              resolve(result);
            }
          } catch (error) {
            reject(error);
          }
        });
      },
    );
    request.setTimeout(35_000, () =>
      request.destroy(new Error("The app computer is not reachable or its request timed out.")),
    );
    request.on("error", reject);
    request.end(data);
  });
}

/** GET requests can share the connections above. A lost body cannot be sent again. */
export const peerAgent = (method: string | undefined) =>
  method === "GET" || method === "HEAD" ? agent : false;

export const connectPeer = (options: {
  host: string;
  port: number;
  servername: string;
  ca: string;
}): tls.TLSSocket => tls.connect(options);

export class Peers {
  home: string;
  runtime: Runtime;
  allowLoopback: boolean;
  pending: Map<string, boolean>;
  changeListeners: Set<(app: PeerAppRecord) => void>;
  joinRequests: Map<string, PendingJoinRecord>;
  codeFailures: Map<string, number[]>;

  constructor(home: string, runtime: Runtime, { allowLoopback = false } = {}) {
    this.home = home;
    this.runtime = runtime;
    this.allowLoopback = allowLoopback;
    this.pending = new Map();
    this.changeListeners = new Set();
    this.joinRequests = new Map();
    this.codeFailures = new Map();
  }

  all(): PeerRecord[] {
    return readShared<PeerRecord[]>(path.join(this.home, "peers.json"), []);
  }

  // Called when an announcement carries a new build or new data for an app.
  onChange(listener: (app: PeerAppRecord) => void): () => void {
    this.changeListeners.add(listener);
    return () => {
      this.changeListeners.delete(listener);
    };
  }

  computers(): PeerComputerView[] {
    return this.all().map((peer) => ({
      id: peer.id,
      address: peer.address,
      port: peer.port,
      online: Date.now() - peer.seen < 15_000,
      seen: peer.seen,
      apps: peer.apps.map((app) => ({
        id: app.id,
        name: app.name,
        revision: app.revision,
        running: app.running,
        error: app.error,
      })),
      proxies: peer.proxies ?? [],
    }));
  }

  remove(id: string): boolean {
    return withStateLock(this.home, () => {
      const file = path.join(this.home, "peers.json");
      const peers = read<PeerRecord[]>(file, []);
      if (!peers.some((peer) => peer.id === id)) return false;
      write(
        file,
        peers.filter((peer) => peer.id !== id),
      );
      return true;
    });
  }

  list(): PeerAppView[] {
    return this.all().flatMap((peer) =>
      peer.apps.map((app) => ({
        ...app,
        hasClient: app.hasClient !== false,
        hasCss: app.hasClient === false ? false : app.hasCss !== false,
        peer: peer.id,
        directory: "(another Fleet computer)",
        online: Date.now() - peer.seen < 15_000,
      })),
    );
  }

  find(name: string): PeerAppView | undefined {
    return this.list().find((app) => app.name === name);
  }

  proxies(): PeerProxyView[] {
    return this.all().flatMap((peer) =>
      (peer.proxies ?? []).map((proxy) => ({
        ...proxy,
        peer: peer.id,
        online: Date.now() - peer.seen < 15_000,
      })),
    );
  }

  /** Where the gateway sends a browser's request for a service on another computer. */
  proxyRoute(proxy: PeerProxyView, headers: OutgoingHttpHeaders, publicOrigin: string) {
    const peer = this.all().find((p) => p.id === proxy.peer);
    if (!peer) throw new Error("The service's computer was removed.");
    return {
      options: {
        protocol: "https:",
        host: peer.address,
        port: peer.port,
        servername: "gate.fleet",
        ca: peer.ca,
      },
      headers: {
        ...headers,
        host: "gate.fleet",
        [proxyTokenHeader]: peer.token,
        [proxyNameHeader]: proxy.name,
        [proxyOriginHeader]: publicOrigin,
      } as OutgoingHttpHeaders,
    };
  }

  invite(config: Pick<FleetConfig, "addresses" | "httpsPort">, ca: string): PeerInvite {
    const token = secret();
    const expires = Date.now() + 600_000;
    withStateLock(this.home, () => {
      const file = path.join(this.home, "node-invites.json");
      const invites = read<Record<string, number>>(file, {});
      for (const [key, value] of Object.entries(invites)) {
        if (value < Date.now()) delete invites[key];
      }
      invites[createHash("sha256").update(token).digest("hex")] = expires;
      write(file, invites);
    });
    return {
      version: 2,
      address: config.addresses.find((a) => a.includes(".")),
      port: config.httpsPort,
      ca,
      token,
      expires,
    };
  }

  inviteCode(config: Pick<FleetConfig, "addresses" | "httpsPort">, ca: string) {
    const code = generateJoinCode();
    const clean = normalizeJoinCode(code);
    const expires = Date.now() + 600_000;
    withStateLock(this.home, () => {
      const file = path.join(this.home, "node-join-codes.json");
      const codes = read<Record<string, number>>(file, {});
      const now = Date.now();
      for (const [key, value] of Object.entries(codes)) {
        if (value < now) delete codes[key];
      }
      if (Object.keys(codes).length >= 20) {
        throw new Error("Too many unused join codes. Wait ten minutes.");
      }
      codes[createHash("sha256").update(clean).digest("hex")] = expires;
      write(file, codes);
    });
    return {
      code,
      expires,
      fingerprint: caFingerprint(ca),
      address: config.addresses.find((a) => a.includes(".")),
      port: config.httpsPort,
    };
  }

  redeemCode(
    code: unknown,
    config: Pick<FleetConfig, "addresses" | "httpsPort">,
    ca: string,
    remoteAddress = "unknown",
  ): PeerInvite | null {
    const now = Date.now();
    const recent = (this.codeFailures.get(remoteAddress) || []).filter((t) => now - t < 60_000);
    if (recent.length >= 5) return null;
    const clean = normalizeJoinCode(code);
    const matched = withStateLock(this.home, () => {
      const file = path.join(this.home, "node-join-codes.json");
      const codes = read<Record<string, number>>(file, {});
      let changed = false;
      for (const [key, value] of Object.entries(codes)) {
        if (value < now) {
          delete codes[key];
          changed = true;
        }
      }
      if (clean.length !== 8) {
        if (changed) write(file, codes);
        return false;
      }
      const key = createHash("sha256").update(clean).digest("hex");
      if (!codes[key] || codes[key] < now) {
        if (changed) write(file, codes);
        return false;
      }
      delete codes[key];
      write(file, codes);
      return true;
    });
    if (!matched) {
      this.codeFailures.set(remoteAddress, [...recent, now]);
      return null;
    }
    this.codeFailures.delete(remoteAddress);
    return this.invite(config, ca);
  }

  private pruneJoinRequests(): void {
    const now = Date.now();
    for (const [key, item] of this.joinRequests) {
      if (item.expires < now) this.joinRequests.delete(key);
    }
  }

  requestJoin(hostname: unknown, address?: string) {
    this.pruneJoinRequests();
    const cleanAddress = address ? address.replace(/^::ffff:/, "") : undefined;
    if (cleanAddress) {
      const fromSameSource = [...this.joinRequests.entries()].filter(
        ([, item]) => item.address === cleanAddress,
      );
      while (fromSameSource.length >= 3) {
        const oldest = fromSameSource.shift();
        if (oldest) this.joinRequests.delete(oldest[0]);
      }
    }
    if (this.joinRequests.size >= 20) {
      throw new Error("Too many pending join requests. Wait a few minutes.");
    }
    const code = generateJoinCode();
    const key = normalizeJoinCode(code);
    const pollToken = secret();
    const cleanHost = sanitizeHostname(hostname);
    const expires = Date.now() + 600_000;
    this.joinRequests.set(key, {
      code,
      hostname: cleanHost,
      address: cleanAddress,
      expires,
      status: "pending",
      pollToken,
    });
    return { code, pollToken, hostname: cleanHost, expires };
  }

  pendingJoins(): PendingJoinView[] {
    this.pruneJoinRequests();
    const list: PendingJoinView[] = [];
    for (const item of this.joinRequests.values()) {
      if (item.status !== "pending") continue;
      list.push({
        code: item.code,
        hostname: item.hostname,
        address: item.address,
        expires: item.expires,
        status: item.status,
      });
    }
    return list;
  }

  pendingJoin(code: unknown): PendingJoinView | null {
    this.pruneJoinRequests();
    const key = normalizeJoinCode(code);
    const item = this.joinRequests.get(key);
    if (!item) return null;
    return {
      code: item.code,
      hostname: item.hostname,
      address: item.address,
      expires: item.expires,
      status: item.status,
    };
  }

  approveJoin(
    code: unknown,
    config: Pick<FleetConfig, "addresses" | "httpsPort">,
    ca: string,
  ): { approved: true; code: string; hostname: string } | null {
    this.pruneJoinRequests();
    const key = normalizeJoinCode(code);
    const item = this.joinRequests.get(key);
    if (!item || item.status !== "pending") return null;
    item.status = "approved";
    item.invite = this.invite(config, ca);
    return { approved: true, code: item.code, hostname: item.hostname };
  }

  denyJoin(code: unknown): { denied: true; code: string; hostname: string } | null {
    this.pruneJoinRequests();
    const key = normalizeJoinCode(code);
    const item = this.joinRequests.get(key);
    if (!item || item.status !== "pending") return null;
    item.status = "denied";
    return { denied: true, code: item.code, hostname: item.hostname };
  }

  pollJoin(
    pollToken: unknown,
  ): { status: "pending" | "denied" | "expired" } | { status: "approved"; invite: PeerInvite } {
    this.pruneJoinRequests();
    if (typeof pollToken !== "string" || pollToken.length < 32) return { status: "expired" };
    for (const [key, item] of this.joinRequests) {
      if (sameSecret(pollToken, item.pollToken)) {
        if (item.status === "approved" && item.invite) {
          this.joinRequests.delete(key);
          return { status: "approved", invite: item.invite };
        }
        if (item.status === "denied") {
          this.joinRequests.delete(key);
          return { status: "denied" };
        }
        return { status: "pending" };
      }
    }
    return { status: "expired" };
  }

  async announce(token: string | undefined, info: Record<string, unknown>) {
    if (
      !info ||
      (!privateAddress(info.address) && !(this.allowLoopback && info.address === "127.0.0.1"))
    ) {
      throw new Error("A Fleet app computer must use a Tailscale address.");
    }
    if (
      typeof info.id !== "string" ||
      !/^[0-9a-f-]{36}$/i.test(info.id) ||
      typeof info.port !== "number" ||
      !Number.isInteger(info.port) ||
      info.port < 1024 ||
      info.port > 65535 ||
      typeof info.ca !== "string" ||
      info.ca.length > 10000 ||
      typeof info.token !== "string" ||
      info.token.length < 32
    ) {
      throw new Error("Invalid Fleet computer registration.");
    }
    if (!Array.isArray(info.apps) || info.apps.length > 256) {
      throw new Error("Invalid app registry.");
    }
    const peerId = info.id;
    const peerAddress = info.address as string;
    const peerPort = info.port;
    const peerCa = info.ca;
    const peerToken = info.token;
    const peers = this.all();
    const old = peers.find((p) => p.id === peerId);
    let inviteKey: string | undefined;
    if (old) {
      const sameIdentity =
        sameSecret(token, old.token) && peerCa === old.ca && sameSecret(peerToken, old.token);
      if (!sameIdentity) {
        const candidateKey = createHash("sha256")
          .update(token || "")
          .digest("hex");
        const invites = read<Record<string, number>>(path.join(this.home, "node-invites.json"), {});
        if (!invites[candidateKey] || invites[candidateKey] < Date.now()) {
          throw new Error("Fleet computer identity changed. Remove it and enroll again.");
        }
        if (this.pending.has(candidateKey)) {
          throw new Error("This invitation is already in use.");
        }
        inviteKey = candidateKey;
        this.pending.set(inviteKey, true);
      }
    } else {
      inviteKey = createHash("sha256")
        .update(token || "")
        .digest("hex");
      const invites = read<Record<string, number>>(path.join(this.home, "node-invites.json"), {});
      if (!invites[inviteKey] || invites[inviteKey] < Date.now()) {
        throw new Error("The computer invitation is invalid or expired.");
      }
      if (this.pending.has(inviteKey)) {
        throw new Error("This invitation is already in use.");
      }
      this.pending.set(inviteKey, true);
    }
    try {
      const apps: PeerAppRecord[] = (info.apps as Array<Record<string, unknown>>).map((a) => ({
        id: String(a.id || ""),
        name: validateName(String(a.name || "")),
        revision: typeof a.revision === "string" ? a.revision : null,
        running: Boolean(a.running),
        error: typeof a.error === "string" ? a.error : null,
        head: headMetadata(a.head),
        hasPublic: a.hasPublic === true,
        hasClient: a.hasClient !== false,
        hasCss: a.hasClient === false ? false : a.hasCss !== false,
        operations: Object.fromEntries(
          operationKinds
            .filter((kind) =>
              Array.isArray((a.operations as Record<string, unknown> | undefined)?.[kind]),
            )
            .map((kind) => [
              kind,
              ((a.operations as Record<string, unknown[]>)[kind] || []).filter(
                (name): name is string => typeof name === "string",
              ),
            ]),
        ),
        dataVersion:
          typeof a.dataVersion === "number" && Number.isFinite(a.dataVersion)
            ? Math.max(0, Math.floor(a.dataVersion))
            : 0,
      }));
      const occupied = new Set([
        ...this.runtime.list().map((a) => a.name),
        ...peers.filter((p) => p.id !== peerId).flatMap((p) => p.apps.map((a) => a.name)),
        ...readAliases(this.home).map((alias) => alias.name),
        ...readProxies(this.home).map((proxy) => proxy.name),
      ]);
      for (const app of apps) {
        if (occupied.has(app.name)) {
          throw new Error(`The name ${app.name} is already in use in Fleet.`);
        }
        occupied.add(app.name);
      }
      const target: PeerTarget = {
        address: peerAddress,
        port: peerPort,
        ca: peerCa,
        token: peerToken,
      };
      await peerRequest(target, "probe");
      const announced = (Array.isArray(info.proxies) ? info.proxies.slice(0, 256) : []).map(
        (proxy: Record<string, unknown>) => ({
          name: validateName(String(proxy?.name || "")),
          up: proxy?.up === true,
        }),
      );
      const refusedProxies: string[] = [];
      withStateLock(this.home, () => {
        const latest = read<PeerRecord[]>(path.join(this.home, "peers.json"), []);
        const namesFile = path.join(this.home, "names.json");
        const names = read<Record<string, string>>(namesFile, {});
        const occupiedNow = new Set([
          ...this.runtime.list().map((a) => a.name),
          ...latest.filter((p) => p.id !== peerId).flatMap((p) => p.apps.map((a) => a.name)),
          ...readAliases(this.home).map((alias) => alias.name),
          ...readProxies(this.home).map((proxy) => proxy.name),
          ...latest
            .filter((p) => p.id !== peerId)
            .flatMap((p) => (p.proxies ?? []).map((proxy) => proxy.name)),
        ]);
        for (const app of apps) {
          if (
            !/^[0-9a-f-]{36}$/i.test(app.id) ||
            occupiedNow.has(app.name) ||
            (names[app.name] && names[app.name] !== app.id)
          ) {
            throw new Error(`The name ${app.name} is unavailable. Choose another app name.`);
          }
          names[app.name] = app.id;
          occupiedNow.add(app.name);
        }
        // One taken name must not take the computer's apps offline with it.
        const proxies = announced.filter(({ name }) => {
          if (occupiedNow.has(name) || (names[name] && names[name] !== proxyOwner)) {
            refusedProxies.push(name);
            return false;
          }
          occupiedNow.add(name);
          names[name] = proxyOwner;
          return true;
        });
        write(namesFile, names);
        write(path.join(this.home, "peers.json"), [
          ...latest.filter((p) => p.id !== peerId),
          { id: peerId, ...target, apps, proxies, seen: Date.now() },
        ]);
      });
      if (inviteKey) {
        const invites = read<Record<string, number>>(path.join(this.home, "node-invites.json"), {});
        delete invites[inviteKey];
        write(path.join(this.home, "node-invites.json"), invites);
      }
      for (const app of apps) {
        const previous = old?.apps.find((item) => item.id === app.id);
        if (
          previous &&
          (previous.dataVersion !== app.dataVersion || previous.revision !== app.revision)
        ) {
          for (const listener of this.changeListeners) listener(app);
        }
      }
      return { registered: true, refusedProxies };
    } finally {
      if (inviteKey) this.pending.delete(inviteKey);
    }
  }

  verifyPeer(token: string | undefined, peerId: string | undefined): PeerRecord | undefined {
    if (!token || !peerId) return undefined;
    const peer = this.all().find((p) => p.id === peerId);
    if (!peer || !sameSecret(token, peer.token)) return undefined;
    return peer;
  }

  async call(app: PeerAppView, method: string, args: Record<string, unknown> = {}) {
    const peer = this.all().find((p) => p.id === app.peer);
    if (!peer) throw new Error("The app computer was removed.");
    return peerRequest(peer, method, { ...args, app: app.name });
  }
}
