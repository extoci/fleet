import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { test } from "bun:test";
import { authority, leaf } from "../src/certificates.ts";
import {
  buildSshInviteArgs,
  discoverGateway,
  fetchInviteViaSsh,
  isJoinCode,
  probeGateway,
  redeemJoinCode,
  REMOTE_SSH_INVITE_COMMAND,
  requestApprovalJoin,
} from "../src/join.ts";
import { caFingerprint, type PeerRecord, Peers } from "../src/peers.ts";
import { start } from "../src/server.ts";
import { type FleetConfig, read } from "../src/state.ts";
import { cleanups, cli, fixture, request, runCli, signin, until } from "./integration-helpers.ts";

const exec = promisify(execFile);

test("discoverGateway prefers gate.fleet DNS, falls back to tailscale peers, and handles ambiguity", async () => {
  const { daemon, ca } = await fixture();
  const expectedFingerprint = caFingerprint(ca);

  // 1. Discovers via gate.fleet DNS lookup
  const viaDns = await discoverGateway({
    port: daemon.httpsPort,
    allowLoopback: true,
    lookup: async (host) => (host === "gate.fleet" ? "127.0.0.1" : null),
    tailscalePeers: () => [],
  });
  assert.equal(viaDns.address, "127.0.0.1");
  assert.equal(viaDns.port, daemon.httpsPort);
  assert.equal(viaDns.fingerprint, expectedFingerprint);

  // 2. Falls back to Tailscale peers when DNS fails
  const viaPeers = await discoverGateway({
    port: daemon.httpsPort,
    allowLoopback: true,
    lookup: async () => null,
    tailscalePeers: () => [{ address: "100.64.0.10", hostName: "gateway-box" }],
    probe: async (_addr, port, meta) =>
      probeGateway("127.0.0.1", port, { allowLoopback: true, ...meta }),
  });
  assert.equal(viaPeers.hostName, "gateway-box");
  assert.equal(viaPeers.fingerprint, expectedFingerprint);

  // 3. Rejects cleanly if multiple gateways respond
  await assert.rejects(
    () =>
      discoverGateway({
        port: daemon.httpsPort,
        allowLoopback: true,
        lookup: async () => null,
        tailscalePeers: () => [
          { address: "100.64.0.10", hostName: "alpha" },
          { address: "100.64.0.11", hostName: "beta" },
        ],
        probe: async (addr, port, meta) => ({
          address: addr,
          port,
          ca,
          fingerprint: expectedFingerprint,
          ...meta,
        }),
      }),
    /Found multiple Fleet gateways.*alpha.*beta/,
  );

  // 4. Explicit --host target works
  const explicit = await discoverGateway({
    host: `127.0.0.1:${daemon.httpsPort}`,
    allowLoopback: true,
  });
  assert.equal(explicit.address, "127.0.0.1");
  assert.equal(explicit.port, daemon.httpsPort);
});

test("Option C: short pairing code via fleet invite and fleet join", async () => {
  const { home: gatewayHome, daemon, ca } = await fixture();
  const nodeHome = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-v2-node-"));
  cleanups.push(() => fs.rmSync(nodeHome, { recursive: true, force: true }));

  const generated = await runCli<{ code: string; expires: number; fingerprint: string }>(
    gatewayHome,
    "invite",
  );
  assert.equal(isJoinCode(generated.code), true);
  assert.equal(generated.fingerprint, caFingerprint(ca));

  const joined = await runCli<{
    joined: boolean;
    method: string;
    gateway: { address: string; port: number; fingerprint: string };
    nodeId: string;
  }>(nodeHome, "join", generated.code, "--host", `127.0.0.1:${daemon.httpsPort}`, "--local");
  assert.equal(joined.joined, true);
  assert.equal(joined.method, "code");
  assert.equal(joined.gateway.fingerprint, caFingerprint(ca));

  const nodeConfig = read<FleetConfig | null>(path.join(nodeHome, "config.json"), null);
  assert.equal(nodeConfig?.mode, "node");
  assert.equal(nodeConfig?.gateway?.ca, ca);
  assert.equal(nodeConfig?.gateway?.port, daemon.httpsPort);

  // Same code cannot be reused
  const gateway = await discoverGateway({
    host: `127.0.0.1:${daemon.httpsPort}`,
    allowLoopback: true,
  });
  await assert.rejects(
    () => redeemJoinCode(gateway, generated.code, { allowLoopback: true }),
    /invalid, expired, or has been used/i,
  );
});

