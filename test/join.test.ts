import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { test } from "bun:test";
import {
  discoverGateway,
  fetchInviteViaSsh,
  isJoinCode,
  probeGateway,
  redeemJoinCode,
  requestApprovalJoin,
} from "../src/join.ts";
import { caFingerprint } from "../src/peers.ts";
import { type FleetConfig, read } from "../src/state.ts";
import { cleanups, cli, fixture, request, runCli, signin } from "./integration-helpers.ts";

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
});
