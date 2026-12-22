import assert from "node:assert/strict";
import { X509Certificate } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "bun:test";
import { authority, leaf, limitedToFleet } from "../src/certificates.ts";
import { type RotateDeps, rotateAuthority, verifyGate } from "../src/rotate.ts";
import { start } from "../src/server.ts";
import { secret, write } from "../src/state.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

function setup() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-rotate-"));
  cleanups.push(() =>
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }),
  );
  write(path.join(home, "config.json"), {
    version: 2,
    addresses: ["127.0.0.1"],
    adminToken: secret(),
    httpsPort: 0,
    dnsPort: 0,
    adminPort: 0,
  });
  const original = authority(home).pem;
  leaf(home, "gate.fleet");
  const key = fs.readFileSync(path.join(home, "pki", "root.key"), "utf8");
  const untrusted: string[] = [];
  const deps: RotateDeps = {
    service: () => ({ home, active: true }),
    install: async () => {},
    verify: async () => {},
    untrust: (file) => void untrusted.push(fs.readFileSync(file, "utf8")),
  };
  const leftovers = () => fs.readdirSync(home).filter((name) => name.startsWith("pki."));
  return { home, original, key, untrusted, deps, leftovers };
}

test("a new certificate replaces the old root and key only after Gate serves it", async () => {
  const { home, original, key, untrusted, deps, leftovers } = setup();
  let daemon: Awaited<ReturnType<typeof start>> | undefined;
  cleanups.push(async () => daemon?.close());
  const result = await rotateAuthority(home, {
    ...deps,
    install: async () => {
      daemon = await start(home, {
        hosts: ["127.0.0.1"],
        httpsPort: 0,
        adminPort: 0,
        noDns: true,
      });
    },
    verify: async (state, ca) => {
      assert.ok(fs.existsSync(path.join(home, "pki.previous", "root.key")));
      await assert.rejects(verifyGate(state, original, 100), /did not start/);
      await verifyGate(state, ca, 5000);
    },
  });
  const current = authority(home).pem;
  assert.equal(result.managed, true);
  assert.notEqual(current, original);
  assert.equal(limitedToFleet(current), true);
  assert.notEqual(fs.readFileSync(path.join(home, "pki", "root.key"), "utf8"), key);
  assert.ok(
    new X509Certificate(leaf(home, "gate.fleet").cert).verify(
      new X509Certificate(current).publicKey,
    ),
  );
  assert.deepEqual(untrusted, [original]);
  assert.deepEqual(leftovers(), []);
});

test("a failed restart puts the original certificate back", async () => {
  const { home, original, key, untrusted, deps, leftovers } = setup();
  const installed: string[] = [];
  await assert.rejects(
    rotateAuthority(home, {
      ...deps,
      install: async () => void installed.push(authority(home).pem),
      verify: async (_state, ca) => {
        if (ca !== original) throw new Error("Fleet did not start.");
      },
    }),
    /kept your original certificate/,
  );
  assert.equal(authority(home).pem, original);
  assert.equal(fs.readFileSync(path.join(home, "pki", "root.key"), "utf8"), key);
  assert.equal(installed.length, 2);
  assert.equal(installed[1], original);
  assert.equal(untrusted.length, 1);
  assert.notEqual(untrusted[0], original);
  assert.deepEqual(leftovers(), []);
});

test("a new certificate is refused when it would strand something", async () => {
  const { home, original, deps } = setup();
  write(path.join(home, "peers.json"), [{ id: "peer" }]);
  await assert.rejects(rotateAuthority(home, deps), /Joined computers/);
  fs.rmSync(path.join(home, "peers.json"));
  write(path.join(home, "running.json"), { pid: process.pid });
  await assert.rejects(
    rotateAuthority(home, { ...deps, service: () => undefined }),
    /Stop the foreground/,
  );
  fs.rmSync(path.join(home, "running.json"));
  fs.mkdirSync(path.join(home, "pki.previous"));
  await assert.rejects(rotateAuthority(home, deps), /interrupted/);
  assert.equal(authority(home).pem, original);
});
