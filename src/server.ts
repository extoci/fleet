import { keyConflict, mutationKey } from "./mutation-key.ts";
import { randomBytes, randomUUID, X509Certificate } from "node:crypto";
import fs from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type net from "node:net";
import path from "node:path";
import { type Duplex, Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import tls, { type TLSSocket } from "node:tls";
import { fileURLToPath } from "node:url";
import pkg from "../package.json" with { type: "json" };
import { checkBuild } from "./doctor.ts";
import type { OperationKind } from "./app-definition.ts";
import { authority, leaf, limitedToFleet, mobileProfile } from "./certificates.ts";
import { type DnsServer, startDNS } from "./dns.ts";
import {
  type EventMeta,
  MAX_EVENT_DEPTH,
  matchesEventPattern,
  validateEventTopic,
} from "./events.ts";
import { Gate, sameSecret } from "./gate.ts";
import {
  BODY_FONT_ROUTE,
  escape,
  FONT_ROUTE,
  type GateAppView,
  homePage,
  joinApprovePage,
  loginPage,
  offlinePage,
  phoneConnectedPage,
  phoneSetupPage,
  setupLinkPage,
  serviceDownPage,
  servicePage,
  unavailablePage,
  wakePage,
} from "./pages.ts";
import {
  homeTrustScript,
  loginTrustScript,
  trustDevice,
  trustDialog,
  trustNoun,
  trustPage,
} from "./trust-pages.ts";
import {
  caFingerprint,
  connectPeer,
  type PeerAppView,
  type PeerProxyView,
  Peers,
  peerAgent,
  peerRequest,
} from "./peers.ts";
import { turnOffPhoneRoute } from "./platform.ts";
import {
  browserHeaders,
  connectTarget,
  pipeRequest,
  pipeUpgrade,
  ProxyHealth,
  proxyDownHeader,
  proxyNameHeader,
  proxyOriginHeader,
  proxyTokenHeader,
  ProxyUnreachable,
  refuseUpgrade,
  targetOptions,
  toBrowser,
  toTarget,
} from "./proxy.ts";
import { type AppSummary, type LocalAppState, Runtime } from "./runtime.ts";
import {
  acquire,
  type FleetConfig,
  type FleetProxy,
  hostname,
  read,
  readAliases,
  readProxies,
  write,
} from "./state.ts";

class BodyLimitError extends Error {}

const cachedFonts = new Map<string, Buffer | null>();
function bundledFont(file: string): Buffer | null {
  const cached = cachedFonts.get(file);
  if (cached !== undefined) return cached;
  let font: Buffer | null;
  try {
    font = fs.readFileSync(fileURLToPath(new URL(`./assets/${file}`, import.meta.url)));
  } catch {
    font = null;
  }
  cachedFonts.set(file, font);
  return font;
}
const headingFont = () => bundledFont("GeistPixel-Square.woff2");
const fontRoutes: Record<string, string> = {
  [FONT_ROUTE]: "GeistPixel-Square.woff2",
  [BODY_FONT_ROUTE]: "Geist-Variable.woff2",
};

export async function body(request: IncomingMessage, limit = 1_048_576): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer);
    size += buf.length;
    if (size > limit) {
      request.resume();
      throw new BodyLimitError(`Request exceeds ${limit} bytes.`);
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function send(
  response: ServerResponse,
  status: number,
  data: string | Buffer | Readable | undefined,
  type = "text/html; charset=utf-8",
  headers: Record<string, string | number | string[]> = {},
): Promise<void> | void {
  response.writeHead(status, {
    "Content-Type": type,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "same-origin",
    "X-Frame-Options": "DENY",
    ...headers,
  });
  if (data instanceof Readable) return pipeline(data, response);
  response.end(data);
}

const publicTypes: Record<string, string> = {
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".webmanifest": "application/manifest+json",
  ".json": "application/json",
  ".txt": "text/plain; charset=utf-8",
  ".woff2": "font/woff2",
  ".css": "text/css",
  ".js": "text/javascript",
  ".html": "text/html; charset=utf-8",
};

function safePublicPath(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.startsWith("/") &&
    // eslint-disable-next-line no-control-regex
    !/[\\\x00-\x1f\x7f]/.test(value) &&
    !value
      .slice(1)
      .split("/")
      .some((part) => !part || part === "." || part === "..") &&
    !/^\/(?:__fleet(?:\/|$)|app\.(?:js|css)$)/.test(value)
  );
}

function requestPublicPath(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    const file = decodeURIComponent(url.split("?", 1)[0]);
    if (safePublicPath(file)) return file;
  } catch {
    // An invalid escape cannot refer to an asset.
  }
  return undefined;
}

interface PublicAsset {
  file?: string;
  stream?: Readable;
  status: number;
  type: string;
  etag: string;
  size: number | string;
}

function publicAsset(
  app: LocalAppState,
  name: string,
  ifNoneMatch: string | undefined,
): PublicAsset | undefined {
  if (!app.hasPublic || !app.buildDir || !safePublicPath(name)) return undefined;
  const file = path.join(app.buildDir, "public", name.slice(1));
  let stat: fs.Stats | undefined;
  try {
    stat = fs.statSync(file, { throwIfNoEntry: false });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOTDIR") return undefined;
    throw error;
  }
  if (!stat?.isFile()) return undefined;
  const etag = `"${app.revision}"`;
  const matched =
    typeof ifNoneMatch === "string" &&
    ifNoneMatch.split(",").some((tag) => ["*", etag, `W/${etag}`].includes(tag.trim()));
  return {
    file,
    status: matched ? 304 : 200,
    type: publicTypes[path.extname(file).toLowerCase()] || "application/octet-stream",
    etag,
    size: stat.size,
  };
}

// The app document also answers unknown paths, so ignore anything that is not a
// person opening the page. Older browsers send no Sec-Fetch headers.
function isPageNavigation(request: IncomingMessage): boolean {
  if (request.method !== "GET") return false;
  if ((request.headers["sec-fetch-dest"] ?? "document") !== "document") return false;
  return !["sec-purpose", "purpose", "x-moz"].some((name) =>
    String(request.headers[name] ?? "").includes("prefetch"),
  );
}

function sendPublic(
  response: ServerResponse,
  asset: PublicAsset,
  { head = false, peer = false } = {},
) {
  const { status, type, etag, size } = asset;
  const data =
    status === 304 || head
      ? undefined
      : asset.stream || (asset.file ? fs.createReadStream(asset.file) : undefined);
  return send(response, status, data, type, {
    "Cache-Control": "private, no-cache",
    ETag: etag,
    ...(status === 200 && (!peer || !head) ? { "Content-Length": size } : {}),
    ...(peer ? { "X-Fleet-Public-Asset": "1", "X-Fleet-Asset-Size": size } : {}),
  });
}

// Files in a build dir are immutable, so buffer each variant once per build
// instead of reading it off disk on every request.
function appAsset(app: LocalAppState, file: string): Buffer | undefined {
  if (!app.assets || app.assets.dir !== app.buildDir) {
    app.assets = { dir: app.buildDir, files: new Map() };
  }
  let data = app.assets.files.get(file);
  if (!data) {
    if (!fs.existsSync(file)) return undefined;
    data = fs.readFileSync(file);
    if (app.assets.files.size > 64) app.assets.files.clear();
    app.assets.files.set(file, data);
  }
  return data;
}

function appHead(app: LocalAppState | PeerAppView): string {
  const { title = app.name, themeColor, icon, manifest } = app.head || {};
  return (
    `<title>${escape(title)}</title>` +
    (themeColor ? `<meta name="theme-color" content="${escape(themeColor)}">` : "") +
    (icon
      ? `<link rel="icon" href="${escape(icon)}"><link rel="apple-touch-icon" href="${escape(icon)}">`
      : "") +
    (manifest ? `<link rel="manifest" href="${escape(manifest)}">` : "")
  );
}

const clientErrorRoute = "/__fleet/client-error";
const clientErrorReporter = `<script>(() => {
  let remaining = 5;
  function report(message) {
    if (!remaining || typeof message !== 'string' || !message) return;
    remaining--;
    fetch('${clientErrorRoute}', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: message.slice(0, 512) }),
      keepalive: true,
    }).catch(() => {});
  }
  window.addEventListener('error', event => report(event.message));
  window.addEventListener('unhandledrejection', ({ reason }) => {
    report(reason instanceof Error ? reason.message :
      typeof reason === 'string' ? reason : 'Unhandled promise rejection');
  });
})();</script>`;

// Opening the stream first would hand it the page's only open connection and make
// the first query wait for a new TLS handshake. fleet/client connects right after
// that query. The timer covers apps that make no queries or fail to start.
function eventStream(revision: string): string {
  return `<script>(() => {
  const revision = ${JSON.stringify(revision)};
  const connect = () => {
    const events = window.__fleet.events ||= new EventSource('/__fleet/events');
    events.onmessage = event => {
      const state = JSON.parse(event.data);
      if (state.revision && state.revision !== revision) location.reload();
    };
    return events;
  };
  window.__fleet = { revision, connect };
  document.addEventListener('DOMContentLoaded', () => setTimeout(connect, 300));
})();</script>`;
}

