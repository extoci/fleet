import { spawn } from "node:child_process";
import dns from "node:dns/promises";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import { caFingerprint, normalizeJoinCode, privateAddress } from "./peers.ts";
import { tailscale } from "./platform.ts";

export interface ValidatedInvite {
  version: 2;
  address: string;
  port: number;
  ca: string;
  token: string;
  expires: number;
}

export interface DiscoveredGateway {
  address: string;
  port: number;
  ca: string;
  fingerprint: string;
  hostName?: string;
  dnsName?: string;
}

export interface TailscalePeerInfo {
  address: string;
  hostName?: string;
  dnsName?: string;
}

export interface PendingApprovalInfo {
  code: string;
  approveUrl: string;
  fingerprint: string;
  address: string;
  port: number;
  hostname: string;
  expires: number;
}

export function validateInvite(
  invite: unknown,
  { allowLoopback = false }: { allowLoopback?: boolean } = {},
): ValidatedInvite {
  const candidate = invite as Partial<ValidatedInvite> | null;
  if (
    !candidate ||
    candidate.version !== 2 ||
    (!privateAddress(candidate.address) && !(allowLoopback && candidate.address === "127.0.0.1")) ||
    !candidate.expires ||
    candidate.expires <= Date.now() ||
    typeof candidate.ca !== "string" ||
    !candidate.ca.startsWith("-----BEGIN CERTIFICATE-----") ||
    typeof candidate.port !== "number" ||
    !Number.isInteger(candidate.port) ||
    candidate.port < 1 ||
    candidate.port > 65535 ||
    typeof candidate.token !== "string" ||
    candidate.token.length < 32
  ) {
    throw new Error("Invalid or expired Fleet computer invitation.");
  }
  return candidate as ValidatedInvite;
}

export function isJoinCode(value: string): boolean {
  const clean = normalizeJoinCode(value);
  return /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{8}$/.test(clean);
}

export function parseHostTarget(input: string, defaultPort = 443): { host: string; port: number } {
  const trimmed = input.trim();
  if (/^https?:\/\//i.test(trimmed)) {
    const parsed = new URL(trimmed);
    return {
      host: parsed.hostname,
      port: parsed.port ? Number(parsed.port) : defaultPort,
    };
  }
  const match = trimmed.match(/^([^:]+):(\d+)$/);
  if (match) {
    return { host: match[1]!, port: Number(match[2]!) };
  }
  return { host: trimmed, port: defaultPort };
}

function fetchJoinInfo(
  address: string,
  port: number,
  options: { timeoutMs: number; ca?: string },
): Promise<{
  version?: number;
  address?: string;
  port?: number;
  ca?: string;
  fingerprint?: string;
} | null> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (
      value: {
        version?: number;
        address?: string;
        port?: number;
        ca?: string;
        fingerprint?: string;
      } | null,
    ) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      resolve(value);
    };
    const request = https.request(
      {
        host: address,
        port,
        servername: "gate.fleet",
        ...(options.ca
          ? { ca: options.ca, rejectUnauthorized: true }
          : { rejectUnauthorized: false }),
        path: "/__fleet/join/info",
        method: "GET",
        headers: { Host: "gate.fleet" },
      },
      (response) => {
        if (response.statusCode !== 200) {
          request.destroy();
          finish(null);
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        response.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > 64_000) {
            request.destroy();
            finish(null);
          } else {
            chunks.push(chunk);
          }
        });
        response.on("end", () => {
          try {
            finish(JSON.parse(Buffer.concat(chunks).toString()));
          } catch {
            finish(null);
          }
        });
        response.on("error", () => finish(null));
      },
    );
    const deadline = setTimeout(() => {
      request.destroy();
      finish(null);
    }, options.timeoutMs);
    request.on("error", () => finish(null));
    request.end();
  });
}