test("Option A: browser approval in Fleet Gate (including login redirect and deny)", async () => {
  const { daemon, ca } = await fixture();
  const gateway = await discoverGateway({
    host: `127.0.0.1:${daemon.httpsPort}`,
    allowLoopback: true,
  });

  // Start an approval join request in the background
  let pendingCode = "";
  let pendingUrl = "";
  const joinPromise = requestApprovalJoin(gateway, {
    hostname: "test-laptop",
    pollIntervalMs: 50,
    timeoutMs: 5_000,
    allowLoopback: true,
    onPending: (info) => {
      pendingCode = info.code;
      pendingUrl = info.approveUrl;
    },
  });

  // Wait briefly for onPending to fire
  while (!pendingCode) await new Promise((r) => setTimeout(r, 20));
  assert.equal(isJoinCode(pendingCode), true);
  assert.ok(pendingUrl.includes(`/join?code=${encodeURIComponent(pendingCode)}`));

  // Unauthenticated visit to /join?code=... redirects to Gate login preserving next
  const unauth = await request(daemon, ca, "gate.fleet", `/join?code=${pendingCode}`);
  assert.equal(unauth.status, 303);
  assert.match(String(unauth.headers.location), /\/__fleet\/login\?next=%2Fjoin%3Fcode%3D/);

  // Sign into Gate and view the /join confirmation page
  const { gateCookie: cookie } = await signin(daemon, ca);
  const confirmPage = await request(daemon, ca, "gate.fleet", `/join?code=${pendingCode}`, {
    cookie,
  });
  assert.equal(confirmPage.status, 200);
  assert.match(confirmPage.text, /test-laptop/);
  assert.match(confirmPage.text, new RegExp(pendingCode));
  assert.match(confirmPage.text, new RegExp(caFingerprint(ca)));

  // Approve via Gate POST
  const approved = await request(daemon, ca, "gate.fleet", "/join", {
    method: "POST",
    cookie,
    data: `code=${encodeURIComponent(pendingCode)}&action=approve`,
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
  });
  assert.equal(approved.status, 200);
  assert.match(approved.text, /approved/i);

  // Joining computer receives the invite
  const invite = await joinPromise;
  assert.equal(invite.version, 2);
  assert.equal(invite.ca, ca);
  assert.ok(invite.token.length >= 32);

  // Also test deny flow
  let denyCode = "";
  const denyPromise = requestApprovalJoin(gateway, {
    hostname: "untrusted-box",
    pollIntervalMs: 50,
    timeoutMs: 5_000,
    allowLoopback: true,
    onPending: (info) => {
      denyCode = info.code;
    },
  });
  while (!denyCode) await new Promise((r) => setTimeout(r, 20));
  const denied = await request(daemon, ca, "gate.fleet", "/join", {
    method: "POST",
    cookie,
    data: `code=${encodeURIComponent(denyCode)}&action=deny`,
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
  });
  assert.equal(denied.status, 200);
  assert.match(denied.text, /denied/i);
  await assert.rejects(() => denyPromise, /denied/i);
});

