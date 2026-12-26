import assert from "node:assert/strict";
import { createPrivateKey, generateKeyPairSync, X509Certificate } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "bun:test";
import { authority, leaf, limitedToFleet } from "../src/certificates.ts";
import { cleanups, fixture } from "./integration-helpers.ts";

function keyMatches(certPem: string, keyPem: string): boolean {
  const certKey = new X509Certificate(certPem).publicKey.export({ format: "jwk" }) as JsonWebKey;
  const privateKey = createPrivateKey(keyPem).export({ format: "jwk" }) as JsonWebKey;
  return certKey.n === privateKey.n;
}

test("leaf certificates replace a mismatched keypair and keep the app DNS name", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-cert-test-"));
  try {
    const first = leaf(home, "notes.fleet");
    assert.ok(keyMatches(first.cert, first.key));
    assert.equal(leaf(home, "notes.fleet").key, first.key);

    const other = generateKeyPairSync("ed25519");
    fs.writeFileSync(
      path.join(home, "pki", "notes.fleet", "key.pem"),
      other.privateKey.export({ format: "pem", type: "pkcs8" }),
    );

    const healed = leaf(home, "notes.fleet");
    assert.notEqual(healed.key, first.key);
    assert.ok(keyMatches(healed.cert, healed.key));
    assert.match(new X509Certificate(healed.cert).subjectAltName || "", /DNS:notes\.fleet/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("new roots can only vouch for .fleet names", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-cert-test-"));
  try {
    assert.equal(limitedToFleet(authority(home).pem), true);
    assert.equal(limitedToFleet(leaf(home, "notes.fleet").cert), false);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("fixtures reuse certificates, but never while another fixture holds them", async () => {
  const first = await fixture();
  const second = await fixture();
  assert.notEqual(first.ca, second.ca);

  for (const close of cleanups.splice(0).reverse()) await close();
  const third = await fixture();
  assert.ok([first.ca, second.ca].includes(third.ca));
});
