import http, {
  type IncomingHttpHeaders,
  type IncomingMessage,
  type OutgoingHttpHeaders,
  type RequestOptions,
  type ServerResponse,
} from "node:http";
import https from "node:https";
import net from "node:net";
import type { Duplex } from "node:stream";
import tls from "node:tls";
import type { FleetProxy } from "./state.ts";

// Between computers, the gateway sends a browser's request as is, plus these.
// The other computer checks the token and then talks to the service itself.
export const proxyTokenHeader = "x-fleet-node-token";
export const proxyNameHeader = "x-fleet-proxy";
export const proxyOriginHeader = "x-fleet-proxy-origin";
/** Set when Fleet, not the service, answers for a service that is down. */
export const proxyDownHeader = "x-fleet-proxy-down";

const CONNECT_MS = 10_000;
const MAX_UPGRADE_HEAD = 64 * 1024;

const hopByHop = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

/** The service could not be reached, and nothing was sent to the browser. */
export class ProxyUnreachable extends Error {}

function endToEnd(headers: IncomingHttpHeaders): OutgoingHttpHeaders {
  const listed = String(headers.connection ?? "")
    .toLowerCase()
    .split(",")
    .map((name) => name.trim());
  return Object.fromEntries(
    Object.entries(headers).filter(
      ([name, value]) => value !== undefined && !hopByHop.has(name) && !listed.includes(name),
    ),
  );
}

const isFleetCookie = (cookie: string) => /^\s*__Host-fleet/i.test(cookie);

/**
 * The headers a service may see. Fleet's own cookies stay here. No forwarding
 * headers are added: many services distrust a client that sends them.
 */
export function browserHeaders(request: IncomingMessage): OutgoingHttpHeaders {
  const headers = endToEnd(request.headers);
  for (const name of Object.keys(headers)) {
    if (/^(?:x-forwarded-|x-fleet-|forwarded$|x-real-ip$|expect$)/.test(name)) delete headers[name];
  }
  const cookies = (request.headers.cookie ?? "").split(";").filter((c) => c && !isFleetCookie(c));
  if (cookies.length) headers.cookie = cookies.join(";").trim();
  else delete headers.cookie;
  // Opening a service from Gate is a cross-site navigation, which services that
  // guard against other websites refuse. To them it is a person opening a page.
  if (
    request.method === "GET" &&
    headers["sec-fetch-mode"] === "navigate" &&
    headers["sec-fetch-dest"] === "document"
  ) {
    headers["sec-fetch-site"] = "none";
  }
  return headers;
}

/** Makes a request look like one made on the service's own origin. */
export function toTarget(
  headers: OutgoingHttpHeaders,
  target: string,
  publicOrigin: string,
): OutgoingHttpHeaders {
  const result: OutgoingHttpHeaders = { ...headers, host: new URL(target).host };
  if (result.origin === publicOrigin) result.origin = target;
  const { referer } = result;
  if (typeof referer === "string" && `${referer}/`.startsWith(`${publicOrigin}/`)) {
    result.referer = target + referer.slice(publicOrigin.length);
  }
  return result;
}

const loopbackNames = new Set(["localhost", "127.0.0.1", "[::1]"]);

function publicLocation(location: string, target: string, publicOrigin: string): string {
  const url = /^https?:\/\//i.test(location) ? URL.parse(location) : null;
  if (!url) return location;
  const own = new URL(target);
  const sameHost =
    url.hostname === own.hostname ||
    (loopbackNames.has(url.hostname) && loopbackNames.has(own.hostname));
  if (!sameHost || url.port !== own.port || url.protocol !== own.protocol) return location;
  return publicOrigin + url.pathname + url.search + url.hash;
}

function publicCookies(cookies: string[]): string[] {
  return cookies
    .filter((cookie) => !isFleetCookie(cookie))
    .map((cookie) => cookie.replace(/;\s*domain=[^;]*/gi, ""));
}

export function toBrowser(
  headers: IncomingHttpHeaders,
  target: string,
  publicOrigin: string,
): OutgoingHttpHeaders {
  const result = endToEnd(headers);
  // It would send browsers to a port that Gate does not guard.
  delete result["alt-svc"];
  if (typeof result.location === "string") {
    result.location = publicLocation(result.location, target, publicOrigin);
  }
  if (headers["set-cookie"]) {
    const cookies = publicCookies(headers["set-cookie"]);
    if (cookies.length) result["set-cookie"] = cookies;
    else delete result["set-cookie"];
  }
  return result;
}

/**
 * Streams a request to `options` and its answer back, in both directions at the
 * reader's pace. Rejects with ProxyUnreachable if there was no answer.
 */
export function pipeRequest(
  request: IncomingMessage,
  response: ServerResponse,
  options: RequestOptions & { protocol: string },
  mapHeaders: (incoming: IncomingMessage) => OutgoingHttpHeaders | null,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const upstream = (options.protocol === "https:" ? https : http).request({
      ...options,
      method: request.method,
      path: request.url,
    });
    const timer = setTimeout(
      () => upstream.destroy(new Error("The connection timed out.")),
      CONNECT_MS,
    );
    upstream.once("socket", (socket) => {
      socket.setKeepAlive(true, 30_000);
      const connected = () => clearTimeout(timer);
      if (!socket.connecting) connected();
      else socket.once("connect", connected);
    });
    upstream.once("response", (incoming) => {
      clearTimeout(timer);
      const headers = mapHeaders(incoming);
      if (!headers) {
        incoming.resume();
        reject(new ProxyUnreachable("The service is not running."));
        return;
      }
      response.writeHead(incoming.statusCode ?? 502, incoming.statusMessage, headers);
      // Events and other slow streams should open before their first bytes.
      response.flushHeaders();
      // A cut-off answer must not look complete.
      incoming.once("error", () => response.destroy());
      incoming.once("aborted", () => response.destroy());
      incoming.pipe(response);
    });
    upstream.on("error", (error) => {
      clearTimeout(timer);
      if (response.headersSent) response.destroy();
      else reject(new ProxyUnreachable(error.message, { cause: error }));
    });
    // The person closed the page or sought elsewhere. Let the service stop too.
    response.once("close", () => {
      clearTimeout(timer);
      if (!response.writableFinished) upstream.destroy();
      resolve();
    });
    if (request.headers["content-length"] || request.headers["transfer-encoding"]) {
      request.pipe(upstream);
    } else {
      upstream.end();
    }
  });
}