test("Option A (CLI): fleet approve CODE approves a pending join request", async () => {
  const { home: gatewayHome, daemon, ca } = await fixture();
  const gateway = await discoverGateway({
    host: `127.0.0.1:${daemon.httpsPort}`,
    allowLoopback: true,
  });

  let pendingCode = "";
  const joinPromise = requestApprovalJoin(gateway, {
    hostname: "workstation",
    pollIntervalMs: 50,
    timeoutMs: 5_000,
    allowLoopback: true,
    onPending: (info) => {
      pendingCode = info.code;
    },
  });

  while (!pendingCode) await new Promise((r) => setTimeout(r, 20));
  const approved = await runCli<{ approved: boolean; code: string; hostname: string }>(
    gatewayHome,
    "approve",
    pendingCode,
  );
  assert.equal(approved.approved, true);
  assert.equal(approved.hostname, "workstation");

  const invite = await joinPromise;
  assert.equal(invite.ca, ca);
});

test("Option B: fleet invite --stdout and fetchInviteViaSsh", async () => {
  const { home: gatewayHome, daemon, ca } = await fixture();

  // Verify fleet invite --stdout outputs raw JSON invite
  const { stdout } = await exec(
    process.execPath,
    [cli, "--home", gatewayHome, "invite", "--stdout"],
    { timeout: 10_000 },
  );
  const raw = JSON.parse(stdout) as { version: number; port: number; ca: string; token: string };
  assert.equal(raw.version, 2);
  assert.equal(raw.port, daemon.httpsPort);
  assert.equal(raw.ca, ca);
  assert.ok(raw.token.length >= 32);

  // Verify fetchInviteViaSsh parses streamed stdout cleanly (using bun as a cross-platform SSH stand-in)
  const invite = await fetchInviteViaSsh("gateway-host", {
    allowLoopback: true,
    sshCommand: process.execPath,
    sshArgs: [cli, "--home", gatewayHome, "invite", "--stdout"],
  });
  assert.equal(invite.version, 2);
  assert.equal(invite.ca, ca);
  assert.equal(invite.port, daemon.httpsPort);

  // Verify SSH argument builder rejects option injection and includes option terminator + install PATH
  assert.deepEqual(buildSshInviteArgs("user@gateway-host"), [
    "--",
    "user@gateway-host",
    REMOTE_SSH_INVITE_COMMAND,
  ]);
  for (const bad of ["-G", "-oProxyCommand=id", "", "host with space"]) {
    assert.throws(() => buildSshInviteArgs(bad), /Invalid SSH target/);
    await assert.rejects(() => fetchInviteViaSsh(bad), /Invalid SSH target/);
  }

  // On POSIX, verify REMOTE_SSH_INVITE_COMMAND finds ~/.local/bin/fleet under a minimal non-interactive PATH
  if (process.platform !== "win32") {
    const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-v2-ssh-home-"));
    cleanups.push(() => fs.rmSync(fakeHome, { recursive: true, force: true }));
    const localBin = path.join(fakeHome, ".local", "bin");
    fs.mkdirSync(localBin, { recursive: true });
    const shim = path.join(localBin, "fleet");
    fs.writeFileSync(
      shim,
      `#!/bin/sh\nexec "${process.execPath}" "${cli}" --home "${gatewayHome}" "$@"\n`,
      { mode: 0o755 },
    );
    const { stdout: shimOut } = await exec("/bin/sh", ["-c", REMOTE_SSH_INVITE_COMMAND], {
      env: { HOME: fakeHome, PATH: "/usr/bin:/bin" },
      timeout: 10_000,
    });
    const parsed = JSON.parse(shimOut) as { version: number; ca: string };
    assert.equal(parsed.version, 2);
    assert.equal(parsed.ca, ca);
  }
});