export async function probeGateway(
  address: string,
  port = 443,
  options: {
    timeoutMs?: number;
    allowLoopback?: boolean;
    hostName?: string;
    dnsName?: string;
  } = {},
): Promise<DiscoveredGateway | null> {
  const timeoutMs = options.timeoutMs ?? 2_500;
  const initial = await fetchJoinInfo(address, port, { timeoutMs });
  if (
    !initial ||
    initial.version !== 2 ||
    typeof initial.ca !== "string" ||
    !initial.ca.startsWith("-----BEGIN CERTIFICATE-----")
  ) {
    return null;
  }
  const fingerprint = caFingerprint(initial.ca);
  if (initial.fingerprint && initial.fingerprint !== fingerprint) return null;

  // Verify the server's TLS certificate chains cleanly to the returned CA.
  const verified = await fetchJoinInfo(address, port, { timeoutMs, ca: initial.ca });
  if (!verified || verified.ca !== initial.ca) return null;

  return {
    address,
    port: typeof initial.port === "number" ? initial.port : port,
    ca: initial.ca,
    fingerprint,
    hostName: options.hostName,
    dnsName: options.dnsName,
  };
}

export function listTailscalePeers(): TailscalePeerInfo[] {
  try {
    const state = JSON.parse(tailscale(["status", "--json"])) as {
      Peer?: Record<
        string,
        {
          Online?: boolean;
          TailscaleIPs?: string[];
          HostName?: string;
          DNSName?: string;
        }
      >;
    };
    const peers: TailscalePeerInfo[] = [];
    for (const peer of Object.values(state.Peer || {})) {
      if (peer.Online === false) continue;
      const ipv4 = (peer.TailscaleIPs || []).find((ip) => privateAddress(ip) && ip.includes("."));
      if (!ipv4) continue;
      peers.push({
        address: ipv4,
        hostName: peer.HostName || undefined,
        dnsName: peer.DNSName ? peer.DNSName.replace(/\.$/, "") : undefined,
      });
    }
    return peers;
  } catch {
    return [];
  }
}

export async function discoverGateway(
  options: {
    host?: string;
    port?: number;
    allowLoopback?: boolean;
    lookup?: (hostname: string) => Promise<string | null>;
    tailscalePeers?: () => TailscalePeerInfo[];
    probe?: (
      address: string,
      port: number,
      meta?: { hostName?: string; dnsName?: string },
    ) => Promise<DiscoveredGateway | null>;
  } = {},
): Promise<DiscoveredGateway> {
  const defaultPort = options.port ?? 443;
  const allowLoopback = options.allowLoopback === true;
  const lookup =
    options.lookup ??
    (async (host: string) => {
      try {
        const result = await dns.lookup(host, { family: 4 });
        return result.address;
      } catch {
        return null;
      }
    });
  const probe =
    options.probe ??
    ((address: string, port: number, meta?: { hostName?: string; dnsName?: string }) =>
      probeGateway(address, port, { allowLoopback, ...meta }));

  if (options.host) {
    const target = parseHostTarget(options.host, defaultPort);
    const resolved = net.isIP(target.host) ? target.host : await lookup(target.host);
    if (!resolved) {
      throw new Error(`Could not resolve gateway host "${target.host}".`);
    }
    if (!privateAddress(resolved) && !(allowLoopback && resolved === "127.0.0.1")) {
      throw new Error("A Fleet gateway must use a Tailscale address.");
    }
    const found = await probe(resolved, target.port, {
      hostName: net.isIP(target.host) ? undefined : target.host,
    });
    if (!found) {
      throw new Error(
        `No Fleet gateway responded at ${resolved}:${target.port}. Check that Fleet is running there.`,
      );
    }
    return found;
  }

  // 1. Try gate.fleet DNS first (instant when Tailscale split DNS is active).
  const dnsAddress = await lookup("gate.fleet");
  if (dnsAddress && (privateAddress(dnsAddress) || (allowLoopback && dnsAddress === "127.0.0.1"))) {
    const found = await probe(dnsAddress, defaultPort);
    if (found) return found;
  }

  // 2. Fallback: scan online Tailscale peers concurrently.
  const peers = (options.tailscalePeers ?? listTailscalePeers)();
  if (peers.length) {
    const results = await Promise.all(
      peers.map((peer) =>
        probe(peer.address, defaultPort, { hostName: peer.hostName, dnsName: peer.dnsName }),
      ),
    );
    const gateways = results.filter((item): item is DiscoveredGateway => item !== null);
    if (gateways.length === 1) return gateways[0]!;
    if (gateways.length > 1) {
      const list = gateways
        .map((g) => (g.hostName ? `${g.hostName} (${g.address})` : g.address))
        .join(", ");
      throw new Error(
        `Found multiple Fleet gateways on your tailnet: ${list}. Pass --host ADDRESS to choose one.`,
      );
    }
  }

  throw new Error(
    "Could not find a Fleet gateway on your tailnet. Make sure your gateway computer is awake and running Fleet, or pass --host ADDRESS.",
  );
}