function clientErrorMessage(value: unknown): string | undefined {
  if (typeof value === "string") {
    return (
      value
        // eslint-disable-next-line no-control-regex
        .replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]+/g, " ")
        .trim()
        .slice(0, 1024)
    );
  }
  return undefined;
}

export function encodings(header = ""): Set<string> {
  const accepted = new Set<string>();
  for (const part of header.split(",")) {
    const [name, ...params] = part.trim().toLowerCase().split(";");
    const q = params.find((p) => p.trim().startsWith("q="));
    if (name && !(q && Number(q.trim().slice(2)) === 0)) accepted.add(name);
  }
  return accepted;
}

const json = (res: ServerResponse, status: number, data: unknown) =>
  send(res, status, JSON.stringify(data), "application/json");

// An operation result that is already JSON text.
const jsonValue = (res: ServerResponse, encoded: string, version?: number) =>
  send(
    res,
    200,
    `{"value":${encoded}${version === undefined ? "" : `,"dataVersion":${version}`}}`,
    "application/json",
  );

const redirect = (res: ServerResponse, target: string, cookie?: string | string[]) =>
  send(res, 303, "", "text/plain", {
    Location: target,
    ...(cookie ? { "Set-Cookie": cookie } : {}),
  });

interface ClosableServer {
  close: () => Promise<void>;
}

function listenNet(server: net.Server, port: number, host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        reject(new Error("Server did not bind to a TCP port."));
      } else {
        resolve(address.port);
      }
    });
  });
}

// Bun's node:https fast path does not invoke SNICallback, whereas node:tls
// invokes SNICallback per connection. Feeding secure sockets into an http.Server
// gives identical per-app certificate selection across Bun and Node.
// Past maxIdle open sockets, connections close after each response so idle
// browsers cannot hold an unbounded number of them.
export function createTlsHttpServer(
  tlsOptions: tls.TlsOptions,
  handler: (request: IncomingMessage, response: ServerResponse) => void,
  timeouts: { requestTimeout?: number; headersTimeout?: number; keepAliveTimeout?: number } = {},
  maxIdle = 256,
  upgrade?: (request: IncomingMessage, socket: Duplex, head: Buffer) => void,
) {
  const sockets = new Set<net.Socket>();
  const httpServer = http.createServer((request, response) => {
    if (sockets.size > maxIdle) response.setHeader("Connection", "close");
    handler(request, response);
  });
  if (upgrade) {
    httpServer.on("upgrade", (request, socket, head) => {
      socket.on("error", () => {
        // Ignore client disconnects.
      });
      upgrade(request, socket, head);
    });
  }
  if (timeouts.requestTimeout !== undefined) httpServer.requestTimeout = timeouts.requestTimeout;
  if (timeouts.headersTimeout !== undefined) httpServer.headersTimeout = timeouts.headersTimeout;
  if (timeouts.keepAliveTimeout !== undefined) {
    httpServer.keepAliveTimeout = timeouts.keepAliveTimeout;
  }
  const tlsServer = tls.createServer(tlsOptions, (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    socket.on("error", () => {
      // Ignore client TLS disconnects.
    });
    httpServer.emit("connection", socket);
  });
  tlsServer.on("tlsClientError", (_err, socket) => {
    socket.destroy();
  });
  return {
    server: tlsServer,
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        sockets.clear();
        tlsServer.close(() => resolve());
      }),
  };
}