test("CA binding: ignores server-claimed fingerprint and rejects mismatched invite CA", async () => {
  const realHome = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-v2-ca-real-"));
  const otherHome = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-v2-ca-other-"));
  cleanups.push(() => fs.rmSync(realHome, { recursive: true, force: true }));
  cleanups.push(() => fs.rmSync(otherHome, { recursive: true, force: true }));

  const realCa = authority(realHome).pem;
  const realLeaf = leaf(realHome, "gate.fleet");
  const otherCa = authority(otherHome).pem;
  const expectedFingerprint = caFingerprint(realCa);

  const server = https.createServer({ key: realLeaf.key, cert: realLeaf.cert }, (req, res) => {
    res.setHeader("Content-Type", "application/json");
    if (req.url === "/__fleet/join/request") {
      res.end(
        JSON.stringify({
          code: "ABCD-EFGH",
          pollToken: "a".repeat(64),
          hostname: "test-host",
          expires: Date.now() + 60_000,
          approveUrl: "https://gate.fleet/join?code=ABCD-EFGH",
          fingerprint: "FFFF:FFFF:FFFF:FFFF",
        }),
      );
      return;
    }
    if (req.url === "/__fleet/join/poll") {
      res.end(
        JSON.stringify({
          status: "approved",
          invite: {
            version: 2,
            address: "127.0.0.1",
            port: (server.address() as { port: number }).port,
            ca: otherCa,
            token: "b".repeat(64),
            expires: Date.now() + 60_000,
          },
        }),
      );
      return;
    }
    if (req.url === "/__fleet/join/redeem") {
      res.end(
        JSON.stringify({
          version: 2,
          address: "127.0.0.1",
          port: (server.address() as { port: number }).port,
          ca: otherCa,
          token: "c".repeat(64),
          expires: Date.now() + 60_000,
        }),
      );
      return;
    }
    res.statusCode = 404;
    res.end("{}");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const port = (server.address() as { port: number }).port;
  const gateway = { address: "127.0.0.1", port, ca: realCa, fingerprint: expectedFingerprint };

  let displayedFingerprint = "";
  await assert.rejects(
    () =>
      requestApprovalJoin(gateway, {
        allowLoopback: true,
        pollIntervalMs: 10,
        timeoutMs: 2_000,
        onPending: (info) => {
          displayedFingerprint = info.fingerprint;
        },
      }),
    /CA does not match/,
  );
  assert.equal(displayedFingerprint, expectedFingerprint);

  await assert.rejects(
    () => redeemJoinCode(gateway, "ABCD-EFGH", { allowLoopback: true }),
    /CA does not match/,
  );
});

test("rejoining an already-enrolled node succeeds cleanly on registration", async () => {
  const { home: gatewayHome, daemon: gateway } = await fixture({ allowLoopbackPeers: true });
  const nodeHome = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-v2-rejoin-"));
  cleanups.push(() => fs.rmSync(nodeHome, { recursive: true, force: true }));

  const firstCode = await runCli<{ code: string }>(gatewayHome, "invite");
  await runCli(
    nodeHome,
    "join",
    firstCode.code,
    "--host",
    `127.0.0.1:${gateway.httpsPort}`,
    "--local",
  );

  const node1 = await start(nodeHome, {
    hosts: ["127.0.0.1"],
    httpsPort: 0,
    dnsPort: 0,
    adminPort: 0,
  });
  cleanups.push(() => node1.close());
  await until(() => read<PeerRecord[]>(path.join(gatewayHome, "peers.json"), []).length === 1);
  const firstNodeId = read<PeerRecord[]>(path.join(gatewayHome, "peers.json"), [])[0]!.id;
  await node1.close();

  // Rejoin the same gateway with a fresh code
  const secondCode = await runCli<{ code: string }>(gatewayHome, "invite");
  await runCli(
    nodeHome,
    "join",
    secondCode.code,
    "--host",
    `127.0.0.1:${gateway.httpsPort}`,
    "--local",
  );

  const node2 = await start(nodeHome, {
    hosts: ["127.0.0.1"],
    httpsPort: 0,
    dnsPort: 0,
    adminPort: 0,
  });
  cleanups.push(() => node2.close());
  await until(() => {
    const cfg = read<FleetConfig | null>(path.join(nodeHome, "config.json"), null);
    return cfg?.gateway?.joinToken === undefined;
  });
  const enrolled = read<PeerRecord[]>(path.join(gatewayHome, "peers.json"), []);
  assert.equal(enrolled.length, 1);
  assert.equal(enrolled[0]!.id, firstNodeId);
});

test("probeGateway enforces a total deadline against a slow trickle peer", async () => {
  const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-v2-trickle-"));
  cleanups.push(() => fs.rmSync(tempHome, { recursive: true, force: true }));
  authority(tempHome);
  const cert = leaf(tempHome, "gate.fleet");

  const timers: ReturnType<typeof setInterval>[] = [];
  const server = https.createServer({ key: cert.key, cert: cert.cert }, (_req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    const timer = setInterval(() => {
      if (!res.destroyed) res.write(" ");
    }, 15);
    timers.push(timer);
    res.on("close", () => clearInterval(timer));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => {
    for (const timer of timers) clearInterval(timer);
    return new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const startedAt = Date.now();
  const result = await probeGateway("127.0.0.1", (server.address() as { port: number }).port, {
    timeoutMs: 80,
    allowLoopback: true,
  });
  const elapsed = Date.now() - startedAt;
  assert.equal(result, null);
  assert.ok(elapsed < 400, `Expected probe to abort near 80ms deadline, took ${elapsed}ms`);
});

test("probeGateway destroys non-200 responses so hanging peers cannot keep the process alive", async () => {
  const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-v2-hang404-"));
  cleanups.push(() => fs.rmSync(tempHome, { recursive: true, force: true }));
  authority(tempHome);
  const cert = leaf(tempHome, "gate.fleet");

  let serverClosedConnection = false;
  const server = https.createServer({ key: cert.key, cert: cert.cert }, (_req, res) => {
    res.writeHead(404, { "Content-Type": "text/plain" });
    res.flushHeaders();
    res.on("close", () => {
      serverClosedConnection = true;
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));

  const result = await probeGateway("127.0.0.1", (server.address() as { port: number }).port, {
    timeoutMs: 1_000,
    allowLoopback: true,
  });
  assert.equal(result, null);
  await until(() => serverClosedConnection, 1_000);
});

test("fleet join --json emits pending approval details on stderr and final result on stdout", async () => {
  const { home: gatewayHome, daemon } = await fixture();
  const nodeHome = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-v2-json-join-"));
  cleanups.push(() => fs.rmSync(nodeHome, { recursive: true, force: true }));

  const child = spawn(
    process.execPath,
    [
      cli,
      "--home",
      nodeHome,
      "join",
      "--host",
      `127.0.0.1:${daemon.httpsPort}`,
      "--local",
      "--json",
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  cleanups.push(() => {
    if (!child.killed) child.kill("SIGTERM");
  });

  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk: Buffer) => {
    stdout += chunk.toString();
  });
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString();
  });

  await until(() => stderr.includes("\n"));
  const pending = JSON.parse(stderr.trim().split("\n")[0]!) as {
    pending: boolean;
    code: string;
    approveUrl: string;
    fingerprint: string;
  };
  assert.equal(pending.pending, true);
  assert.equal(isJoinCode(pending.code), true);
  assert.ok(pending.approveUrl.includes(pending.code));

  await runCli(gatewayHome, "approve", pending.code);

  const exitCode = await new Promise<number | null>((resolve) => child.on("close", resolve));
  assert.equal(exitCode, 0);
  const finalResult = JSON.parse(stdout) as { joined: boolean; method: string };
  assert.equal(finalResult.joined, true);
  assert.equal(finalResult.method, "approval");
});

test("join endpoints enforce per-source limits, reject browser Origin headers, and preserve next through Gate login", async () => {
  const { home: gatewayHome, daemon, ca } = await fixture();

  // Cross-origin browser request to CLI-only /__fleet/join/request is rejected
  const crossOrigin = await request(daemon, ca, "gate.fleet", "/__fleet/join/request", {
    method: "POST",
    data: JSON.stringify({ hostname: "browser-caller" }),
    origin: "https://evil.example",
  });
  assert.equal(crossOrigin.status, 403);

  // Per-source cap: one caller creating 5 requests keeps at most 3 active and never starves another IP
  const peers = new Peers(gatewayHome, daemon.runtime, { allowLoopback: true });
  for (let i = 0; i < 5; i++) {
    peers.requestJoin(`noisy-${i}`, "100.64.0.20");
  }
  const noisyCount = [...peers.joinRequests.values()].filter(
    (r) => r.address === "100.64.0.20",
  ).length;
  assert.equal(noisyCount, 3);
  const other = peers.requestJoin("legit-laptop", "100.64.0.21");
  assert.equal(isJoinCode(other.code), true);

  // Full Gate login flow with next=/join?code=... lands directly on /join?code=...
  const gateway = await discoverGateway({
    host: `127.0.0.1:${daemon.httpsPort}`,
    allowLoopback: true,
  });
  let liveCode = "";
  const pendingPromise = requestApprovalJoin(gateway, {
    hostname: "redirect-box",
    pollIntervalMs: 50,
    timeoutMs: 3_000,
    allowLoopback: true,
    onPending: (info) => {
      liveCode = info.code;
    },
  });
  await until(() => Boolean(liveCode));

  const nextPath = `/join?code=${liveCode}`;
  const loginPost = await request(
    daemon,
    ca,
    "gate.fleet",
    `/__fleet/login?next=${encodeURIComponent(nextPath)}`,
    {
      method: "POST",
      data: `code=${daemon.gate.pair()}`,
    },
  );
  assert.equal(loginPost.status, 303);
  const gateCookie = loginPost.headers["set-cookie"]?.[0].split(";")[0];
  const loginGet = await request(daemon, ca, "gate.fleet", loginPost.headers.location!, {
    cookie: gateCookie,
  });
  assert.equal(loginGet.status, 303);
  assert.equal(loginGet.headers.location, nextPath);

  // Clean up the pending request
  await runCli(gatewayHome, "approve", liveCode);
  await pendingPromise;
});

test("Gate homepage shows pending join banner and one-click approve redirects home", async () => {
  const { daemon, ca } = await fixture();
  const { gateCookie } = await signin(daemon, ca);

  // No banner when no join is pending
  const before = await request(daemon, ca, "gate.fleet", "/", { cookie: gateCookie });
  assert.equal(before.status, 200);
  assert.doesNotMatch(before.text, /class="join-banner"/);

  const gateway = await discoverGateway({
    host: `127.0.0.1:${daemon.httpsPort}`,
    allowLoopback: true,
  });
  let pendingCode = "";
  const joinPromise = requestApprovalJoin(gateway, {
    hostname: "home-banner-box",
    pollIntervalMs: 50,
    timeoutMs: 5_000,
    allowLoopback: true,
    onPending: (info) => {
      pendingCode = info.code;
    },
  });
  await until(() => Boolean(pendingCode));

  // Pending request appears right on Gate homepage
  const during = await request(daemon, ca, "gate.fleet", "/", { cookie: gateCookie });
  assert.equal(during.status, 200);
  assert.match(during.text, /join-banner/);
  assert.match(during.text, /home-banner-box/);
  assert.match(during.text, new RegExp(pendingCode));

  // One-click approve from homepage redirects back to /
  const approveRes = await request(daemon, ca, "gate.fleet", "/join", {
    method: "POST",
    cookie: gateCookie,
    data: `code=${encodeURIComponent(pendingCode)}&action=approve&returnTo=%2F`,
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
  });
  assert.equal(approveRes.status, 303);
  assert.equal(approveRes.headers.location, "/");

  const invite = await joinPromise;
  assert.equal(invite.ca, ca);

  // Banner disappears once approved
  const after = await request(daemon, ca, "gate.fleet", "/", { cookie: gateCookie });
  assert.equal(after.status, 200);
  assert.doesNotMatch(after.text, /class="join-banner"/);
});