export function pinnedGatewayRequest<T = unknown>(
  gateway: Pick<DiscoveredGateway, "address" | "port" | "ca">,
  route: string,
  payload: Record<string, unknown>,
  timeoutMs = 15_000,
): Promise<T> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (err?: Error, value?: T) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      if (err) reject(err);
      else resolve(value!);
    };
    const data = JSON.stringify(payload);
    const request = https.request(
      {
        host: gateway.address,
        port: gateway.port,
        servername: "gate.fleet",
        ca: gateway.ca,
        rejectUnauthorized: true,
        path: route,
        method: "POST",
        headers: {
          Host: "gate.fleet",
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(data),
        },
      },
      (response) => {
        const chunks: Buffer[] = [];
        let size = 0;
        response.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > 1_000_000) {
            const err = new Error("Gateway response exceeded limit.");
            request.destroy(err);
            finish(err);
          } else {
            chunks.push(chunk);
          }
        });
        response.on("end", () => {
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString()) as { error?: string } & T;
            if (response.statusCode !== 200) {
              finish(new Error(parsed.error || "Fleet gateway rejected the request."));
            } else {
              finish(undefined, parsed);
            }
          } catch (error) {
            finish(error instanceof Error ? error : new Error(String(error)));
          }
        });
        response.on("error", (error) => finish(error));
      },
    );
    const deadline = setTimeout(() => {
      const err = new Error("Timed out waiting for the Fleet gateway.");
      request.destroy(err);
      finish(err);
    }, timeoutMs);
    request.on("error", (error) => finish(error));
    request.end(data);
  });
}

function assertMatchesPinnedGateway(
  invite: ValidatedInvite,
  gateway: Pick<DiscoveredGateway, "address" | "port" | "ca">,
): ValidatedInvite {
  if (invite.ca !== gateway.ca) {
    throw new Error("Gateway invitation CA does not match the pinned gateway certificate.");
  }
  if (invite.address !== gateway.address || invite.port !== gateway.port) {
    throw new Error("Gateway invitation address does not match the discovered gateway.");
  }
  return invite;
}

export async function redeemJoinCode(
  gateway: Pick<DiscoveredGateway, "address" | "port" | "ca">,
  code: string,
  options: { allowLoopback?: boolean } = {},
): Promise<ValidatedInvite> {
  const invite = await pinnedGatewayRequest<unknown>(gateway, "/__fleet/join/redeem", { code });
  return assertMatchesPinnedGateway(validateInvite(invite, options), gateway);
}

