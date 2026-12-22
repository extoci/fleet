import assert from "node:assert/strict";
import { X509Certificate } from "node:crypto";
import { test } from "bun:test";
import { trustDevice, trustPage } from "../src/trust-pages.ts";
import { fixture, request } from "./integration-helpers.ts";

test("the trust wizard matches the device and never asks for a terminal", () => {
  assert.equal(trustDevice("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)"), "mac");
  assert.equal(trustDevice("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)"), "ios");
  assert.equal(trustDevice("Mozilla/5.0 (Windows NT 10.0; Win64; x64)"), "windows");
  assert.equal(trustDevice("Mozilla/5.0 (X11; Linux x86_64)"), "other");
  assert.equal(trustDevice("Mozilla/5.0 (Macintosh)", "ios"), "ios");
  for (const device of ["mac", "windows", "ios", "other"] as const) {
    const params = { device, continueUrl: "/", probeUrl: "https://trust-check.fleet/" };
    const limited = trustPage({ ...params, limited: true });
    assert.match(limited, /Was that warning screen annoying\?/);
    assert.match(limited, /only works for addresses ending in \.fleet/);
    assert.doesNotMatch(limited, /terminal|powershell/i);
    assert.match(trustPage({ ...params, limited: false }), /isn't limited to \.fleet/);
  }
});

test("an untrusted browser reaches the trust wizard after its code and keeps its destination", async () => {
  const { daemon, ca } = await fixture();
  const probe = await request(daemon, ca, "trust-check.fleet", "/");
  assert.equal(probe.status, 204);
  assert.equal(probe.text, "");
  const signedOut = await request(daemon, ca, "gate.fleet", "/trust");
  assert.equal(signedOut.status, 303);

  const signIn = (trust: string) =>
    request(daemon, ca, "gate.fleet", "/__fleet/login?app=notes", {
      method: "POST",
      data: new URLSearchParams({ code: daemon.gate.pair(), trust }).toString(),
    });
  assert.equal((await signIn("")).headers.location, "/__fleet/login?app=notes");
  const login = await signIn("1");
  assert.equal(login.status, 303);
  assert.equal(login.headers.location, "/trust?app=notes");
  const cookie = login.headers["set-cookie"]![0].split(";")[0];

  const wizard = await request(daemon, ca, "gate.fleet", "/trust?app=notes", { cookie });
  assert.equal(wizard.status, 200);
  assert.match(wizard.text, /href="\/__fleet\/login\?app=notes">Continue</);

  const cert = await request(daemon, ca, "gate.fleet", "/trust/fleet.cer", { cookie });
  assert.equal(cert.status, 200);
  assert.equal(cert.headers["content-type"], "application/pkix-cert");
  assert.doesNotMatch(cert.text, /PRIVATE KEY/);

  const profile = await request(daemon, ca, "gate.fleet", "/trust/fleet.mobileconfig", { cookie });
  assert.equal(profile.status, 200);
  assert.ok(profile.text.includes(new X509Certificate(ca).raw.toString("base64")));
  assert.doesNotMatch(profile.text, /PRIVATE KEY/);

  const home = await request(daemon, ca, "gate.fleet", "/", { cookie });
  assert.equal(home.status, 200);
  assert.match(home.text, /id="trust-link"[^>]*hidden/);
});