export function targetOptions(target: string): RequestOptions & { protocol: string } {
  const url = new URL(target);
  return {
    protocol: url.protocol,
    hostname: url.hostname.replace(/^\[|\]$/g, ""),
    port: url.port || (url.protocol === "https:" ? 443 : 80),
    // Reusing a connection the service is about to close would fail a request.
    agent: false,
  };
}

export function connectTarget(target: string): net.Socket {
  const { hostname, port, protocol } = targetOptions(target);
  const host = String(hostname);
  if (protocol !== "https:") return net.connect({ host, port: Number(port) });
  return tls.connect({
    host,
    port: Number(port),
    ALPNProtocols: ["http/1.1"],
    ...(net.isIP(host) ? {} : { servername: host }),
  });
}

export function refuseUpgrade(socket: Duplex, status: string): void {
  socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

function serializeHead(first: string, headers: OutgoingHttpHeaders): string {
  const lines = Object.entries(headers).flatMap(([name, value]) =>
    (Array.isArray(value) ? value : [value]).map((item) => `${name}: ${String(item)}`),
  );
  return `${[first, ...lines].join("\r\n")}\r\n\r\n`;
}

/**
 * Carries a WebSocket. `upstream` is a new, still connecting socket. The reply's
 * head loses any cookie that would replace Fleet's own.
 */
export function pipeUpgrade(
  request: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  upstream: net.Socket,
  headers: OutgoingHttpHeaders,
): void {
  const timer = setTimeout(() => upstream.destroy(new Error("Timed out.")), CONNECT_MS);
  let answered = false;
  let received = Buffer.alloc(0);
  const ready = upstream instanceof tls.TLSSocket ? "secureConnect" : "connect";
  upstream.once(ready, () => {
    clearTimeout(timer);
    upstream.setKeepAlive(true, 30_000);
    upstream.setNoDelay(true);
    upstream.write(
      Buffer.concat([
        // Header values arrive as latin1.
        Buffer.from(
          serializeHead(`GET ${request.url} HTTP/1.1`, {
            ...headers,
            connection: "Upgrade",
            upgrade: request.headers.upgrade,
          }),
          "latin1",
        ),
        head,
      ]),
    );
  });
  const onData = (chunk: Buffer) => {
    received = Buffer.concat([received, chunk]);
    const end = received.indexOf("\r\n\r\n");
    if (end === -1) {
      if (received.length > MAX_UPGRADE_HEAD) upstream.destroy(new Error("Invalid reply."));
      return;
    }
    answered = true;
    upstream.off("data", onData);
    const lines = received
      .subarray(0, end)
      .toString("latin1")
      .split("\r\n")
      .flatMap((line) => {
        const cookie = /^set-cookie:\s*(.*)$/i.exec(line);
        return cookie ? publicCookies([cookie[1]!]).map((c) => `Set-Cookie: ${c}`) : [line];
      });
    socket.write(Buffer.from(`${lines.join("\r\n")}\r\n\r\n`, "latin1"));
    const rest = received.subarray(end + 4);
    if (rest.length) socket.write(rest);
    upstream.pipe(socket);
    socket.pipe(upstream);
  };
  upstream.on("data", onData);
  const fail = () => {
    clearTimeout(timer);
    if (answered) socket.destroy();
    else if (!socket.destroyed) refuseUpgrade(socket, "502 Bad Gateway");
  };
  upstream.on("error", fail);
  upstream.once("close", fail);
  socket.on("error", () => upstream.destroy());
  socket.once("close", () => {
    clearTimeout(timer);
    upstream.destroy();
  });
}

export function reachable(target: string, timeout = 800): Promise<boolean> {
  return new Promise((resolve) => {
    const { hostname, port } = targetOptions(target);
    const socket = net.connect({ host: String(hostname), port: Number(port) });
    const finish = (up: boolean) => {
      clearTimeout(timer);
      socket.destroy();
      resolve(up);
    };
    const timer = setTimeout(() => finish(false), timeout);
    socket.once("connect", () => finish(true));
    socket.on("error", () => finish(false));
  });
}

/** Whether each service takes connections, checked again after `maxAge`. */
export class ProxyHealth {
  private checks = new Map<string, { at: number; up: Promise<boolean> }>();

  up(target: string, maxAge = 0): Promise<boolean> {
    const known = this.checks.get(target);
    if (known && Date.now() - known.at < maxAge) return known.up;
    const up = reachable(target);
    this.checks.set(target, { at: Date.now(), up });
    return up;
  }

  async states(proxies: FleetProxy[], maxAge = 0): Promise<Array<FleetProxy & { up: boolean }>> {
    const targets = new Set(proxies.map((proxy) => proxy.target));
    for (const target of this.checks.keys()) if (!targets.has(target)) this.checks.delete(target);
    return Promise.all(
      proxies.map(async (proxy) => ({ ...proxy, up: await this.up(proxy.target, maxAge) })),
    );
  }
}
