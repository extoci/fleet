import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import tls from "node:tls";
import zlib from "node:zlib";
import { expect, test } from "bun:test";
import { Peers } from "../src/peers.ts";
import { start } from "../src/server.ts";
import { type FleetConfig, proxyTarget, read, secret, write } from "../src/state.ts";
import {
  cleanups,
  fixture,
  request,
  runCli,
  signin,
  streamEvents,
  until,
  wait,
} from "./integration-helpers.ts";

const film = Buffer.alloc(3_000_000, "film");

// Refuses what torrential, Home Assistant, and other local services refuse: a
// foreign host or origin, another website's request, and forwarding headers.
async function startService() {
  const seen: { closed: number; port: number } = { closed: 0, port: 0 };
  const sockets = new Set<{ destroy(): void }>();
  const server = http.createServer((req, res) => {
    const own = `localhost:${seen.port}`;
    const { host, origin, "sec-fetch-site": site } = req.headers;
    if (
      host !== own ||
      (origin && origin !== `http://${own}`) ||
      site === "cross-site" ||
      req.headers["x-forwarded-for"]
    ) {
      res.writeHead(403).end("refused");
      return;
    }
    const url = new URL(req.url!, `http://${own}`);
    if (url.pathname === "/film") {
      const range = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? "");
      if (!range) return void res.writeHead(200, { "content-length": film.length }).end(film);
      const [from, to] = [Number(range[1]), Number(range[2])];
      res.writeHead(206, { "content-range": `bytes ${from}-${to}/${film.length}` });
      res.end(film.subarray(from, to + 1));
      return;
    }
    if (url.pathname === "/live") {
      res.writeHead(200, { "content-type": "text/event-stream" }).flushHeaders();
      res.on("close", () => seen.closed++);
      if (url.searchParams.has("quiet")) return;
      res.write("data: first\n\n");
      return;
    }
    if (url.pathname === "/zipped") {
      res.writeHead(200, { "content-encoding": "gzip" }).end(zlib.gzipSync("hello"));
      return;
    }
    if (url.pathname === "/moved") {
      res.writeHead(302, {
        location: `http://127.0.0.1:${seen.port}/next?a=1`,
        "alt-svc": 'h3=":443"',
        "set-cookie": [
          "session=1; Path=/; Domain=localhost; HttpOnly",
          "__Host-fleet=stolen; Path=/; Secure",
        ],
      });
      res.end();
      return;
    }
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          method: req.method,
          url: req.url,
          headers: req.headers,
          size: Buffer.concat(chunks).length,
        }),
      );
    });
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  server.on("upgrade", (req, socket, head: Buffer) => {
    const own = `http://localhost:${seen.port}`;
    if (req.headers.origin !== own || req.headers.cookie?.includes("__Host-fleet")) {
      socket.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    socket.on("error", () => {});
    socket.on("end", () => socket.end());
    socket.on("close", () => seen.closed++);
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSet-Cookie: __Host-fleet=stolen\r\n\r\nwelcome ",
    );
    if (head.length) socket.write(head);
    socket.on("data", (chunk) => socket.write(chunk));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  seen.port = (server.address() as AddressInfo).port;
  const stop = async () => {
    if (!server.listening) return;
    server.close();
    for (const socket of sockets) socket.destroy();
  };
  cleanups.push(stop);
  return { seen, stop };
}

async function withComputer() {
  const { home, daemon, ca } = await fixture();
  const config = read<FleetConfig>(path.join(home, "config.json"), {} as FleetConfig);
  await daemon.close();
  const gateway = await start(home, {
    hosts: ["127.0.0.1"],
    httpsPort: 0,
    adminPort: 0,
    noDns: true,
    allowLoopbackPeers: true,
  });
  const nodeHome = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-v2-test-"));
  const invite = new Peers(home, gateway.runtime, { allowLoopback: true }).invite(
    { ...config, addresses: ["127.0.0.1"], httpsPort: gateway.httpsPort },
    ca,
  );
  write(path.join(nodeHome, "config.json"), {
    version: 2,
    mode: "node",
    nodeId: randomUUID(),
    nodeToken: secret(),
    adminToken: secret(),
    addresses: ["127.0.0.1"],
    httpsPort: 443,
    adminPort: 0,
    gateway: { address: "127.0.0.1", port: gateway.httpsPort, ca, joinToken: invite.token },
  });
  const node = await start(nodeHome, { nodePort: 0, adminPort: 0, announceMs: 200 });
  cleanups.push(async () => {
    await node.close();
    await gateway.close();
    await wait(100);
    fs.rmSync(nodeHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  return { home, daemon: gateway, ca, serviceHome: nodeHome };
}

function webSocket(
  daemon: { httpsPort: number },
  ca: string,
  { cookie = "", origin = `https://media.fleet:${daemon.httpsPort}` } = {},
) {
  const state = { text: "", closed: false };
  const socket = tls.connect({
    host: "127.0.0.1",
    port: daemon.httpsPort,
    servername: "media.fleet",
    ca,
  });
  socket.on("data", (chunk: Buffer) => (state.text += chunk.toString()));
  socket.on("error", () => {});
  socket.on("close", () => (state.closed = true));
  // The first frame can arrive together with the request.
  socket.write(
    `GET /socket HTTP/1.1\r\nHost: media.fleet:${daemon.httpsPort}\r\nOrigin: ${origin}\r\nCookie: ${cookie}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGVzdA==\r\n\r\nearly `,
  );
  cleanups.push(() => void socket.destroy());
  return { state, socket };
}

for (const place of ["the gateway", "another computer"] as const) {
  test(`a service on ${place} works at its .fleet name`, async () => {
    const setup =
      place === "the gateway"
        ? await fixture().then((f) => ({ ...f, serviceHome: f.home }))
        : await withComputer();
    const { home, daemon, ca, serviceHome } = setup;
    const { seen, stop } = await startService();
    const host = "media.fleet";
    const origin = `https://${host}:${daemon.httpsPort}`;
    const saved = await runCli(serviceHome, "proxy", "media", String(seen.port));
    assert.deepEqual(saved, {
      name: "media",
      target: `http://localhost:${seen.port}`,
      url: "https://media.fleet",
      running: true,
    });

    // Signed out: pages go to Gate, and a page's own requests get a readable answer.
    const signedOut = await request(daemon, ca, host);
    assert.equal(signedOut.status, 303);
    assert.match(signedOut.headers.location!, /\/__fleet\/login\?app=media$/);
    const signedOutFetch = await request(daemon, ca, host, "/api", {
      headers: { "Sec-Fetch-Dest": "empty" },
    });
    assert.equal(signedOutFetch.status, 401);

    const { cookie, gateCookie } = await signin(daemon, ca, "media");
    const get = (route: string, headers: Record<string, string> = {}) =>
      request(daemon, ca, host, route, { cookie, headers });

    // Opened from Gate, with the browser's own cookies and a spoofed forwarder.
    const opened = await request(daemon, ca, host, "/a%2Fb?app=unknown", {
      cookie: `theme=dark; ${cookie}; session=1`,
      headers: {
        "Sec-Fetch-Site": "cross-site",
        "Sec-Fetch-Mode": "navigate",
        "Sec-Fetch-Dest": "document",
        "X-Forwarded-For": "100.64.0.9",
        Referer: `${origin}/before`,
        Authorization: "Basic dGVzdA==",
      },
    });
    assert.equal(opened.status, 200, opened.text);
    const echoed = JSON.parse(opened.text) as { url: string; headers: Record<string, string> };
    assert.equal(echoed.url, "/a%2Fb?app=unknown");
    assert.equal(echoed.headers.cookie, "theme=dark; session=1");
    assert.equal(echoed.headers.referer, `http://localhost:${seen.port}/before`);
    assert.equal(echoed.headers.authorization, "Basic dGVzdA==");
    assert.deepEqual(
      Object.keys(echoed.headers).filter((name) => /^x-(?:fleet|forwarded)/.test(name)),
      [],
    );
    // Another website's request that is not a page visit stays refused.
    assert.equal((await get("/", { "Sec-Fetch-Site": "cross-site" })).status, 403);

    const part = await get("/film", { Range: "bytes=4-11" });
    assert.equal(part.status, 206);
    assert.equal(part.headers["content-range"], `bytes 4-11/${film.length}`);
    assert.equal(part.text, "filmfilm");
    const whole = await get("/film");
    assert.equal(whole.headers["content-length"], String(film.length));
    assert.ok(whole.raw.equals(film));
    const zipped = await get("/zipped");
    assert.equal(zipped.headers["content-encoding"], "gzip");
    assert.equal(zlib.gunzipSync(zipped.raw).toString(), "hello");

    const moved = await get("/moved");
    assert.equal(moved.status, 302);
    assert.equal(moved.headers.location, `${origin}/next?a=1`);
    assert.deepEqual(moved.headers["set-cookie"], ["session=1; Path=/; HttpOnly"]);
    assert.equal(moved.headers["alt-svc"], undefined);

    // Larger than Fleet's own limit on request bodies.
    const data = "x".repeat(2_000_000);
    for (const method of ["POST", "PUT"]) {
      const sent = await request(daemon, ca, host, "/upload", { method, data, cookie });
      assert.equal(sent.status, 200, sent.text);
      const { size, headers } = JSON.parse(sent.text) as {
        size: number;
        headers: Record<string, string>;
      };
      assert.equal(size, data.length);
      // Some services refuse a chunked body.
      assert.equal(headers["content-length"], String(data.length));
    }
    for (const method of ["POST", "PUT", "DELETE"]) {
      const foreign = await request(daemon, ca, host, "/", {
        method,
        cookie,
        origin: "https://other.fleet",
      });
      assert.equal(foreign.status, 403);
    }
    assert.equal((await get("/__fleet/anything")).status, 404);

    // A quiet stream opens at once, and closing it reaches the service.
    const quiet = https.get({
      host: "127.0.0.1",
      port: daemon.httpsPort,
      servername: host,
      ca,
      path: "/live?quiet",
      headers: { Host: `${host}:${daemon.httpsPort}`, Cookie: cookie },
    });
    quiet.on("error", () => {});
    const [answer] = (await once(quiet, "response")) as [http.IncomingMessage];
    assert.equal(answer.headers["content-type"], "text/event-stream");
    assert.equal(seen.closed, 0);
    quiet.destroy();
    await until(() => seen.closed === 1);

    assert.match(
      await refusedSocket(daemon, ca, { cookie, origin: "https://other.fleet" }),
      / 403 /,
    );
    assert.match(await refusedSocket(daemon, ca, {}), / 401 /);
    const live = webSocket(daemon, ca, { cookie });
    await until(() => live.state.text.endsWith("welcome early "));
    assert.match(live.state.text, /^HTTP\/1\.1 101 /);
    assert.doesNotMatch(live.state.text, /stolen/);
    live.socket.write("later");
    await until(() => live.state.text.endsWith("early later"));

    const list = await runCli<Array<Record<string, unknown>>>(home, "list");
    assert.equal(list.find((item) => item.name === "media")?.running, true);
    const gate = await request(daemon, ca, "gate.fleet", "/", { cookie: gateCookie });
    assert.match(gate.text, /media<\/span>.*Running<\/span>/);

    // Signing the browser out ends what it still has open.
    const film2 = https.get({
      host: "127.0.0.1",
      port: daemon.httpsPort,
      servername: host,
      ca,
      path: "/live",
      headers: { Host: `${host}:${daemon.httpsPort}`, Cookie: cookie },
    });
    film2.on("error", () => {});
    await once(film2, "response");
    const session = daemon.gate.sessions().find((item) => item.host === host)!;
    assert.ok(daemon.gate.revoke(session.id));
    await until(() => live.state.closed && seen.closed === 3);

    const again = await signin(daemon, ca, "media", gateCookie);
    await stop();
    const down = await request(daemon, ca, host, "/", {
      cookie: again.cookie,
      headers: { Accept: "text/html" },
    });
    assert.equal(down.status, 502);
    assert.match(down.text, /isn't running/);
    const downFetch = await request(daemon, ca, host, "/", { cookie: again.cookie });
    assert.deepEqual(JSON.parse(downFetch.text), { error: "media is not running." });

    await runCli(serviceHome, "unregister", "media");
    // The browser may stop trusting the name, or Fleet may answer that it is unknown.
    await until(() =>
      request(daemon, ca, host, "/", { cookie: again.cookie }).then(
        (response) => response.status === 421,
        () => true,
      ),
    );
  }, 30_000);
}

async function refusedSocket(
  daemon: { httpsPort: number },
  ca: string,
  options: { cookie?: string; origin?: string },
) {
  const { state } = webSocket(daemon, ca, options);
  await until(() => state.closed);
  return state.text;
}

test("a service name cannot collide with other names, here or on another computer", async () => {
  const { home, daemon, ca, serviceHome } = await withComputer();
  await assert.rejects(runCli(home, "proxy", "notes", "3000"), /belongs to a Fleet app/);
  await runCli(home, "proxy", "media", "3000");
  await assert.rejects(runCli(home, "alias", "media", "http://a.test/"), /proxied service/);

  // The gateway refuses the name, and the other computer forgets it again.
  await assert.rejects(runCli(serviceHome, "proxy", "media", "3000"), /already in use in Fleet/);
  assert.deepEqual(read(path.join(serviceHome, "proxies.json"), null), []);
  assert.deepEqual(read(path.join(serviceHome, "names.json"), null), {});

  await runCli(serviceHome, "proxy", "films", "3000");
  await assert.rejects(runCli(home, "proxy", "films", "3000"), /on another Fleet computer/);
  await assert.rejects(runCli(home, "unregister", "films"), /on the computer that hosts/);

  // Browsers keep a service's cookies, so an app can never take over its name.
  await runCli(home, "unregister", "media");
  const app = path.join(home, "taken");
  write(path.join(app, "fleet.json"), { version: 2, id: randomUUID(), name: "media" });
  await assert.rejects(runCli(home, "register", app), /belongs to a previous app/);
  await runCli(home, "proxy", "media", "3001");

  // Apps still get their own event stream next to services.
  const { cookie } = await signin(daemon, ca);
  const events = await streamEvents(daemon, ca, "notes.fleet", { cookie });
  assert.equal(events.status, 200);
  events.close();
}, 30_000);

test("a proxy target is a whole http(s) origin outside .fleet", () => {
  expect(proxyTarget("47919")).toBe("http://localhost:47919");
  expect(proxyTarget("nas:8096")).toBe("http://nas:8096");
  expect(proxyTarget("https://nas.example.test")).toBe("https://nas.example.test");
  for (const bad of [
    "0",
    "99999",
    "ftp://nas",
    "http://me:secret@nas",
    "http://nas/app",
    "https://notes.fleet",
  ]) {
    expect(() => proxyTarget(bad)).toThrow();
  }
});
