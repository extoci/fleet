import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import type { IncomingHttpHeaders } from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach } from "bun:test";
import { authority, leaf } from "../src/certificates.ts";
import { type StartOptions, start } from "../src/server.ts";
import { secret, write } from "../src/state.ts";

export const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const exec = promisify(execFile);

export const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

export async function runCli<T = Record<string, unknown>>(
  home: string,
  ...args: string[]
): Promise<T> {
  const { stdout } = await exec(process.execPath, [cli, "--home", home, ...args, "--json"], {
    timeout: 10_000,
  });
  return JSON.parse(stdout) as T;
}

export const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function until(
  check: () => unknown | Promise<unknown>,
  timeout = 10000,
): Promise<void> {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (await check()) return;
    await wait(40);
  }
  throw new Error("Condition did not become true.");
}

interface HttpResponse {
  status: number;
  headers: IncomingHttpHeaders;
  raw: Buffer;
  text: string;
}

export function request(
  daemon: { httpsPort: number },
  ca: string,
  host: string,
  route = "/",
  {
    method = "GET",
    data,
    cookie,
    origin = `https://${host}:${daemon.httpsPort}`,
    headers = {},
  }: {
    method?: string;
    data?: string;
    cookie?: string;
    origin?: string;
    headers?: Record<string, string>;
  } = {},
): Promise<HttpResponse> {
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        host: "127.0.0.1",
        port: daemon.httpsPort,
        servername: host,
        ca,
        path: route,
        method,
        headers: {
          Host: `${host}:${daemon.httpsPort}`,
          Origin: origin,
          ...(cookie ? { Cookie: cookie } : {}),
          ...headers,
          ...(data !== undefined
            ? {
                "Content-Type": route.startsWith("/__fleet/login")
                  ? "application/x-www-form-urlencoded"
                  : "application/json",
              }
            : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          const raw = Buffer.concat(chunks);
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            raw,
            text: raw.toString(),
          });
        });
      },
    );
    req.setTimeout(10000, () => req.destroy(new Error("Test request timed out.")));
    req.on("error", reject);
    req.end(data);
  });
}

// A root and two leaves cost three RSA-2048 key pairs, far more than the rest of a fixture.
// The first fixture in a process issues its own; later ones start from a copy of it. Fixtures
// alive at the same time never share one, so multi-computer tests keep distinct roots.
type Pki = Array<{ file: string; content: string }>;
const PKI_FILES = [
  "root",
  "gate.fleet/cert",
  "gate.fleet/key",
  "notes.fleet/cert",
  "notes.fleet/key",
]
  .map((name) => `${name}.pem`)
  .concat("root.key");
const freePki: Pki[] = [];

function issuePki(home: string): Pki {
  leaf(home, "gate.fleet");
  leaf(home, "notes.fleet");
  return PKI_FILES.map((name) => {
    const file = path.join("pki", name);
    return { file, content: fs.readFileSync(path.join(home, file), "utf8") };
  });
}

export async function fixture(daemonOptions: StartOptions = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-v2-test-"));
  const project = path.join(home, "notes");
  execFileSync(process.execPath, [cli, "init", project, "--json"], {
    env: { ...process.env, FLEET_V2_HOME: home },
    stdio: "pipe",
  });
  write(path.join(home, "config.json"), {
    version: 2,
    addresses: ["127.0.0.1"],
    adminToken: secret(),
    httpsPort: 0,
    dnsPort: 0,
    adminPort: 0,
  });
  const lent = freePki.pop();
  for (const { file, content } of lent ?? []) write(path.join(home, file), content);
  const daemon = await start(home, {
    hosts: ["127.0.0.1"],
    httpsPort: 0,
    adminPort: 0,
    noDns: true,
    idleMs: 100,
    pollMs: 50,
    ...daemonOptions,
  });
  const pki = lent ?? issuePki(home);
  cleanups.push(async () => {
    await daemon.close();
    await wait(100);
    fs.rmSync(home, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 100,
    });
    freePki.push(pki);
  });
  return { home, project, daemon, ca: authority(home).pem };
}

export function streamEvents(
  daemon: { httpsPort: number },
  ca: string,
  host: string,
  { cookie }: { cookie?: string } = {},
): Promise<{
  status: number;
  events: Array<Record<string, unknown>>;
  close: () => void;
}> {
  return new Promise((resolve, reject) => {
    const events: Array<Record<string, unknown>> = [];
    let buffered = "";
    const req = https.request(
      {
        host: "127.0.0.1",
        port: daemon.httpsPort,
        servername: host,
        ca,
        path: "/__fleet/events",
        method: "GET",
        headers: {
          Host: `${host}:${daemon.httpsPort}`,
          ...(cookie ? { Cookie: cookie } : {}),
        },
      },
      (res) => {
        res.on("data", (chunk: Buffer) => {
          buffered += chunk.toString();
          const frames = buffered.split("\n\n");
          buffered = frames.pop() || "";
          for (const frame of frames) {
            const data = frame
              .split("\n")
              .filter((line) => line.startsWith("data:"))
              .map((line) => line.slice(5).trimStart())
              .join("\n");
            if (!data) continue;
            try {
              events.push(JSON.parse(data) as Record<string, unknown>);
            } catch {
              // Keepalives are comments and do not parse as event data.
            }
          }
        });
        resolve({
          status: res.statusCode ?? 0,
          events,
          close: () => req.destroy(),
        });
      },
    );
    req.setTimeout(10000, () => req.destroy(new Error("Test event stream timed out.")));
    req.on("error", (error) => {
      if ((error as NodeJS.ErrnoException).code !== "ECONNRESET") reject(error);
    });
    req.end();
  });
}

export async function signin(
  daemon: Awaited<ReturnType<typeof start>>,
  ca: string,
  name = "notes",
  gateCookie?: string,
  options: { userAgent?: string } = {},
) {
  const headers: Record<string, string> = options.userAgent
    ? { "User-Agent": options.userAgent }
    : {};
  if (!gateCookie) {
    const response = await request(daemon, ca, "gate.fleet", `/__fleet/login?app=${name}`, {
      method: "POST",
      data: `code=${daemon.gate.pair()}`,
      headers,
    });
    assert.equal(response.status, 303);
    gateCookie = response.headers["set-cookie"]?.[0].split(";")[0];
  }
  const login = await request(daemon, ca, "gate.fleet", `/__fleet/login?app=${name}`, {
    cookie: gateCookie,
    headers,
  });
  assert.equal(login.status, 303);
  const location = login.headers.location!;
  const claim = await request(
    daemon,
    ca,
    `${name}.fleet`,
    new URL(location).pathname + new URL(location).search,
    { headers },
  );
  assert.equal(claim.status, 303);
  return {
    cookie: claim.headers["set-cookie"]?.[0].split(";")[0] ?? "",
    gateCookie: gateCookie ?? "",
    ticket: location,
  };
}