export async function requestApprovalJoin(
  gateway: Pick<DiscoveredGateway, "address" | "port" | "ca" | "fingerprint">,
  options: {
    hostname?: string;
    pollIntervalMs?: number;
    timeoutMs?: number;
    allowLoopback?: boolean;
    onPending?: (info: PendingApprovalInfo) => void;
  } = {},
): Promise<ValidatedInvite> {
  const hostLabel = options.hostname || os.hostname();
  const created = await pinnedGatewayRequest<{
    code: string;
    pollToken: string;
    hostname: string;
    expires: number;
    approveUrl: string;
  }>(gateway, "/__fleet/join/request", { hostname: hostLabel });

  // Always compute the displayed fingerprint locally from the pinned CA.
  const pinnedFingerprint = caFingerprint(gateway.ca);
  options.onPending?.({
    code: created.code,
    approveUrl: created.approveUrl,
    fingerprint: pinnedFingerprint,
    address: gateway.address,
    port: gateway.port,
    hostname: created.hostname,
    expires: created.expires,
  });

  const pollIntervalMs = options.pollIntervalMs ?? 1_500;
  const deadline = Date.now() + (options.timeoutMs ?? 600_000);
  while (Date.now() < deadline) {
    const result = await pinnedGatewayRequest<
      { status: "pending" | "denied" | "expired" } | { status: "approved"; invite: unknown }
    >(gateway, "/__fleet/join/poll", { pollToken: created.pollToken });
    if (result.status === "approved") {
      return assertMatchesPinnedGateway(
        validateInvite(result.invite, { allowLoopback: options.allowLoopback }),
        gateway,
      );
    }
    if (result.status === "denied") {
      throw new Error("The join request was denied on the gateway.");
    }
    if (result.status === "expired") {
      throw new Error("The join request expired. Run fleet join again.");
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await new Promise((r) => setTimeout(r, Math.min(pollIntervalMs, remaining)));
  }
  throw new Error("Timed out waiting for approval on the gateway.");
}

export const REMOTE_SSH_INVITE_COMMAND =
  "sh -c 'PATH=\"$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$HOME/.bun/bin:$PATH\" exec fleet invite --stdout'";

export function buildSshInviteArgs(target: string): string[] {
  const trimmed = target.trim();
  const hasControlOrSpace = [...trimmed].some((ch) => {
    const code = ch.charCodeAt(0);
    return code <= 32 || code === 127;
  });
  if (!trimmed || trimmed.startsWith("-") || hasControlOrSpace) {
    throw new Error(`Invalid SSH target "${target}".`);
  }
  return ["--", trimmed, REMOTE_SSH_INVITE_COMMAND];
}

export async function fetchInviteViaSsh(
  target: string,
  options: {
    allowLoopback?: boolean;
    sshCommand?: string;
    sshArgs?: string[];
    timeoutMs?: number;
  } = {},
): Promise<ValidatedInvite> {
  const command = options.sshCommand || "ssh";
  const args = options.sshArgs || buildSshInviteArgs(target);
  const timeoutMs = options.timeoutMs ?? 60_000;
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: ["inherit", "pipe", "inherit"],
    });
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const finish = (err?: Error, value?: ValidatedInvite) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(value!);
    };
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      finish(new Error(`SSH to ${target} timed out.`));
    }, timeoutMs);
    child.stdout.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > 256_000) {
        child.kill("SIGTERM");
        finish(new Error("SSH invite output exceeded limit."));
      } else {
        chunks.push(chunk);
      }
    });
    child.on("error", (error) => {
      finish(new Error(`Could not run ${command}: ${error.message}`));
    });
    child.on("close", (code) => {
      if (code !== 0) {
        finish(
          new Error(
            `SSH command failed on ${target} (exit ${code ?? "unknown"}). Make sure Fleet is installed and running there.`,
          ),
        );
        return;
      }
      try {
        const raw = Buffer.concat(chunks).toString("utf8").trim();
        const parsed = JSON.parse(raw) as unknown;
        finish(undefined, validateInvite(parsed, { allowLoopback: options.allowLoopback }));
      } catch (error) {
        finish(
          new Error(
            `Invalid invitation returned over SSH from ${target}: ${error instanceof Error ? error.message : String(error)}`,
          ),
        );
      }
    });
  });
}