function wrapHttpServer(server: http.Server): ClosableServer {
  return {
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

export interface StartOptions {
  hosts?: string[];
  httpsPort?: number;
  dnsPort?: number;
  adminPort?: number;
  nodePort?: number;
  noDns?: boolean;
  idleMs?: number;
  pollMs?: number;
  announceMs?: number;
  allowLoopbackPeers?: boolean;
  disablePhoneRoute?: () => Promise<unknown>;
}

function isPeerApp(app: LocalAppState | PeerAppView): app is PeerAppView {
  return Boolean(app.peer);
}

interface ProxyItem {
  name: string;
  /** Known only on the service's own computer. */
  target?: string;
  up: boolean;
  peer?: string;
  online?: boolean;
}

const proxyView = ({ name, target, up, peer, online }: ProxyItem) => ({
  name,
  url: `https://${name}.fleet`,
  proxy: true,
  target,
  running: up,
  peer,
  online,
});

export async function start(home: string, options: StartOptions = {}) {
  const unlock = acquire(home);
  const config = read<FleetConfig | null>(path.join(home, "config.json"), null);
  if (!config) {
    unlock();
    throw new Error("Run fleet setup first.");
  }
  const runtime = new Runtime(home, options);
  const gate = new Gate(home);
  const peers = new Peers(home, runtime, {
    allowLoopback: Boolean(options.allowLoopbackPeers),
  });
  const appFor = (name: string): LocalAppState | PeerAppView | undefined =>
    runtime.find(name) || peers.find(name);
  const appList = () => [...runtime.list(), ...peers.list()];
  const inspectApp = (app: AppSummary | PeerAppView) => {
    const jobs = read<Record<string, unknown>>(path.join(home, "jobs.json"), {});
    return {
      ...app,
      jobsState: Object.fromEntries(
        Object.entries(jobs).filter(([key]) => key.startsWith(`${app.id}/`)),
      ),
      url: `${originFor(app.name)}`,
    };
  };
  const aliases = () => readAliases(home, { shared: true });
  const aliasFor = (name: string) => aliases().find((alias) => alias.name === name);
  const proxies = () => readProxies(home, { shared: true });
  const proxyFor = (name: string): FleetProxy | PeerProxyView | undefined =>
    proxies().find((proxy) => proxy.name === name) ||
    peers.proxies().find((proxy) => proxy.name === name);
  const health = new ProxyHealth();
  const proxyList = async (): Promise<ProxyItem[]> => [
    ...(await health.states(proxies())).map(({ name, target, up }) => ({ name, target, up })),
    ...peers.proxies().map(({ name, up, peer, online }) => ({
      name,
      up: up && online,
      peer,
      online,
    })),
  ];
  const routeExists = (name: string) => Boolean(aliasFor(name) || proxyFor(name) || appFor(name));

  // Films, live events, and WebSockets can stay open for hours. End them when
  // their browser is signed out.
  const openStreams = new Set<{ request: IncomingMessage; host: string; end: () => void }>();
  let streamTimer: ReturnType<typeof setInterval> | undefined;
  function endWithSession(request: IncomingMessage, host: string, stream: Duplex | ServerResponse) {
    const entry = { request, host, end: () => stream.destroy() };
    openStreams.add(entry);
    streamTimer ??= setInterval(() => {
      for (const open of openStreams) if (!gate.authorized(open.request, open.host)) open.end();
    }, 2000);
    stream.once("close", () => {
      openStreams.delete(entry);
      if (openStreams.size) return;
      clearInterval(streamTimer);
      streamTimer = undefined;
    });
  }

  async function serveProxy(
    proxy: FleetProxy | PeerProxyView,
    request: IncomingMessage,
    response: ServerResponse,
    host: string,
  ): Promise<void> {
    const publicOrigin = `https://${request.headers.host}`;
    const headers = browserHeaders(request);
    endWithSession(request, host, response);
    try {
      if ("target" in proxy) {
        await pipeRequest(
          request,
          response,
          {
            ...targetOptions(proxy.target),
            headers: toTarget(headers, proxy.target, publicOrigin),
          },
          (incoming) => toBrowser(incoming.headers, proxy.target, publicOrigin),
        );
      } else {
        const route = peers.proxyRoute(proxy, headers, publicOrigin);
        const agent = peerAgent(request.method);
        const send = (via: typeof agent) =>
          pipeRequest(
            request,
            response,
            { ...route.options, headers: route.headers, agent: via },
            (incoming) =>
              incoming.headers[proxyDownHeader]
                ? null
                : // The service's computer has already adapted these headers.
                  toBrowser(incoming.headers, publicOrigin, publicOrigin),
          );
        try {
          await send(agent);
        } catch (error) {
          // A kept connection can close just as it is used again.
          const { code } = ((error as Error).cause ?? {}) as NodeJS.ErrnoException;
          if (!agent || code !== "ECONNRESET" || response.destroyed) throw error;
          await send(false);
        }
      }
    } catch (error) {
      if (!(error instanceof ProxyUnreachable)) throw error;
      if (request.headers.accept?.includes("text/html")) {
        send(response, 502, serviceDownPage(proxy.name, originFor("gate")));
      } else json(response, 502, { error: `${proxy.name} is not running.` });
    }
  }

  function upgrade(request: IncomingMessage, socket: Duplex, head: Buffer): void {
    try {
      const host = hostname(request.headers.host);
      const servername = (request.socket as TLSSocket).servername;
      const proxy =
        host.endsWith(".fleet") &&
        typeof servername === "string" &&
        host === servername.toLowerCase() &&
        !aliasFor(host.slice(0, -6))
          ? proxyFor(host.slice(0, -6))
          : undefined;
      if (!proxy || !request.url?.startsWith("/") || request.url.startsWith("/__fleet/")) {
        refuseUpgrade(socket, "404 Not Found");
        return;
      }
      const publicOrigin = `https://${request.headers.host}`;
      // Browsers send cookies with a WebSocket that another website opens.
      if (request.headers.origin !== publicOrigin) {
        refuseUpgrade(socket, "403 Forbidden");
        return;
      }
      if (!gate.authorized(request, host)) {
        refuseUpgrade(socket, "401 Unauthorized");
        return;
      }
      if ("online" in proxy && !proxy.online) {
        refuseUpgrade(socket, "502 Bad Gateway");
        return;
      }
      const headers = browserHeaders(request);
      endWithSession(request, host, socket);
      if ("target" in proxy) {
        pipeUpgrade(
          request,
          socket,
          head,
          connectTarget(proxy.target),
          toTarget(headers, proxy.target, publicOrigin),
        );
      } else {
        const route = peers.proxyRoute(proxy, headers, publicOrigin);
        pipeUpgrade(request, socket, head, connectPeer(route.options), route.headers);
      }
    } catch (error) {
      runtime.log("daemon", error instanceof Error ? error.message : String(error));
      refuseUpgrade(socket, "500 Internal Server Error");
    }
  }

  // Requests the gateway passes on for a service on this computer.
  function nodeProxy(request: IncomingMessage) {
    if (!sameSecret(request.headers[proxyTokenHeader], config!.nodeToken)) return undefined;
    const name = request.headers[proxyNameHeader];
    const publicOrigin = String(request.headers[proxyOriginHeader] ?? "");
    const proxy = proxies().find((item) => item.name === name);
    if (!proxy) return undefined;
    return {
      proxy,
      publicOrigin,
      headers: toTarget(browserHeaders(request), proxy.target, publicOrigin),
    };
  }

  async function serveNodeProxy(request: IncomingMessage, response: ServerResponse) {
    const down = () =>
      send(response, 502, "The service is not running.", "text/plain", { [proxyDownHeader]: "1" });
    const route = nodeProxy(request);
    if (!route) {
      down();
      return;
    }
    const { proxy, publicOrigin, headers } = route;
    try {
      await pipeRequest(
        request,
        response,
        { ...targetOptions(proxy.target), headers },
        (incoming) => toBrowser(incoming.headers, proxy.target, publicOrigin),
      );
    } catch (error) {
      if (!(error instanceof ProxyUnreachable)) throw error;
      down();
    }
  }

  async function forwardEventToPeers(
    event: EventMeta,
    payload: unknown,
    excludePeerId?: string,
  ): Promise<Array<{ app: string; handler: string }>> {
    const peerTargets = new Map<string, Array<{ app: string; handler: string }>>();
    for (const peerApp of peers.list()) {
      if (!peerApp.online || peerApp.peer === excludePeerId) continue;
      for (const handler of peerApp.operations.events || []) {
        if (matchesEventPattern(handler, event.topic)) {
          const list = peerTargets.get(peerApp.peer) || [];
          list.push({ app: peerApp.name, handler });
          peerTargets.set(peerApp.peer, list);
        }
      }
    }
    const accepted: Array<{ app: string; handler: string }> = [];
    await Promise.all(
      [...peerTargets.entries()].map(async ([peerId, targets]) => {
        const peer = peers.all().find((p) => p.id === peerId);
        if (!peer) return;
        try {
          await peerRequest(peer, "event", { event, payload });
          accepted.push(...targets);
        } catch (error) {
          runtime.log(
            "daemon",
            `Peer event ${event.topic} to ${peer.id} failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }),
    );
    return accepted;
  }

  async function forwardEventToGateway(
    event: EventMeta,
    payload: unknown,
  ): Promise<Array<{ app: string; handler: string }>> {
    if (config?.mode !== "node" || !config.gateway || !config.nodeId || !config.nodeToken) {
      return [];
    }
    try {
      const result = (await peerRequest(
        {
          ...config.gateway,
          token: config.nodeToken,
          route: "/__fleet/peers/event",
        },
        "event",
        { peerId: config.nodeId, event, payload },
      )) as { targets?: Array<{ app: string; handler: string }> };
      return Array.isArray(result.targets) ? result.targets : [];
    } catch (error) {
      runtime.log(
        "daemon",
        `Gateway event ${event.topic} failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      return [];
    }
  }

  runtime.onPublish(({ event, payload }) => {
    if (config.mode === "node") void forwardEventToGateway(event, payload);
    else void forwardEventToPeers(event, payload);
  });

  let announceTimer: ReturnType<typeof setInterval> | undefined;
  let announcing = false;
  let announceNow: (() => Promise<{ registered?: boolean; refusedProxies?: string[] }>) | undefined;
  const contexts = new Map<string, { context: tls.SecureContext; expires: number }>();
  const servers: ClosableServer[] = [];
  const dnsServers: DnsServer[] = [];
  const eventClients = new Set<ServerResponse>();
  const clientErrorWindows = new Map<string, { count: number; until: number }>();
  const phoneTickets = new Set<string>();
  let phoneRouteClosed = true;
  let closed = false;
  // Short enough to survive a narrow terminal. 72 random bits, valid for 15
  // minutes and reachable only over the tailnet.
  const setupSecret = () => randomBytes(9).toString("base64url");
  let setupToken: string | null = setupSecret();
  let setupExpires = Date.now() + 900_000;
  let httpsPort = config.httpsPort ?? 443;

  const trustCheckHost = "trust-check.fleet";
  // Set only after a code sign-in from a browser that doesn't trust Fleet yet,
  // and cleared by the first page that shows the question.
  const trustNotice = "__Host-fleet-trust=1; Path=/; Max-Age=300; Secure; HttpOnly; SameSite=Lax";
  const hasTrustNotice = (request: IncomingMessage) =>
    /(?:^|;\s*)__Host-fleet-trust=1(?:;|$)/.test(request.headers.cookie || "");
  const clearTrustNotice = { "Set-Cookie": trustNotice.replace("Max-Age=300", "Max-Age=0") };
  const originFor = (name: string) =>
    `https://${name}.fleet${httpsPort === 443 ? "" : `:${httpsPort}`}`;

  function context(name: string): tls.SecureContext {
    const existing = contexts.get(name);
    if (existing && existing.expires > Date.now()) return existing.context;
    const value = tls.createSecureContext(leaf(home, name));
    contexts.set(name, { context: value, expires: Date.now() + 12 * 3600_000 });
    return value;
  }

  function known(name: string): boolean {
    return (
      name.endsWith(".fleet") &&
      (name === "gate.fleet" || name === trustCheckHost || routeExists(name.slice(0, -6)))
    );
  }

  function permitClientError(id: string): boolean {
    const now = Date.now();
    for (const [key, window] of clientErrorWindows) {
      if (window.until <= now) clientErrorWindows.delete(key);
    }
    const window = clientErrorWindows.get(id) || {
      count: 0,
      until: now + 60_000,
    };
    if (window.count >= 10) return false;
    window.count++;
    clientErrorWindows.set(id, window);
    return true;
  }

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    try {
      const host = hostname(request.headers.host);
      const rawServername = (request.socket as TLSSocket).servername;
      const servername = typeof rawServername === "string" ? rawServername.toLowerCase() : "";
      if (!host.endsWith(".fleet") || host !== servername) {
        send(response, 421, "Unknown Fleet app.", "text/plain");
        return;
      }
      if (host === trustCheckHost && !routeExists("trust-check")) {
        send(response, 204, undefined, "text/plain");
        return;
      }
      const isGate = host === "gate.fleet";
      const name = host.slice(0, -6);
      const alias = isGate ? undefined : aliasFor(name);
      const proxy = isGate || alias ? undefined : proxyFor(name);
      const app = isGate || alias || proxy ? undefined : appFor(name);
      if (!isGate && !app && !alias && !proxy) {
        send(response, 421, "Unknown Fleet app.", "text/plain");
        return;
      }
      const url = new URL(request.url || "/", `https://${request.headers.host}`);
      if (
        !alias &&
        Object.hasOwn(fontRoutes, url.pathname) &&
        (request.method === "GET" || request.method === "HEAD")
      ) {
        const font = bundledFont(fontRoutes[url.pathname]!);
        if (!font) {
          send(response, 404, "", "text/plain");
          return;
        }
        send(response, 200, request.method === "HEAD" ? undefined : font, "font/woff2", {
          "Cache-Control": "public, max-age=31536000, immutable",
          "Content-Length": font.length,
        });
        return;
      }
      if (isGate && url.pathname === "/__fleet/peers/register" && request.method === "POST") {
        const token = request.headers.authorization?.replace(/^Bearer /, "");
        const message = JSON.parse(await body(request)) as { args: Record<string, unknown> };
        json(response, 200, await peers.announce(token, message.args));
        return;
      }
      if (isGate && config!.mode !== "node" && url.pathname === "/__fleet/join/info") {
        if (request.method !== "GET") {
          json(response, 405, { error: "Method not allowed." });
          return;
        }
        const ca = authority(home).pem;
        json(response, 200, {
          version: 2,
          address: config!.addresses.find((a) => a.includes(".")),
          port: httpsPort,
          ca,
          fingerprint: caFingerprint(ca),
        });
        return;
      }
      if (
        isGate &&
        config!.mode !== "node" &&
        request.method === "POST" &&
        (url.pathname === "/__fleet/join/request" ||
          url.pathname === "/__fleet/join/poll" ||
          url.pathname === "/__fleet/join/redeem")
      ) {
        if (request.headers.origin) {
          json(response, 403, { error: "Browser requests are not allowed on this endpoint." });
          return;
        }
        if (url.pathname === "/__fleet/join/request") {
          const payload = JSON.parse(await body(request, 4096)) as { hostname?: unknown };
          const pending = peers.requestJoin(payload?.hostname, request.socket.remoteAddress);
          const ca = authority(home).pem;
          json(response, 200, {
            ...pending,
            address: config!.addresses.find((a) => a.includes(".")),
            port: httpsPort,
            ca,
            fingerprint: caFingerprint(ca),
            approveUrl: `${originFor("gate")}/join?code=${encodeURIComponent(pending.code)}`,
          });
          return;
        }
        if (url.pathname === "/__fleet/join/poll") {
          const payload = JSON.parse(await body(request, 4096)) as { pollToken?: unknown };
          json(response, 200, peers.pollJoin(payload?.pollToken));
          return;
        }
        const payload = JSON.parse(await body(request, 4096)) as { code?: unknown };
        const invite = peers.redeemCode(
          payload?.code,
          { ...config!, httpsPort },
          authority(home).pem,
          request.socket.remoteAddress,
        );
        if (!invite) {
          json(response, 403, { error: "That join code is invalid, expired, or has been used." });
          return;
        }
        json(response, 200, invite);
        return;
      }
      if (isGate && url.pathname === "/__fleet/peers/event" && request.method === "POST") {
        const token = request.headers.authorization?.replace(/^Bearer /, "");
        const message = JSON.parse(await body(request)) as {
          args?: { peerId?: string; event?: EventMeta; payload?: unknown };
        };
        const peerId = message.args?.peerId;
        const sender = peers.verifyPeer(token, peerId);
        if (!sender) {
          json(response, 403, { error: "Fleet computer authorization required." });
          return;
        }
        const incoming = message.args?.event;
        if (
          !incoming ||
          typeof incoming.id !== "string" ||
          !incoming.id ||
          incoming.id.length > 128 ||
          typeof incoming.source !== "string" ||
          !incoming.source ||
          incoming.source.length > 128 ||
          typeof incoming.at !== "string" ||
          incoming.at.length > 64 ||
          Number.isNaN(Date.parse(incoming.at)) ||
          typeof incoming.depth !== "number" ||
          !Number.isInteger(incoming.depth) ||
          incoming.depth < 0 ||
          incoming.depth > MAX_EVENT_DEPTH
        ) {
          json(response, 400, { error: "Invalid peer event." });
          return;
        }
        const ownsSourceApp = sender.apps.some((peerApp) => peerApp.name === incoming.source);
        if (!ownsSourceApp && incoming.source !== "cli") {
          json(response, 403, { error: "Peer is not authorized to emit as that source." });
          return;
        }
        const verifiedSource = ownsSourceApp ? incoming.source : `peer:${sender.id.slice(0, 8)}`;
        const topic = validateEventTopic(incoming.topic);
        const result = runtime.emitEvent(
          verifiedSource,
          topic,
          message.args?.payload,
          incoming.depth,
          { notifyPeers: false, eventId: incoming.id, at: incoming.at },
        );
        const forwarded = !result.dropped
          ? await forwardEventToPeers(
              { ...incoming, source: verifiedSource, topic },
              message.args?.payload,
              sender.id,
            )
          : [];
        json(response, 200, {
          ...result,
          matched: result.matched + forwarded.length,
          targets: [...result.targets, ...forwarded],
        });
        return;
      }
      const isClientError = Boolean(app && url.pathname === clientErrorRoute);
      const destination = alias || proxy ? "" : url.searchParams.get("app") || "";
      const validDestination =
        !destination || (isGate ? routeExists(destination) : appFor(destination));
      if (!validDestination) {
        send(response, 404, "Unknown app.", "text/plain");
        return;
      }
      // A form on a page with a no-referrer policy sends "null", so for a service
      // the browser's own statement that nobody else sent it counts too.
      const sameOrigin =
        request.headers.origin === `https://${request.headers.host}` ||
        (proxy !== undefined && request.headers["sec-fetch-site"] === "same-origin");
      if (
        !sameOrigin &&
        (proxy ? !["GET", "HEAD"].includes(request.method ?? "") : request.method === "POST")
      ) {
        json(response, 403, { error: "The request origin does not match this app." });
        return;
      }
      const safeGateNext = (value: string | null): string => {
        if (!value || !value.startsWith("/join")) return "";
        if (value === "/join") return "/join";
        if (/^\/join\?code=[A-Za-z0-9-]{1,16}$/.test(value)) return value;
        return "";
      };
      const gateNext = isGate ? safeGateNext(url.searchParams.get("next")) : "";
      if (isGate && url.pathname === "/__fleet/login") {
        if (request.method === "POST") {
          const form = new URLSearchParams(await body(request, 4096));
          if (!gate.redeem(form.get("code"), request.socket.remoteAddress)) {
            send(
              response,
              403,
              loginPage(
                destination,
                "That code is invalid, expired, or has been used. Run fleet gate for a new code.",
                {
                  script: loginTrustScript(`${originFor("trust-check")}/`),
                  trustNeeded: form.get("trust") === "1",
                },
                gateNext,
              ),
            );
            return;
          }
          const session = gate.session(host, request.headers["user-agent"]);
          const loginQuery = new URLSearchParams();
          if (destination) loginQuery.set("app", destination);
          if (gateNext) loginQuery.set("next", gateNext);
          redirect(
            response,
            loginQuery.size ? `/__fleet/login?${loginQuery.toString()}` : "/__fleet/login",
            form.get("trust") === "1" ? [session.cookie, trustNotice] : session.cookie,
          );
          return;
        }
        if (request.method !== "GET") {
          json(response, 405, { error: "Method not allowed." });
          return;
        }
        if (gate.authorized(request, host)) {
          if (!destination) {
            redirect(response, gateNext || "/");
            return;
          }
          redirect(
            response,
            `${originFor(destination)}/__fleet/claim?ticket=${encodeURIComponent(gate.ticket(`${destination}.fleet`))}${hasTrustNotice(request) ? "&trust=1" : ""}`,
            hasTrustNotice(request) ? clearTrustNotice["Set-Cookie"] : undefined,
          );
          return;
        }
        send(
          response,
          200,
          loginPage(
            destination,
            "",
            { script: loginTrustScript(`${originFor("trust-check")}/`) },
            gateNext,
          ),
        );
        return;
      }
      if (isGate && url.pathname === "/phone" && request.method === "GET") {
        const ticket = url.searchParams.get("ticket");
        if (ticket) {
          if (phoneTickets.has(ticket) && gate.claim(ticket, host)) {
            phoneTickets.clear();
            setupToken = null;
            setupExpires = 0;
            let routeClosed = true;
            try {
              const disable =
                options.disablePhoneRoute || (() => turnOffPhoneRoute(home, { timeout: 5_000 }));
              await disable();
            } catch (error) {
              routeClosed = false;
              runtime.log(
                "daemon",
                `Automatic phone off failed: ${error instanceof Error ? error.message : String(error)}`,
              );
            }
            phoneRouteClosed = routeClosed;
            redirect(response, "/phone", gate.session(host, request.headers["user-agent"]).cookie);
            return;
          }
          if (gate.authorized(request, host)) {
            redirect(response, "/phone");
            return;
          }
          redirect(response, `${originFor("gate")}/__fleet/login`);
          return;
        }
      }
      if (url.pathname === "/__fleet/claim" && request.method === "GET") {
        if (!gate.claim(url.searchParams.get("ticket"), host)) {
          redirect(
            response,
            `${originFor("gate")}/__fleet/login?app=${encodeURIComponent(isGate ? destination : name)}`,
          );
          return;
        }
        redirect(response, isGate ? `/__fleet/login?app=${encodeURIComponent(destination)}` : "/", [
          gate.session(host, request.headers["user-agent"]).cookie,
          ...(!isGate && url.searchParams.get("trust") === "1" ? [trustNotice] : []),
        ]);
        return;
      }
      if (!gate.authorized(request, host)) {
        if (!alias && (isClientError || url.pathname.startsWith("/__fleet/api/"))) {
          json(response, 401, { error: "Sign in through Fleet Gate." });
          return;
        }
        // Following a redirect to Gate would fail a page's own requests in a way it cannot read.
        if (proxy && !isPageNavigation(request)) {
          json(response, 401, { error: "Sign in through Fleet Gate." });
          return;
        }
        const nextPath = isGate ? safeGateNext(`${url.pathname}${url.search}`) : "";
        const loginTarget = nextPath
          ? `${originFor("gate")}/__fleet/login?next=${encodeURIComponent(nextPath)}`
          : `${originFor("gate")}/__fleet/login?app=${encodeURIComponent(isGate ? "" : name)}`;
        redirect(response, loginTarget);
        return;
      }
      if (alias) {
        if (request.method !== "GET" && request.method !== "HEAD") {
          send(response, 405, "Use GET or HEAD.", "text/plain", { Allow: "GET, HEAD" });
          return;
        }
        send(response, 302, "", "text/plain", { Location: alias.target });
        return;
      }
      if (app?.peer && !app.online) {
        send(response, 503, offlinePage(app.name, originFor("gate")));
        return;
      }
      if (url.pathname === "/__fleet/logout" && request.method === "POST") {
        gate.revokeRequest(request);
        redirect(
          response,
          `${originFor("gate")}/__fleet/login`,
          "__Host-fleet=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0",
        );
        return;
      }
      if (proxy) {
        if (url.pathname.startsWith("/__fleet/") || !request.url?.startsWith("/")) {
          send(response, 404, "Unknown Fleet route.", "text/plain");
          return;
        }
        if ("online" in proxy && !proxy.online) {
          send(response, 503, offlinePage(proxy.name, originFor("gate")));
          return;
        }
        await serveProxy(proxy, request, response, host);
        return;
      }
      if (isGate) {
        if (url.pathname === "/join" && config!.mode !== "node") {
          const fingerprint = caFingerprint(authority(home).pem);
          if (request.method === "POST") {
            const form = new URLSearchParams(await body(request, 4096));
            const code = form.get("code") || "";
            const action = form.get("action") || "";
            const returnHome = form.get("returnTo") === "/";
            if (action === "deny") {
              const denied = peers.denyJoin(code);
              if (!denied) {
                send(
                  response,
                  404,
                  joinApprovePage({
                    code,
                    fingerprint,
                    state: "error",
                    error: "That join request was not found or has expired.",
                  }),
                );
                return;
              }
              if (returnHome) {
                redirect(response, "/");
                return;
              }
              send(
                response,
                200,
                joinApprovePage({
                  code: denied.code,
                  hostname: denied.hostname,
                  fingerprint,
                  state: "denied",
                }),
              );
              return;
            }
            const approved = peers.approveJoin(
              code,
              { ...config!, httpsPort },
              authority(home).pem,
            );
            if (!approved) {
              send(
                response,
                404,
                joinApprovePage({
                  code,
                  fingerprint,
                  state: "error",
                  error: "That join request was not found or has expired.",
                }),
              );
              return;
            }
            if (returnHome) {
              redirect(response, "/");
              return;
            }
            send(
              response,
              200,
              joinApprovePage({
                code: approved.code,
                hostname: approved.hostname,
                fingerprint,
                state: "approved",
              }),
            );
            return;
          }
          if (request.method !== "GET") {
            json(response, 405, { error: "Method not allowed." });
            return;
          }
          const code = url.searchParams.get("code") || "";
          if (!code) {
            send(response, 200, joinApprovePage({ fingerprint, state: "enter" }));
            return;
          }
          const pending = peers.pendingJoin(code);
          if (!pending || pending.status !== "pending") {
            send(
              response,
              404,
              joinApprovePage({
                code,
                fingerprint,
                state: "error",
                error: "That join request was not found or has expired.",
              }),
            );
            return;
          }
          send(
            response,
            200,
            joinApprovePage({
              code: pending.code,
              hostname: pending.hostname,
              address: pending.address,
              fingerprint,
              state: "confirm",
            }),
          );
          return;
        }
        if (request.method !== "GET") {
          json(response, 405, { error: "Method not allowed." });
          return;
        }
        if (url.pathname === "/trust") {
          const query = new URLSearchParams();
          if (destination) query.set("app", destination);
          if (gateNext) query.set("next", gateNext);
          send(
            response,
            200,
            trustPage({
              device: trustDevice(request.headers["user-agent"], url.searchParams.get("device")),
              continueUrl: query.size ? `/__fleet/login?${query.toString()}` : "/",
              probeUrl: `${originFor("trust-check")}/`,
              limited: limitedToFleet(authority(home).pem),
            }),
          );
          return;
        }
        if (url.pathname === "/trust/fleet.cer") {
          send(
            response,
            200,
            new X509Certificate(authority(home).pem).raw,
            "application/pkix-cert",
            { "Content-Disposition": 'attachment; filename="fleet.cer"' },
          );
          return;
        }
        if (url.pathname === "/trust/fleet.mobileconfig") {
          send(response, 200, mobileProfile(home), "application/x-apple-aspen-config", {
            "Content-Disposition": 'attachment; filename="fleet.mobileconfig"',
          });
          return;
        }
        const apps: GateAppView[] = appList().map((a) => ({
          name: a.name,
          url: originFor(a.name),
          running: a.running,
          building: "building" in a ? a.building : false,
          error: a.error,
          peer: "peer" in a ? a.peer : undefined,
          online: "online" in a ? a.online : undefined,
        }));
        for (const { name, up, peer, online } of await proxyList()) {
          apps.push({ name, url: originFor(name), running: up, up, peer, online });
        }
        for (const alias of aliases()) {
          apps.push({ name: alias.name, url: originFor(alias.name), running: false, alias: true });
        }
        if (url.pathname === "/phone") {
          send(response, 200, phoneConnectedPage({ apps, routeClosed: phoneRouteClosed }));
          return;
        }
        const pendingJoins = config!.mode !== "node" ? peers.pendingJoins() : [];
        const notice = url.pathname === "/" && hasTrustNotice(request);
        send(
          response,
          200,
          homePage(apps, {
            pendingJoins,
            overlay: notice ? trustDialog(request.headers["user-agent"], "/trust") : "",
            trustNoun: trustNoun(request.headers["user-agent"]),
            script: homeTrustScript(`${originFor("trust-check")}/`),
          }),
          undefined,
          notice ? clearTrustNotice : {},
        );
        return;
      }
      if (!app) {
        send(response, 404, "Unknown app.", "text/plain");
        return;
      }
      if (isClientError) {
        if (request.method !== "POST") {
          json(response, 405, { error: "Use POST for client errors." });
          return;
        }
        if (request.headers["content-type"]?.split(";", 1)[0] !== "application/json") {
          json(response, 415, { error: "Send application/json." });
          return;
        }
        if (!permitClientError(app.id)) {
          json(response, 429, { error: "Too many client error reports." });
          return;
        }
        let message: string | undefined;
        try {
          const report = JSON.parse(await body(request, 4096)) as { message?: unknown };
          message = clientErrorMessage(report?.message);
        } catch (error) {
          if (error instanceof BodyLimitError) {
            json(response, 413, { error: error.message });
            return;
          }
          if (!(error instanceof SyntaxError)) throw error;
        }
        if (!message) {
          json(response, 400, { error: "Send a client error message." });
          return;
        }
        if (app.peer) await peers.call(app, "client-error", { message });
        else runtime.log(app.id, `Client error: ${message}`);
        send(response, 204, undefined, "text/plain");
        return;
      }
      if (url.pathname === "/__fleet/ready") {
        if (!isPeerApp(app) && !app.revision && !app.building) {
          runtime.build(app).catch(() => {
            // Build error is recorded on app.buildError.
          });
        }
        json(response, 200, {
          ready: Boolean(app.revision),
          error: app.revision ? null : isPeerApp(app) ? app.error : app.buildError,
        });
        return;
      }
      if (url.pathname === "/__fleet/events" && request.method === "GET") {
        response.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-store",
          Connection: "keep-alive",
        });
        const current = () => (isPeerApp(app) ? (peers.find(app.name) ?? app) : app);
        const revisionFor = () => current().revision ?? null;
        const dataVersionFor = () => current().dataVersion || 0;
        const emit = (type: "state" | "revision" | "data") => {
          response.write(
            `data: ${JSON.stringify({
              type,
              revision: revisionFor(),
              dataVersion: dataVersionFor(),
              unaffected: type === "data" && !isPeerApp(app) ? app.unaffected : undefined,
            })}\n\n`,
          );
        };
        // Browsers wait about three seconds by default before reconnecting.
        response.write("retry: 1000\n");
        emit("state");
        let revision = revisionFor();
        let dataVersion = dataVersionFor();
        const update = (type?: "revision" | "data") => {
          const nextRevision = revisionFor();
          const nextDataVersion = dataVersionFor();
          if (nextRevision === revision && nextDataVersion === dataVersion) return false;
          const kind = type || (nextRevision !== revision ? "revision" : "data");
          revision = nextRevision;
          dataVersion = nextDataVersion;
          emit(kind);
          return true;
        };
        const authorizedUpdate = (type?: "revision" | "data") => {
          if (gate.authorized(request, host)) update(type);
        };
        // Local builds and commits are pushed immediately, and peers announce
        // theirs as they happen. The interval remains a fallback for missed
        // announcements and ends the stream when the sign-in expires.
        const stopRevision = runtime.onRevision((built) => {
          if (built === app) authorizedUpdate("revision");
        });
        const stopLocalData = runtime.onData((changed) => {
          if (changed === app) authorizedUpdate("data");
        });
        const stopPeerChanges = peers.onChange((changed) => {
          if (isPeerApp(app) && changed.id === app.id) authorizedUpdate();
        });
        const interval = setInterval(() => {
          if (!gate.authorized(request, host)) {
            response.end();
            return;
          }
          // A named event, unlike a comment, lets the page notice when a stream goes silent.
          if (!update()) response.write("event: ping\ndata: ping\n\n");
        }, 1500);
        eventClients.add(response);
        response.once("close", () => {
          stopRevision();
          stopLocalData();
          stopPeerChanges();
          clearInterval(interval);
          eventClients.delete(response);
        });
        return;
      }
      const operation =
        /^\/__fleet\/api\/(queries|mutations|keyed-mutations)\/([a-zA-Z][\w-]{0,63})$/.exec(
          url.pathname,
        );
      if (operation) {
        if (request.method !== "POST") {
          json(response, 405, { error: "Use POST for app operations." });
          return;
        }
        if (!request.headers["content-type"]?.startsWith("application/json")) {
          json(response, 415, { error: "Send application/json." });
          return;
        }
        const input: unknown = JSON.parse(await body(request));
        // Older gateways and peers reject unknown routes and methods. Never
        // downgrade a keyed request to a plain mutation, even after a timeout.
        const keyed = operation[1] === "keyed-mutations";
        const kind = keyed ? "mutations" : (operation[1] as OperationKind);
        const header = request.headers["idempotency-key"];
        if (!keyed && header !== undefined) {
          json(response, 400, { error: "Use the keyed-mutations route for idempotency keys." });
          return;
        }
        let idempotencyKey: string | undefined;
        if (keyed) {
          try {
            idempotencyKey = mutationKey(kind, header);
          } catch (error) {
            json(response, 400, { error: (error as Error).message });
            return;
          }
        }
        // Everything up to this version is committed, so the reply includes it.
        let dataVersion: number | undefined = app.dataVersion;
        let encoded: string;
        if (isPeerApp(app)) {
          const reply = (await peers.call(app, keyed ? "keyedMutation" : "call", {
            kind,
            name: operation[2],
            input,
            idempotencyKey,
          })) as {
            value: unknown;
            dataVersion?: number;
          };
          encoded = JSON.stringify(reply.value);
          if (kind === "mutations") dataVersion = reply.dataVersion;
        } else {
          const queryToken = kind === "queries" ? randomUUID() : undefined;
          encoded = await runtime.callEncoded(app, kind, operation[2], input, {
            idempotencyKey,
            queryToken,
          });
          if (queryToken) response.setHeader("X-Fleet-Query", queryToken);
          if (kind === "mutations") dataVersion = app.dataVersion;
        }
        // Lets the page tell whether it still has to refresh after a pushed change.
        if (dataVersion !== undefined) response.setHeader("X-Fleet-Data-Version", dataVersion);
        jsonValue(response, encoded);
        return;
      }
      if (url.pathname.startsWith("/__fleet/")) {
        json(response, 404, { error: "Unknown Fleet route." });
        return;
      }
      if (request.method !== "GET" && request.method !== "HEAD") {
        json(response, 405, { error: "Use app operations for writes." });
        return;
      }
      if (!app.revision) {
        if (!isPeerApp(app) && !app.building) {
          runtime.build(app).catch(() => {
            // Build error is recorded on app.buildError.
          });
        }
        send(response, 200, wakePage(app.name, { brandHref: originFor("gate") }));
        return;
      }
      if (["/app.js", "/app.css"].includes(url.pathname)) {
        if (isPeerApp(app)) {
          const head = request.method === "HEAD";
          const currentTag = `"${app.revision}"`;
          if (request.headers["if-none-match"] === currentTag) {
            send(
              response,
              304,
              undefined,
              url.pathname.endsWith(".css") ? "text/css" : "text/javascript",
              {
                "Cache-Control":
                  url.searchParams.get("v") === app.revision
                    ? "private, max-age=31536000, immutable"
                    : "private, no-cache",
                ETag: currentTag,
                Vary: "Accept-Encoding",
              },
            );
            return;
          }
          const accepted = encodings(request.headers["accept-encoding"]);
          const encoding = accepted.has("br") ? "br" : accepted.has("gzip") ? "gzip" : undefined;
          const asset = (await peers.call(app, "asset", {
            file: url.pathname.slice(1),
            encoding,
            head,
            ifNoneMatch: request.headers["if-none-match"],
          })) as {
            status: number;
            data: string;
            type: string;
            encoding?: string;
            revision?: string;
            etag?: string;
          };
          const revision = asset.revision || app.revision || "";
          const tag = asset.etag || `"${revision}"`;
          const caching = {
            "Cache-Control":
              revision && url.searchParams.get("v") === revision
                ? "private, max-age=31536000, immutable"
                : "private, no-cache",
            ETag: tag,
            Vary: "Accept-Encoding",
          };
          if (asset.status === 304) {
            send(response, 304, undefined, asset.type, caching);
            return;
          }
          send(
            response,
            asset.status,
            head ? undefined : Buffer.from(asset.data, "base64"),
            asset.type,
            asset.status === 200
              ? {
                  ...caching,
                  ...(asset.encoding ? { "Content-Encoding": asset.encoding } : {}),
                }
              : {},
          );
          return;
        }
        const file = app.buildDir ? path.join(app.buildDir, url.pathname.slice(1)) : "";
        if (!file || !fs.existsSync(file)) {
          send(response, 404, "", "text/plain");
          return;
        }
        // The page links assets by revision, so a matching URL never changes.
        const tag = `"${app.revision}"`;
        const caching = {
          "Cache-Control":
            url.searchParams.get("v") === app.revision
              ? "private, max-age=31536000, immutable"
              : "private, no-cache",
          ETag: tag,
          Vary: "Accept-Encoding",
        };
        const type = url.pathname.endsWith(".css") ? "text/css" : "text/javascript";
        if (request.headers["if-none-match"] === tag) {
          send(response, 304, undefined, type, caching);
          return;
        }
        const accepted = encodings(request.headers["accept-encoding"]);
        const encoding = (
          [
            ["br", "br"],
            ["gzip", "gz"],
          ] as const
        ).find(([name, suffix]) => accepted.has(name) && appAsset(app, `${file}.${suffix}`));
        const data =
          request.method === "HEAD"
            ? ""
            : (appAsset(app, encoding ? `${file}.${encoding[1]}` : file) ?? "");
        send(response, 200, data, type, {
          ...caching,
          ...(encoding ? { "Content-Encoding": encoding[0] } : {}),
        });
        return;
      }
      const publicPath = app.hasPublic ? requestPublicPath(request.url) : undefined;
      if (publicPath) {
        const head = request.method === "HEAD";
        const ifNoneMatch = request.headers["if-none-match"];
        if (isPeerApp(app)) {
          const asset = await peers.call(app, "asset", {
            publicPath,
            head,
            ifNoneMatch,
          });
          if (asset instanceof Readable) {
            const incoming = asset as IncomingMessage;
            if (head || incoming.statusCode === 304) incoming.resume();
            await sendPublic(
              response,
              {
                stream: incoming,
                status: incoming.statusCode ?? 200,
                type: String(incoming.headers["content-type"] || "application/octet-stream"),
                etag: String(incoming.headers.etag || ""),
                size: String(incoming.headers["x-fleet-asset-size"] || "0"),
              },
              { head },
            );
            return;
          }
        } else {
          const asset = publicAsset(app, publicPath, ifNoneMatch);
          if (asset) {
            await sendPublic(response, asset, { head });
            return;
          }
        }
      }
      if (app.hasClient === false) {
        send(
          response,
          200,
          servicePage(
            {
              name: app.name,
              revision: app.revision,
              operations: app.operations,
            },
            originFor("gate"),
          ),
        );
        return;
      }
      const notice = hasTrustNotice(request);
      const trustQuestion = notice
        ? trustDialog(
            request.headers["user-agent"],
            `${originFor("gate")}/trust?app=${encodeURIComponent(app.name)}`,
          )
        : "";
      const hasCss = isPeerApp(app)
        ? app.hasCss
        : Boolean(app.buildDir && appAsset(app, path.join(app.buildDir, "app.css")));
      send(
        response,
        200,
        `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">${appHead(app)}${hasCss ? `<link rel="stylesheet" href="/app.css?v=${app.revision}">` : ""}</head><body><div id="app"></div>${clientErrorReporter}<script type="module" src="/app.js?v=${app.revision}"></script>${eventStream(app.revision)}${trustQuestion}</body></html>`,
        undefined,
        notice ? clearTrustNotice : {},
      );
      if (isPageNavigation(request)) {
        if (!isPeerApp(app)) runtime.prewarm(app);
        // Computers on an older Fleet refuse this and start the worker on the
        // first query, as before.
        else if (app.online) peers.call(app, "warm").catch(() => {});
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      runtime.log("daemon", message);
      if (response.headersSent) response.end();
      else if (request.method === "GET" && request.headers.accept?.includes("text/html")) {
        send(response, 503, unavailablePage(originFor("gate")));
      } else {
        json(response, message === keyConflict ? 409 : 500, { error: message });
      }
    }
  }

  async function admin(request: IncomingMessage, response: ServerResponse): Promise<void> {
    try {
      const url = new URL(request.url || "/", "http://localhost");
      if (url.pathname === "/health") {
        json(response, 200, { version: 2 });
        return;
      }
      if (
        setupToken &&
        url.pathname === `/s/${setupToken}` &&
        Date.now() < setupExpires &&
        request.method === "GET"
      ) {
        const ticket = gate.ticket("gate.fleet", 600_000);
        phoneTickets.add(ticket);
        send(
          response,
          200,
          phoneSetupPage({
            profileUrl: `/s/${setupToken}/fleet.mobileconfig`,
            openUrl: `${originFor("gate")}/phone?ticket=${ticket}`,
            fontUrl: `/s/${setupToken}/geist-pixel-square.woff2`,
          }),
        );
        return;
      }
      if (
        setupToken &&
        url.pathname === `/s/${setupToken}/geist-pixel-square.woff2` &&
        Date.now() < setupExpires &&
        (request.method === "GET" || request.method === "HEAD")
      ) {
        const font = headingFont();
        if (!font) {
          send(response, 404, "", "text/plain");
          return;
        }
        send(response, 200, request.method === "HEAD" ? undefined : font, "font/woff2", {
          "Cache-Control": "public, max-age=31536000, immutable",
          "Content-Length": font.length,
        });
        return;
      }
      if (
        setupToken &&
        url.pathname === `/s/${setupToken}/fleet.mobileconfig` &&
        Date.now() < setupExpires &&
        request.method === "GET"
      ) {
        send(response, 200, mobileProfile(home), "application/x-apple-aspen-config", {
          "Content-Disposition": 'attachment; filename="fleet.mobileconfig"',
        });
        return;
      }
      if (request.method === "GET" && url.pathname === FONT_ROUTE) {
        const font = headingFont();
        send(response, font ? 200 : 404, font ?? "", "font/woff2");
        return;
      }
      if (request.method === "GET" && /^\/(?:$|s(?:\/|$)|setup(?:\/|$))/.test(url.pathname)) {
        send(response, 403, setupLinkPage());
        return;
      }
      if (!sameSecret(request.headers.authorization, `Bearer ${config!.adminToken}`)) {
        json(response, 403, { error: "Local Fleet authorization required." });
        return;
      }
      if (request.method !== "POST" || url.pathname !== "/rpc") {
        json(response, 404, { error: "Not found." });
        return;
      }
      const { method, args = {} } = JSON.parse(await body(request)) as {
        method: string;
        args?: Record<string, unknown>;
      };
      if (method === "list") {
        json(response, 200, [...appList(), ...(await proxyList()).map(proxyView)]);
        return;
      }
      if (method === "announce") {
        json(response, 200, announceNow ? await announceNow() : {});
        return;
      }
      if (method === "invite") {
        json(response, 200, peers.invite({ ...config!, httpsPort }, authority(home).pem));
        return;
      }
      if (method === "inviteCode") {
        json(response, 200, peers.inviteCode({ ...config!, httpsPort }, authority(home).pem));
        return;
      }
      if (method === "approveJoin") {
        const approved = peers.approveJoin(
          args.code,
          { ...config!, httpsPort },
          authority(home).pem,
        );
        if (!approved) {
          json(response, 404, { error: "Unknown or expired join request." });
          return;
        }
        json(response, 200, approved);
        return;
      }
      if (method === "peers") {
        json(response, 200, peers.computers());
        return;
      }
      if (method === "peerRemove") {
        const id = typeof args.id === "string" ? args.id : "";
        if (!/^[0-9a-f-]{36}$/i.test(id) || !peers.remove(id)) {
          json(response, 404, { error: "Unknown Fleet computer." });
          return;
        }
        json(response, 200, { removed: true, id });
        return;
      }
      if (method === "pair") {
        json(response, 200, { code: gate.pair() });
        return;
      }
      if (method === "browser") {
        const appName = typeof args.app === "string" ? args.app : "";
        if (appName && !routeExists(appName)) {
          json(response, 404, { error: "Unknown app, service, or alias." });
          return;
        }
        json(response, 200, {
          url: `${originFor("gate")}/__fleet/claim?ticket=${gate.ticket("gate.fleet")}&app=${encodeURIComponent(appName)}`,
        });
        return;
      }
      if (method === "gateSessions") {
        json(response, 200, gate.sessions());
        return;
      }
      if (method === "gateRevoke") {
        const id = typeof args.id === "string" ? args.id : "";
        if (!/^[0-9a-f]{12}$/.test(id) || !gate.revoke(id)) {
          json(response, 404, { error: "Unknown Gate session." });
          return;
        }
        json(response, 200, { revoked: true, id });
        return;
      }
      if (method === "reset") {
        gate.reset();
        for (const client of eventClients) client.end();
        json(response, 200, { reset: true });
        return;
      }
      if (method === "setup") {
        phoneTickets.clear();
        phoneRouteClosed = true;
        setupToken = setupSecret();
        setupExpires = Date.now() + 900_000;
        json(response, 200, {
          path: `/s/${setupToken}`,
          expires: setupExpires,
        });
        return;
      }
      if (method === "rollback") {
        const app = runtime.find(String(args.app || ""));
        if (!app) throw new Error("Run rollback on the computer that hosts the app.");
        json(response, 200, await runtime.rollback(app));
        return;
      }
      if (method === "doctor") {
        const service = (await proxyList()).find((item) => item.name === args.app);
        if (service) {
          json(response, 200, [
            service.up
              ? { check: "service", ok: true, detail: service.target ?? "on another computer" }
              : {
                  check: "service",
                  ok: false,
                  error:
                    service.online === false
                      ? "Its computer is offline."
                      : `Nothing answers at ${service.target ?? "its address"}. Start the service.`,
                },
          ]);
          return;
        }
        const app = appFor(String(args.app || ""));
        if (!app) {
          json(response, 404, { error: "Unknown app." });
          return;
        }
        json(
          response,
          200,
          isPeerApp(app) ? await peers.call(app, "doctor") : await checkBuild(runtime, app),
        );
        return;
      }
      if (method === "inspect") {
        const service = (await proxyList()).find((item) => item.name === args.app);
        if (service) {
          json(response, 200, proxyView(service));
          return;
        }
        const app = appFor(String(args.app || ""));
        if (!app) {
          json(response, 404, { error: "Unknown app." });
          return;
        }
        if (args.wait === true && !isPeerApp(app)) await runtime.settleBuild(app);
        const current = appList().find((item) => item.id === app.id);
        if (!current) {
          json(response, 404, { error: "Unknown app." });
          return;
        }
        json(response, 200, inspectApp(current));
        return;
      }
      if (method === "emit") {
        const result = runtime.emitEvent("cli", args.topic as string, args.payload, 0, {
          notifyPeers: false,
        });
        let peerTargets: Array<{ app: string; handler: string }> = [];
        if (!result.dropped) {
          const eventMeta: EventMeta = {
            id: result.eventId,
            topic: result.topic,
            source: result.source,
            at: result.at,
            depth: 0,
          };
          peerTargets =
            config!.mode === "node"
              ? await forwardEventToGateway(eventMeta, args.payload)
              : await forwardEventToPeers(eventMeta, args.payload);
        }
        json(response, 200, {
          ...result,
          matched: result.matched + peerTargets.length,
          targets: [...result.targets, ...peerTargets],
        });
        return;
      }
      if (method === "events") {
        const status = runtime.eventsStatus();
        const subscriptions: Array<{ pattern: string; app: string; peer?: string }> = [
          ...status.subscriptions,
        ];
        for (const peerApp of peers.list()) {
          for (const pattern of peerApp.operations.events || []) {
            subscriptions.push({ pattern, app: peerApp.name, peer: peerApp.peer });
          }
        }
        subscriptions.sort(
          (a, b) => a.pattern.localeCompare(b.pattern) || a.app.localeCompare(b.app),
        );
        json(response, 200, { ...status, subscriptions });
        return;
      }
      if (method === "call" || method === "keyedMutation") {
        const app = appFor(String(args.app || ""));
        if (!app) {
          json(response, 404, { error: "Unknown app." });
          return;
        }
        const kind = args.kind as OperationKind;
        const idempotencyKey =
          method === "keyedMutation" ? mutationKey(kind, args.idempotencyKey) : undefined;
        const name = String(args.name || "");
        const syntheticEvent =
          kind === "events"
            ? {
                id: randomUUID(),
                topic: name,
                source: "cli",
                at: new Date().toISOString(),
                depth: 0,
              }
            : undefined;
        json(
          response,
          200,
          isPeerApp(app)
            ? await peers.call(app, method, args)
            : {
                value: await runtime.call(app, kind, name, args.input, {
                  event: syntheticEvent,
                  idempotencyKey,
                }),
              },
        );
        return;
      }
      json(response, 400, { error: "Unknown agent command." });
    } catch (error) {
      if (!response.headersSent) {
        json(response, 500, {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  const cleanup = async () => {
    if (closed) return;
    closed = true;
    for (const client of eventClients) client.end();
    if (announceTimer) clearInterval(announceTimer);
    if (streamTimer) clearInterval(streamTimer);
    await runtime.close();
    await Promise.all([...servers.map((s) => s.close()), ...dnsServers.map((s) => s.close())]);
    fs.rmSync(path.join(home, "running.json"), { force: true });
    unlock();
  };

  try {
    authority(home);
    const hosts = options.hosts || [...new Set(["127.0.0.1", ...(config.addresses || [])])];
    for (const host of config.mode === "node" ? [] : hosts) {
      const wrapped = createTlsHttpServer(
        {
          ...leaf(home, "gate.fleet"),
          minVersion: "TLSv1.2",
          SNICallback: (name, callback) => {
            const normalized = name.toLowerCase();
            if (!known(normalized)) {
              callback(new Error("Unknown Fleet app."));
              return;
            }
            try {
              callback(null, context(normalized));
            } catch (error) {
              callback(error instanceof Error ? error : new Error(String(error)));
            }
          },
        },
        (req, res) => {
          void handle(req, res);
        },
        // The 5 second default makes a tap after a short pause wait for a new
        // TCP and TLS handshake. Browsers keep idle connections for minutes.
        { requestTimeout: 20_000, headersTimeout: 10_000, keepAliveTimeout: 300_000 },
        undefined,
        upgrade,
      );
      servers.push(wrapped);
      const bound = await listenNet(wrapped.server, options.httpsPort ?? httpsPort, host);
      if (!httpsPort || options.httpsPort === 0) httpsPort = bound;
      if (!options.noDns) {
        dnsServers.push(
          await startDNS({
            host,
            port: options.dnsPort ?? config.dnsPort ?? 53,
            addresses: config.addresses,
            names: () =>
              new Set([
                "gate.fleet",
                trustCheckHost,
                ...appList().map((app) => `${app.name}.fleet`),
                ...aliases().map((alias) => `${alias.name}.fleet`),
                ...proxies().map((proxy) => `${proxy.name}.fleet`),
                ...peers.proxies().map((proxy) => `${proxy.name}.fleet`),
              ]),
          }),
        );
      }
    }
    const local = http.createServer((req, res) => {
      void admin(req, res);
    });
    servers.push(wrapHttpServer(local));
    local.requestTimeout = 15_000;
    const adminPort = await listenNet(
      local,
      options.adminPort ?? config.adminPort ?? 42173,
      "127.0.0.1",
    );
    const running = {
      version: pkg.version,
      pid: process.pid,
      httpsPort,
      adminPort,
      setupPath: `/s/${setupToken}`,
      started: new Date().toISOString(),
    };
    write(path.join(home, "running.json"), running);
    if (config.mode === "node" && config.gateway) {
      const gateway = config.gateway;
      const node = createTlsHttpServer(
        { ...leaf(home, "gate.fleet"), minVersion: "TLSv1.2" },
        (request, response) => {
          void (async () => {
            try {
              if (request.headers[proxyNameHeader] !== undefined) {
                await serveNodeProxy(request, response);
                return;
              }
              if (
                request.method !== "POST" ||
                request.url !== "/node" ||
                !sameSecret(request.headers.authorization, `Bearer ${config.nodeToken}`)
              ) {
                json(response, 403, { error: "Fleet computer authorization required." });
                return;
              }
              const { method, args = {} } = JSON.parse(await body(request)) as {
                method: string;
                args?: Record<string, unknown>;
              };
              if (method === "probe") {
                json(response, 200, { id: config.nodeId });
                return;
              }
              if (method === "event") {
                const incoming = args.event as EventMeta | undefined;
                if (
                  !incoming ||
                  typeof incoming.id !== "string" ||
                  !incoming.id ||
                  incoming.id.length > 128 ||
                  typeof incoming.source !== "string" ||
                  !incoming.source ||
                  incoming.source.length > 128 ||
                  typeof incoming.at !== "string" ||
                  incoming.at.length > 64 ||
                  Number.isNaN(Date.parse(incoming.at)) ||
                  typeof incoming.depth !== "number" ||
                  !Number.isInteger(incoming.depth) ||
                  incoming.depth < 0 ||
                  incoming.depth > MAX_EVENT_DEPTH
                ) {
                  json(response, 400, { error: "Invalid peer event." });
                  return;
                }
                const topic = validateEventTopic(incoming.topic);
                json(
                  response,
                  200,
                  runtime.emitEvent(incoming.source, topic, args.payload, incoming.depth, {
                    notifyPeers: false,
                    eventId: incoming.id,
                    at: incoming.at,
                  }),
                );
                return;
              }
              const app = runtime.find(String(args.app || ""));
              if (!app) {
                json(response, 404, { error: "Unknown app on this computer." });
                return;
              }
              if (method === "call" || method === "keyedMutation") {
                jsonValue(
                  response,
                  await runtime.callEncoded(
                    app,
                    args.kind as OperationKind,
                    String(args.name || ""),
                    args.input,
                    {
                      idempotencyKey:
                        method === "keyedMutation"
                          ? mutationKey(String(args.kind), args.idempotencyKey)
                          : undefined,
                    },
                  ),
                  app.dataVersion,
                );
                return;
              }
              if (method === "doctor") {
                json(response, 200, await checkBuild(runtime, app));
                return;
              }
              if (method === "warm") {
                runtime.prewarm(app);
                json(response, 200, { warming: true });
                return;
              }
              if (method === "asset" && typeof args.publicPath === "string") {
                const asset = publicAsset(
                  app,
                  args.publicPath,
                  typeof args.ifNoneMatch === "string" ? args.ifNoneMatch : undefined,
                );
                if (!asset) {
                  json(response, 200, { status: 404 });
                  return;
                }
                await sendPublic(response, asset, {
                  head: args.head === true,
                  peer: true,
                });
                return;
              }
              if (method === "client-error") {
                const message = clientErrorMessage(args.message);
                if (!message) {
                  json(response, 400, { error: "Send a client error message." });
                  return;
                }
                runtime.log(app.id, `Client error: ${message}`);
                json(response, 200, { logged: true });
                return;
              }
              if (
                method === "asset" &&
                typeof args.file === "string" &&
                ["app.js", "app.css"].includes(args.file)
              ) {
                const type = args.file.endsWith(".css") ? "text/css" : "text/javascript";
                const revision = app.revision || "";
                const etag = `"${revision}"`;
                if (args.ifNoneMatch === etag) {
                  json(response, 200, { status: 304, type, data: "", revision, etag });
                  return;
                }
                const file = app.buildDir ? path.join(app.buildDir, args.file) : "";
                const requested =
                  args.encoding === "br" || args.encoding === "gzip" ? args.encoding : "";
                const suffix = requested === "br" ? "br" : requested === "gzip" ? "gz" : "";
                const compressed = suffix && file ? appAsset(app, `${file}.${suffix}`) : undefined;
                const data = compressed || (file ? appAsset(app, file) : undefined);
                json(response, 200, {
                  status: data ? 200 : 404,
                  type,
                  data: args.head === true ? "" : (data?.toString("base64") ?? ""),
                  ...(compressed ? { encoding: requested } : {}),
                  revision,
                  etag,
                });
                return;
              }
              json(response, 400, { error: "Unknown computer operation." });
            } catch (error) {
              if (response.headersSent) response.end();
              else {
                json(response, 500, {
                  error: error instanceof Error ? error.message : String(error),
                });
              }
            }
          })();
        },
        {},
        undefined,
        (request, socket, head) => {
          const route = nodeProxy(request);
          if (!route) refuseUpgrade(socket, "502 Bad Gateway");
          else {
            pipeUpgrade(request, socket, head, connectTarget(route.proxy.target), route.headers);
          }
        },
      );
      servers.push(node);
      const nodeHost = config.addresses.find((a) => a.includes(".")) || "127.0.0.1";
      const nodePort = await listenNet(
        node.server,
        options.nodePort ?? config.nodePort ?? 42174,
        nodeHost,
      );
      const registerWithGateway = async () => {
        const services = await health.states(proxies(), 5000);
        const result = (await peerRequest(
          {
            ...gateway,
            token: gateway.joinToken || config.nodeToken || "",
            route: "/__fleet/peers/register",
          },
          "register",
          {
            id: config.nodeId,
            address: nodeHost,
            port: nodePort,
            ca: authority(home).pem,
            token: config.nodeToken,
            apps: runtime.list(),
            proxies: services.map(({ name, up }) => ({ name, up })),
          },
        )) as { registered?: boolean; refusedProxies?: string[] };
        if (gateway.joinToken) {
          delete gateway.joinToken;
          write(path.join(home, "config.json"), config);
        }
        return result;
      };
      announceNow = registerWithGateway;
      let lastRefusal = "";
      let announceAgain = false;
      const announce = async () => {
        if (closed) return;
        if (announcing) {
          announceAgain = true;
          return;
        }
        announcing = true;
        try {
          const { refusedProxies = [] } = await registerWithGateway();
          const refusal = refusedProxies.join(", ");
          if (refusal && refusal !== lastRefusal) {
            runtime.log("daemon", `The gateway already uses these service names: ${refusal}`);
          }
          lastRefusal = refusal;
        } catch (error) {
          runtime.log(
            "daemon",
            `Computer registration: ${error instanceof Error ? error.message : String(error)}`,
          );
        } finally {
          announcing = false;
          if (announceAgain) {
            announceAgain = false;
            void announce();
          }
        }
      };
      runtime.onData(() => {
        void announce();
      });
      announceTimer = setInterval(() => {
        void announce();
      }, options.announceMs ?? 3000);
      announceTimer.unref();
      await runtime.tick();
      await runtime.settleBuilds();
      await runtime.tick();
      await announce();
      // An edit should reload open pages now, not at the next heartbeat.
      runtime.onRevision(() => {
        void announce();
      });
    } else {
      await runtime.tick();
      await runtime.settleBuilds();
      await runtime.tick();
    }
    return { ...running, dnsPort: dnsServers[0]?.port, runtime, gate, close: cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}
