import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID, X509Certificate } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import zlib from "node:zlib";
import { test } from "bun:test";
import { authority, mobileProfile } from "../src/certificates.ts";
import { exportData, restoreData } from "../src/data.ts";
import { listQuery } from "../src/kv-range.ts";
import { type PeerRecord, Peers, peerRequest } from "../src/peers.ts";
import { start } from "../src/server.ts";
import { type FleetConfig, read, secret, write } from "../src/state.ts";
import {
  cli,
  cleanups,
  fixture,
  request,
  runCli,
  signin,
  streamEvents,
  until,
  wait,
} from "./integration-helpers.ts";

test("live builds retain the previous app on build failure and keep data across daemon restart", async () => {
  const { daemon, ca, home, project } = await fixture();
  const auth = await signin(daemon, ca);
  const response = await request(daemon, ca, "notes.fleet", "/__fleet/api/mutations/addNote", {
    ...auth,
    method: "POST",
    data: JSON.stringify({ text: "Survives edits" }),
  });
  assert.equal(response.status, 200);
  const app = daemon.runtime.find("notes")!;
  const before = app.revision;
  const source = path.join(project, "server", "index.ts");
  const original = fs.readFileSync(source, "utf8");
  write(source, "export default { BROKEN SYNTAX");
  await until(() => Boolean(app.buildError));
  assert.equal(app.revision, before);
  const query = await request(daemon, ca, "notes.fleet", "/__fleet/api/queries/notes", {
    ...auth,
    method: "POST",
    data: "null",
  });
  assert.equal(
    (JSON.parse(query.text) as { value: Array<{ text: string }> }).value[0].text,
    "Survives edits",
  );
  write(
    source,
    original.replace(
      "return ctx.db.get('notes') ?? [];",
      "return [...(ctx.db.get('notes') ?? []), { text: \"Live update\" }];",
    ),
  );
  await until(() => app.revision !== before && !app.buildError);
  const updated = await request(daemon, ca, "notes.fleet", "/__fleet/api/queries/notes", {
    ...auth,
    method: "POST",
    data: "null",
  });
  assert.equal(
    (JSON.parse(updated.text) as { value: Array<{ text: string }> }).value[1].text,
    "Live update",
  );
  await daemon.close();
  const restarted = await start(home, {
    hosts: ["127.0.0.1"],
    httpsPort: 0,
    adminPort: 0,
    noDns: true,
  });
  // Close before the fixture removes its directory: Windows cannot delete an
  // open SQLite file.
  try {
    const again = await signin(restarted, ca);
    const persisted = await request(restarted, ca, "notes.fleet", "/__fleet/api/queries/notes", {
      ...again,
      method: "POST",
      data: "null",
    });
    assert.equal(
      (JSON.parse(persisted.text) as { value: Array<{ text: string }> }).value[0].text,
      "Survives edits",
    );
  } finally {
    await restarted.close();
  }
});

test("rollback checks retained files, preserves new data and runs retained jobs across restart until edited", async () => {
  const { home, project, daemon } = await fixture({ pollMs: 3600000 });
  const app = daemon.runtime.find("notes")!;
  app.watcher?.close();
  app.watcher = null;
  await daemon.runtime.settleBuild(app);
  const manifestFile = path.join(project, "fleet.json");
  const metadata = read<Record<string, unknown>>(manifestFile, {});
  const server = path.join(project, "server", "index.ts");
  write(manifestFile, {
    ...metadata,
    title: "Older",
    jobs: [{ name: "dailyCheck", everySeconds: 300 }],
  });
  write(
    server,
    `export default {
    queries: { saved(ctx) {return [ctx.db.get("new"),ctx.db.get("job")]} },
    jobs: {dailyCheck(ctx) {ctx.db.set("job",ctx.runId)}}
  }`,
  );
  await daemon.runtime.settleBuild(app);
  const old = app.revision;
  const js = path.join(app.buildDir!, "app.js");
  write(manifestFile, { ...metadata, jobs: [], doctorQuery: "health" });
  write(
    server,
    `export default { queries: {health(){return true}}, mutations: { save(ctx) {ctx.db.set("new",42)} } }`,
  );
  await daemon.runtime.settleBuild(app);
  const current = app.revision;
  assert.notEqual(current, old);
  assert.equal(app.doctorQuery, "health");
  await daemon.runtime.call(app, "mutations", "save", null);
  // Even an identical build must not be loaded through a redirected directory.
  const retained = path.dirname(js);
  const moved = retained + "-moved";
  fs.renameSync(retained, moved);
  fs.symlinkSync(moved, retained, process.platform === "win32" ? "junction" : "dir");
  try {
    await assert.rejects(runCli(home, "rollback", "notes"), /Invalid retained build directory/);
    assert.equal(app.revision, current);
  } finally {
    fs.unlinkSync(retained);
    fs.renameSync(moved, retained);
  }
  const bytes = fs.readFileSync(js);
  write(js, Buffer.alloc(bytes.length));
  await assert.rejects(runCli(home, "rollback", "notes"), /Damaged retained build/);
  assert.equal(app.revision, current);
  write(js, bytes);
  // An edit during module validation must win even before the watcher fires.
  const validate = daemon.runtime.validate.bind(daemon.runtime);
  const edit = path.join(project, "new.ts");
  daemon.runtime.validate = async (file) => {
    const operations = await validate(file);
    write(edit, "export {};");
    return operations;
  };
  await assert.rejects(runCli(home, "rollback", "notes"), /changed during rollback/);
  assert.equal(app.revision, current);
  daemon.runtime.validate = validate;
  fs.unlinkSync(edit);
  assert.deepEqual(await runCli(home, "rollback", "notes"), { previous: current, revision: old });
  assert.deepEqual(await daemon.runtime.call(app, "queries", "saved", null), [42, null]);
  assert.equal(app.head.title, "Older");
  assert.equal(app.doctorQuery, undefined);
  const report = await runCli<Array<{ check: string; skipped?: boolean }>>(home, "doctor", "notes");
  assert.equal(report.find((row) => row.check === "probe")?.skipped, true);
  await daemon.close();
  const restarted = await start(home, {
    hosts: ["127.0.0.1"],
    httpsPort: 0,
    adminPort: 0,
    noDns: true,
    pollMs: 3600000,
  });
  try {
    const runtime = restarted.runtime;
    const pinned = runtime.find("notes")!;
    await runtime.settleBuild(pinned);
    assert.equal(pinned.revision, old);
    assert.equal(pinned.doctorQuery, undefined);
    write(path.join(home, "jobs.json"), { [`${app.id}/dailyCheck`]: { due: 1, runId: "retry" } });
    await runtime.tick();
    await until(() => readJob(home, app.id)?.lastRun);
    assert.deepEqual(await runtime.call(pinned, "queries", "saved", null), [42, "retry"]);
    write(server, `export default {queries:{updated(ctx){return ctx.db.get("new")}}}`);
    pinned.dirty = true;
    await runtime.settleBuild(pinned);
    assert.notEqual(pinned.revision, old);
    assert.deepEqual(pinned.jobs, []);
    assert.equal(await runtime.call(pinned, "queries", "updated", null), 42);
  } finally {
    await restarted.close();
  }
}, 15000);

function readJob(home: string, appId: string) {
  const jobs = JSON.parse(fs.readFileSync(path.join(home, "jobs.json"), "utf8")) as Record<
    string,
    { lastRun?: string; due: number; runId?: string; failures?: number; error?: string }
  >;
  return jobs[`${appId}/dailyCheck`];
}

test("scheduled work runs without a browser and an interrupted occurrence reuses its run ID", async () => {
  const { daemon, project, home } = await fixture();
  const app = daemon.runtime.find("notes")!;
  const metadata = JSON.parse(fs.readFileSync(path.join(project, "fleet.json"), "utf8")) as {
    jobs: Array<{ name: string; everySeconds: number }>;
  };
  metadata.jobs = [{ name: "dailyCheck", everySeconds: 5 }];
  write(path.join(project, "fleet.json"), metadata);
  write(path.join(home, "jobs.json"), {
    [`${app.id}/dailyCheck`]: {
      due: Date.now() - 1,
      runId: "interrupted-occurrence",
    },
  });
  await until(() => readJob(home, app.id)?.lastRun);
  const result = await daemon.runtime.call(app, "queries", "notes", null);
  assert.deepEqual(result, []);
  const log = fs.readFileSync(path.join(home, "logs", `${app.id}.log`), "utf8");
  assert.match(log, /interrupted-occurrence/);
});

test("a shorter job interval moves the next run forward but keeps retry due dates", async () => {
  const { daemon, project, home } = await fixture({ pollMs: 3_600_000 });
  const app = daemon.runtime.find("notes")!;
  const manifestPath = path.join(project, "fleet.json");
  const jobsFile = path.join(home, "jobs.json");
  const nextKey = `${app.id}/dailyCheck`;
  const retryKey = `${app.id}/retryCheck`;
  const setJobInterval = (everySeconds: number) =>
    write(manifestPath, {
      ...read<Record<string, unknown>>(manifestPath, {}),
      jobs: ["dailyCheck", "retryCheck"].map((name) => ({ name, everySeconds })),
    });
  setJobInterval(300);
  await daemon.runtime.build(app);
  await daemon.runtime.tick();
  const before = read<Record<string, { due: number; lastRun?: string; runId?: string }>>(
    jobsFile,
    {},
  );
  assert.ok(before[nextKey].due > Date.now() + 200_000);
  before[nextKey].lastRun = "2026-01-01T00:00:00.000Z";
  before[retryKey].runId = "interrupted-run";
  write(jobsFile, before);

  setJobInterval(5);
  await daemon.runtime.build(app);
  const started = Date.now();
  await daemon.runtime.tick();
  const after = read<Record<string, { due: number; lastRun?: string; runId?: string }>>(
    jobsFile,
    {},
  );
  assert.ok(after[nextKey].due >= started + 5000);
  assert.ok(after[nextKey].due <= Date.now() + 5000);
  assert.equal(after[nextKey].lastRun, before[nextKey].lastRun);
  assert.deepEqual(after[retryKey], before[retryKey]);
  assert.equal(app.worker, null);
});

test("a slow job does not block another app's job or idle unload", async () => {
  const { daemon, home, project } = await fixture({ pollMs: 3_600_000 });
  const slowApp = daemon.runtime.find("notes")!;
  write(
    path.join(project, "server", "index.ts"),
    `
    export default {
      jobs: {
        async dailyCheck(ctx) {
          await new Promise((resolve) => setTimeout(resolve, 2000));
          ctx.db.set("slowDone", true);
        },
      },
    };
  `,
  );
  write(path.join(project, "fleet.json"), {
    ...read<Record<string, unknown>>(path.join(project, "fleet.json"), {}),
    jobs: [{ name: "dailyCheck", everySeconds: 300 }],
  });

  const fastProject = path.join(home, "fast");
  execFileSync(process.execPath, [cli, "init", fastProject, "--json"], {
    env: { ...process.env, FLEET_V2_HOME: home },
    stdio: "pipe",
  });
  write(
    path.join(fastProject, "server", "index.ts"),
    `
    export default {
      jobs: {
        dailyCheck(ctx) {
          ctx.db.set("fastDone", true);
        },
      },
    };
  `,
  );
  write(path.join(fastProject, "fleet.json"), {
    ...read<Record<string, unknown>>(path.join(fastProject, "fleet.json"), {}),
    jobs: [{ name: "dailyCheck", everySeconds: 300 }],
  });
  const fastApp = daemon.runtime.find("fast")!;
  await Promise.all([daemon.runtime.build(slowApp), daemon.runtime.build(fastApp)]);
  const due = Date.now() - 1;
  write(path.join(home, "jobs.json"), {
    [`${slowApp.id}/dailyCheck`]: { due },
    [`${fastApp.id}/dailyCheck`]: { due },
  });

  const started = Date.now();
  await daemon.runtime.tick();
  assert.ok(Date.now() - started < 500);
  await until(() => readJob(home, fastApp.id)?.lastRun);
  assert.equal(readJob(home, slowApp.id)?.lastRun, undefined);
  assert.ok(fastApp.worker);
  fastApp.lastUsed = Date.now() - 1000;
  await daemon.runtime.tick();
  assert.equal(fastApp.worker, null);
  assert.ok(slowApp.worker);
}, 10_000);

test("failing jobs back off exponentially, cap retries, and reset after success", async () => {
  const { daemon, home, project } = await fixture({ pollMs: 3_600_000 });
  const app = daemon.runtime.find("notes")!;
  write(
    path.join(project, "server", "index.ts"),
    `
    export default {
      mutations: {
        succeed(ctx) {
          ctx.db.set("succeed", true);
        },
      },
      jobs: {
        dailyCheck(ctx) {
          if (!ctx.db.get("succeed")) throw new Error("not yet");
          ctx.db.set("done", true);
        },
      },
    };
  `,
  );
  write(path.join(project, "fleet.json"), {
    ...read<Record<string, unknown>>(path.join(project, "fleet.json"), {}),
    jobs: [{ name: "dailyCheck", everySeconds: 300 }],
  });
  await daemon.runtime.build(app);
  const jobsFile = path.join(home, "jobs.json");
  const key = `${app.id}/dailyCheck`;
  const patchJob = (patch: Record<string, unknown>) => {
    const jobs = read<Record<string, Record<string, unknown>>>(jobsFile, {});
    jobs[key] = { ...jobs[key], ...patch };
    write(jobsFile, jobs);
  };
  write(jobsFile, { [key]: { due: Date.now() - 1 } });

  await daemon.runtime.tick();
  await until(() => readJob(home, app.id)?.failures === 1);
  const first = readJob(home, app.id)!;
  assert.ok(first.runId);
  assert.ok(first.due - Date.now() > 20_000);
  assert.ok(first.due - Date.now() <= 30_000);

  patchJob({ due: Date.now() - 1 });
  await daemon.runtime.tick();
  await until(() => readJob(home, app.id)?.failures === 2);
  const second = readJob(home, app.id)!;
  assert.equal(second.runId, first.runId);
  assert.ok(second.due - Date.now() > 50_000);
  assert.ok(second.due - Date.now() <= 60_000);

  patchJob({ due: Date.now() - 1, failures: 5 });
  await daemon.runtime.tick();
  await until(() => readJob(home, app.id)?.failures === 6);
  const capped = readJob(home, app.id)!;
  assert.equal(capped.runId, first.runId);
  assert.ok(capped.due - Date.now() > 850_000);
  assert.ok(capped.due - Date.now() <= 900_000);

  await daemon.runtime.call(app, "mutations", "succeed", null);
  patchJob({ due: Date.now() - 1 });
  await daemon.runtime.tick();
  await until(() => readJob(home, app.id)?.lastRun);
  const reset = readJob(home, app.id)!;
  assert.equal(reset.failures, undefined);
  assert.equal(reset.error, undefined);
  assert.equal(reset.runId, undefined);
}, 10_000);

test("ctx.db.list prefix scans use the primary key index with exact range semantics", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    const rows = [
      ["a", 1],
      ["aa", 2],
      ["ab", 3],
      ["aé", 4],
      ["b", 5],
      ["", 6],
    ];
    for (const [key, value] of rows) {
      db.prepare("INSERT INTO kv VALUES (?,?)").run(key, JSON.stringify(value));
    }
    const query = listQuery("a");
    const plan = db.prepare(`EXPLAIN QUERY PLAN ${query.sql}`).all(...query.params) as Array<{
      detail: string;
    }>;
    assert.match(plan[0].detail, /^SEARCH kv USING INDEX sqlite_autoindex_kv_1/);
    const matches = db.prepare(query.sql).all(...query.params) as Array<{ key: string }>;
    assert.deepEqual(
      matches.map((row) => row.key),
      ["a", "aa", "ab", "aé"],
    );
    const all = listQuery("");
    assert.deepEqual(
      (db.prepare(all.sql).all(...all.params) as Array<{ key: string }>).map((row) => row.key),
      ["", "a", "aa", "ab", "aé", "b"],
    );
  } finally {
    db.close();
  }
});

test("data snapshots are consistent and restoring requires the daemon to be stopped", async () => {
  const { daemon, home } = await fixture();
  const app = daemon.runtime.find("notes")!;
  await daemon.runtime.call(app, "mutations", "addNote", { text: "Keep this" });
  const file = path.join(home, "notes-backup.sqlite");
  await exportData(home, "notes", file);
  await daemon.runtime.call(app, "mutations", "addNote", {
    text: "Added later",
  });
  await assert.rejects(restoreData(home, "notes", file), /Stop Fleet/);
  await daemon.close();
  const previous = await restoreData(home, "notes", file);
  assert.ok(fs.existsSync(previous));
  const db = new DatabaseSync(path.join(home, "data", app.id, "app.sqlite"));
  try {
    const row = db.prepare("SELECT value FROM kv WHERE key='notes'").get() as { value: string };
    const notes = JSON.parse(row.value) as Array<{ text: string }>;
    assert.equal(notes.length, 1);
    assert.equal(notes[0].text, "Keep this");
  } finally {
    db.close();
  }
});

test("keyed mutations serialize retries, survive unload and roll back oversized results", async () => {
  const { home, project, daemon, ca } = await fixture({ pollMs: 3600000 });
  const runtime = daemon.runtime;
  const app = runtime.find("notes")!;
  write(
    path.join(project, "server", "index.ts"),
    `export default {
    queries:{count(ctx){return ctx.db.get("n")}},
    mutations:{add(ctx,input){
      const count = (ctx.db.get("n") ?? 0) + 1;
      ctx.db.set("n",count);
      if (input === "fail") throw new Error("cancelled");
      if (input === "large") return "界".repeat(30000);
      return count;
    }}
  }`,
  );
  app.dirty = true;
  await runtime.settleBuild(app);
  const auth = await signin(daemon, ca);
  const post = (input: string) =>
    request(daemon, ca, "notes.fleet", "/__fleet/api/keyed-mutations/add", {
      ...auth,
      method: "POST",
      headers: { "Idempotency-Key": "action" },
      data: JSON.stringify(input),
    });
  const version = app.dataVersion;
  for (const [input, error] of [
    ["fail", /cancelled/],
    ["large", /64 KiB/],
  ] as const) {
    const failed = await post(input);
    assert.equal(failed.status, 500);
    assert.match(failed.text, error);
  }
  assert.equal(await runtime.call(app, "queries", "count", null), null);
  const results = await Promise.all([post("ok"), post("ok")]);
  for (const result of results) {
    assert.equal(result.status, 200, result.text);
    assert.deepEqual(JSON.parse(result.text), { value: 1 });
  }
  runtime.unload(app);
  const retry = await runCli(
    home,
    "call",
    "notes",
    "mutations",
    "add",
    JSON.stringify("ok"),
    "--idempotency-key",
    "action",
  );
  assert.deepEqual(retry, { value: 1 });
  const conflict = await post("changed");
  assert.equal(conflict.status, 409);
  assert.match(conflict.text, /different mutation or input/);
  assert.equal(app.dataVersion, version + 1);
  for (let i = 0; i < 256; i++)
    await runtime.call(app, "mutations", "add", null, { idempotencyKey: String(i) });
  const db = new DatabaseSync(path.join(home, "data", app.id, "app.sqlite"), { readOnly: true });
  try {
    assert.equal(db.prepare("SELECT count(*) AS n FROM fleet_receipts").get()?.n, 256);
  } finally {
    db.close();
  }
  assert.equal(await runtime.call(app, "mutations", "add", null, { idempotencyKey: "255" }), 257);
  assert.equal(
    await runtime.call(app, "mutations", "add", "ok", { idempotencyKey: "action" }),
    258,
  );
}, 15000);

test("root persists and the Apple profile contains only a public certificate", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-v2-cert-"));
  cleanups.push(() => fs.rmSync(home, { recursive: true, force: true }));
  const rootPem = authority(home).pem;
  assert.equal(authority(home).pem, rootPem);
  const profile = mobileProfile(home);
  assert.match(profile, /com.apple.security.root/);
  assert.doesNotMatch(profile, /PRIVATE KEY|com.apple.vpn|com.apple.mdm/);
  const data = /<data>([^<]+)<\/data>/.exec(profile)![1];
  assert.equal(
    new X509Certificate(Buffer.from(data, "base64")).toString(),
    new X509Certificate(rootPem).toString(),
  );
});

test("one Gate and gateway serve apps from another computer with a pinned root and one-use invitation", async () => {
  const { home, daemon, ca } = await fixture();
  const nodeHome = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-v2-node-"));
  const project = path.join(nodeHome, "remote-notes");
  execFileSync(process.execPath, [cli, "init", project, "--json"], {
    env: { ...process.env, FLEET_V2_HOME: nodeHome },
    stdio: "pipe",
  });
  const manifestPath = path.join(project, "fleet.json");
  write(manifestPath, {
    ...read<Record<string, unknown>>(manifestPath, {}),
    title: "Remote notes",
    icon: "/icon.png",
  });
  const remoteClient = path.join(project, "client", "index.tsx");
  write(remoteClient, fs.readFileSync(remoteClient, "utf8").replace("import './style.css';\n", ""));
  // Use an asset too large for the peer JSON response limit.
  const icon = Buffer.alloc(6_100_000, 42);
  write(path.join(project, "public", "icon.png"), icon);
  const config = read<FleetConfig>(path.join(home, "config.json"), {} as FleetConfig);
  // The production enrollment validates Tailscale addresses. The test broker
  // explicitly allows loopback so this exercises actual TLS on random ports.
  await daemon.close();
  const gateway = await start(home, {
    hosts: ["127.0.0.1"],
    httpsPort: 0,
    adminPort: 0,
    noDns: true,
    allowLoopbackPeers: true,
  });
  const nodeRef: { current?: Awaited<ReturnType<typeof start>> } = {};
  cleanups.push(async () => {
    await nodeRef.current?.close();
    await gateway.close();
    await wait(100);
    fs.rmSync(nodeHome, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 100,
    });
  });
  const invite = new Peers(home, gateway.runtime, {
    allowLoopback: true,
  }).invite({ ...config, addresses: ["127.0.0.1"], httpsPort: gateway.httpsPort }, ca);
  write(path.join(nodeHome, "config.json"), {
    version: 2,
    mode: "node",
    nodeId: randomUUID(),
    nodeToken: secret(),
    addresses: ["127.0.0.1"],
    httpsPort: 443,
    adminPort: 0,
    gateway: {
      address: "127.0.0.1",
      port: gateway.httpsPort,
      ca,
      joinToken: invite.token,
    },
  });
  // Without heartbeats, only the changes themselves can reach the gateway.
  const node = await start(nodeHome, { nodePort: 0, adminPort: 0, announceMs: 60_000 });
  nodeRef.current = node;
  const registeredPeers = read<PeerRecord[]>(path.join(home, "peers.json"), []);
  assert.equal(registeredPeers.length, 1);
  assert.equal(
    Object.keys(read<Record<string, unknown>>(path.join(home, "node-invites.json"), {})).length,
    0,
  );
  const aliasTarget = "http://service.example.test/";
  await assert.rejects(
    runCli(home, "alias", "remote-notes", aliasTarget),
    /belongs to a Fleet app/,
  );
  await runCli(home, "alias", "media", aliasTarget);
  const [registered] = registeredPeers;
  const peerRevision = registered.apps.find((app) => app.name === "remote-notes")?.revision;
  assert.ok(peerRevision);
  const diagnostics = await runCli<Array<{ check: string; ok: boolean | null; revision?: string }>>(
    home,
    "doctor",
    "remote-notes",
  );
  assert.equal(diagnostics.find((row) => row.check === "revision")?.revision, peerRevision);
  assert.equal(diagnostics.find((row) => row.check === "tls")?.ok, true);
  assert.equal(diagnostics.find((row) => row.check === "assets")?.ok, true);
  await assert.rejects(
    peerRequest(
      {
        address: "127.0.0.1",
        port: gateway.httpsPort,
        ca,
        token: registered.token,
        route: "/__fleet/peers/register",
      },
      "register",
      { ...registered, apps: [...registered.apps, { id: randomUUID(), name: "media" }] },
    ),
    /The name media is already in use in Fleet/,
  );
  const auth = await signin(gateway, ca, "remote-notes");
  const checkout = node.runtime.find("remote-notes")!;
  assert.equal((await request(gateway, ca, "remote-notes.fleet", "/", auth)).status, 200);
  // Opening the page starts the worker on the computer that hosts the app.
  await until(() => checkout.worker && !checkout.warming);
  const response = await request(
    gateway,
    ca,
    "remote-notes.fleet",
    "/__fleet/api/mutations/addNote",
    {
      ...auth,
      method: "POST",
      data: JSON.stringify({ text: "Stored on the checkout computer" }),
    },
  );
  assert.equal(response.status, 200, response.text);
  const query = await request(gateway, ca, "remote-notes.fleet", "/__fleet/api/queries/notes", {
    ...auth,
    method: "POST",
    data: "null",
  });
  assert.equal(
    (JSON.parse(query.text) as { value: Array<{ text: string }> }).value[0].text,
    "Stored on the checkout computer",
  );
  const keyed = () =>
    request(gateway, ca, "remote-notes.fleet", "/__fleet/api/keyed-mutations/addNote", {
      ...auth,
      method: "POST",
      data: JSON.stringify({ text: "Once" }),
      headers: { "Idempotency-Key": "remote-1" },
    });
  // An old node accepts call but rejects the new method. Exercise its unknown-method
  // response over TLS and check that the gateway never falls back to call.
  const call = Peers.prototype.call;
  const methods: string[] = [];
  Peers.prototype.call = function (app, method, args) {
    if (method === "call" || method === "keyedMutation") methods.push(method);
    return call.call(this, app, method === "keyedMutation" ? "unsupported" : method, args);
  };
  try {
    const unsupported = await keyed();
    assert.equal(unsupported.status, 500);
    assert.match(unsupported.text, /Unknown computer operation/);
    assert.deepEqual(methods, ["keyedMutation"]);
  } finally {
    Peers.prototype.call = call;
  }
  const before = checkout.dataVersion;
  const firstWrite = await keyed();
  const retried = await keyed();
  assert.equal(firstWrite.status, 200, firstWrite.text);
  assert.equal(retried.status, 200, retried.text);
  assert.equal(JSON.parse(firstWrite.text).value.text, "Once");
  assert.equal(retried.text, firstWrite.text);
  assert.equal(checkout.dataVersion, before + 1);
  const stream = await streamEvents(gateway, ca, "remote-notes.fleet", auth);
  try {
    await until(() => stream.events.length > 0, 1000);
    const nodeVersion = node.runtime.find("remote-notes")!.dataVersion;
    const pushed = await request(
      gateway,
      ca,
      "remote-notes.fleet",
      "/__fleet/api/mutations/addNote",
      {
        ...auth,
        method: "POST",
        data: JSON.stringify({ text: "Peer push invalidation" }),
      },
    );
    assert.equal(pushed.status, 200, pushed.text);
    assert.equal(pushed.headers["x-fleet-data-version"], String(nodeVersion + 1));
    await until(
      () =>
        stream.events.some(
          (event) => event.type === "data" && Number(event.dataVersion) >= nodeVersion + 1,
        ),
      2000,
    );
  } finally {
    stream.close();
  }
  const bundle = await request(gateway, ca, "remote-notes.fleet", "/app.js", auth);
  assert.equal(bundle.status, 200);
  assert.ok(bundle.text.length > 1000);
  assert.match(String(bundle.headers["cache-control"]), /no-cache/);
  const versionedPath = `/app.js?v=${peerRevision}`;
  const compressed = await request(gateway, ca, "remote-notes.fleet", versionedPath, {
    ...auth,
    headers: { "Accept-Encoding": "gzip, br" },
  });
  assert.equal(compressed.status, 200);
  assert.equal(compressed.headers["content-encoding"], "br");
  assert.equal(compressed.headers["cache-control"], "private, max-age=31536000, immutable");
  assert.equal(compressed.headers.etag, `"${peerRevision}"`);
  assert.equal(zlib.brotliDecompressSync(compressed.raw).toString(), bundle.text);
  const gzipped = await request(gateway, ca, "remote-notes.fleet", versionedPath, {
    ...auth,
    headers: { "Accept-Encoding": "gzip, br;q=0" },
  });
  assert.equal(gzipped.status, 200);
  assert.equal(gzipped.headers["content-encoding"], "gzip");
  assert.equal(zlib.gunzipSync(gzipped.raw).toString(), bundle.text);
  const unchanged = await request(gateway, ca, "remote-notes.fleet", versionedPath, {
    ...auth,
    headers: { "If-None-Match": String(compressed.headers.etag) },
  });
  assert.equal(unchanged.status, 304);
  assert.equal(unchanged.text, "");
  assert.equal(unchanged.headers["cache-control"], "private, max-age=31536000, immutable");
  const asset = await request(gateway, ca, "remote-notes.fleet", "/icon.png", auth);
  assert.equal(asset.status, 200);
  assert.deepEqual(asset.raw, icon);
  assert.equal(asset.headers["content-type"], "image/png");
  assert.equal(asset.headers["x-content-type-options"], "nosniff");
  const head = await request(gateway, ca, "remote-notes.fleet", "/icon.png", {
    ...auth,
    method: "HEAD",
  });
  assert.equal(head.status, 200);
  assert.equal(head.headers["content-length"], String(icon.length));
  assert.equal(head.text, "");
  const cached = await request(gateway, ca, "remote-notes.fleet", "/icon.png", {
    ...auth,
    headers: { "If-None-Match": String(asset.headers.etag) },
  });
  assert.equal(cached.status, 304);
  const page = await request(gateway, ca, "remote-notes.fleet", "/watch/123", auth);
  assert.match(page.text, /<title>Remote notes<\/title>/);
  assert.match(page.text, /<link rel="icon" href="\/icon.png">/);
  assert.doesNotMatch(page.text, /<link rel="stylesheet" href="\/app\.css/);
  const inspect = await runCli<{ operations: Record<string, string[]> }>(
    home,
    "inspect",
    "remote-notes",
  );
  assert.deepEqual(inspect.operations.queries, ["notes"]);
  const report = await request(gateway, ca, "remote-notes.fleet", "/__fleet/client-error", {
    ...auth,
    method: "POST",
    data: '{"message":"Remote crash"}',
  });
  assert.equal(report.status, 204);
  assert.ok(
    (await runCli<{ lines: string[] }>(nodeHome, "logs", "remote-notes")).lines.some((line) =>
      line.endsWith("Client error: Remote crash"),
    ),
  );
  const computers = await runCli<
    Array<{
      id: string;
      online: boolean;
      address: string;
      port: number;
      apps: Array<{ name: string; running: boolean; revision: string | null }>;
    }>
  >(home, "peers");
  assert.equal(computers.length, 1);
  assert.equal(computers[0].id, registered.id);
  assert.equal(computers[0].online, true);
  assert.equal(computers[0].apps[0].name, "remote-notes");
  assert.equal(computers[0].apps[0].revision, peerRevision);
  assert.equal("token" in computers[0], false);
  assert.equal("ca" in computers[0], false);
  const nodeApp = node.runtime.find("remote-notes")!;
  assert.ok(fs.existsSync(path.join(nodeHome, "data", nodeApp.id, "app.sqlite")));
  assert.equal(fs.existsSync(path.join(home, "data", nodeApp.id)), false);
  const reload = await streamEvents(gateway, ca, "remote-notes.fleet", auth);
  try {
    await until(() => reload.events.length > 0);
    assert.equal(reload.events[0].revision, peerRevision);
    fs.appendFileSync(remoteClient, "\nconsole.log('edited');\n");
    nodeApp.dirty = true;
    await node.runtime.build(nodeApp);
    assert.notEqual(nodeApp.revision, peerRevision);
    await until(() =>
      reload.events.some(
        (event) => event.type === "revision" && event.revision === nodeApp.revision,
      ),
    );
  } finally {
    reload.close();
  }
  await node.close();
  nodeRef.current = undefined;
  assert.deepEqual(await runCli(home, "peers", "remove", registered.id), {
    removed: true,
    id: registered.id,
  });
  assert.deepEqual(await runCli(home, "peers"), []);
  assert.equal(read<PeerRecord[]>(path.join(home, "peers.json"), []).length, 0);
});

test("the phone setup delivers only the profile, signs in at gate.fleet/phone, and turns off setup automatically", async () => {
  let phoneOffCalls = 0;
  const { daemon, ca } = await fixture({
    disablePhoneRoute: async () => {
      phoneOffCalls++;
      return { removed: true };
    },
  });
  const setup = await fetch(`http://127.0.0.1:${daemon.adminPort}${daemon.setupPath}`);
  assert.equal(setup.status, 200);
  const html = await setup.text();
  assert.match(html, /VPN &amp; Device Management/);
  assert.match(html, /Certificate Trust Settings/);
  const link = /href="([^"]+\/phone\?ticket=[^"]+)"/.exec(html)![1];
  const profile = await fetch(
    `http://127.0.0.1:${daemon.adminPort}${daemon.setupPath}/fleet.mobileconfig`,
  );
  assert.equal(profile.status, 200);
  assert.match(String(profile.headers.get("content-type")), /application\/x-apple-aspen-config/);
  assert.doesNotMatch(await profile.text(), /PRIVATE KEY/);
  const setupFont = await fetch(
    `http://127.0.0.1:${daemon.adminPort}${daemon.setupPath}/geist-pixel-square.woff2`,
  );
  assert.equal(setupFont.status, 200);
  assert.equal(setupFont.headers.get("content-type"), "font/woff2");
  const gateFont = await request(
    daemon,
    ca,
    "gate.fleet",
    "/__fleet/assets/geist-pixel-square.woff2",
  );
  assert.equal(gateFont.status, 200);
  assert.equal(gateFont.headers["content-type"], "font/woff2");
  assert.match(String(gateFont.headers["cache-control"]), /immutable/);
  assert.equal(
    (await fetch(`http://127.0.0.1:${daemon.adminPort}/s/wrong/fleet.mobileconfig`)).status,
    403,
  );
  assert.match(daemon.setupPath, /^\/s\/[\w-]{12}$/);
  for (const route of ["/", daemon.setupPath.slice(0, -3), "/setup/old-style-link"]) {
    const broken = await fetch(`http://127.0.0.1:${daemon.adminPort}${route}`);
    assert.equal(broken.status, 403);
    assert.match(await broken.text(), /This setup link <span>didn't work/);
  }
  assert.equal((await fetch(`http://127.0.0.1:${daemon.adminPort}/rpc`)).status, 403);
  assert.equal(phoneOffCalls, 0);
  const url = new URL(link);
  const claim = await request(daemon, ca, "gate.fleet", url.pathname + url.search);
  assert.equal(claim.status, 303);
  assert.equal(claim.headers.location, "/phone");
  assert.equal(phoneOffCalls, 1);
  assert.equal(
    (await fetch(`http://127.0.0.1:${daemon.adminPort}${daemon.setupPath}`)).status,
    403,
  );
  const gateCookie = claim.headers["set-cookie"]![0].split(";")[0];
  const phonePage = await request(daemon, ca, "gate.fleet", "/phone", {
    cookie: gateCookie,
  });
  assert.equal(phonePage.status, 200);
  assert.match(phonePage.text, /Phone connected/);
  assert.match(phonePage.text, /turned off automatically/);
  assert.match(phonePage.text, /notes/);
  const index = await request(daemon, ca, "gate.fleet", "/", {
    cookie: gateCookie,
  });
  assert.equal(index.status, 200);
  assert.match(index.text, /notes/);
  const replay = await request(daemon, ca, "gate.fleet", url.pathname + url.search);
  assert.equal(replay.headers["set-cookie"], undefined);
  assert.equal(phoneOffCalls, 1);
});

test("daily snapshots verify restores, rotate owned files and survive a missing destination", async () => {
  const { home, daemon, project } = await fixture({ pollMs: 3600000 });
  const app = daemon.runtime.find("notes")!;
  const dest = path.join(home, "copies");
  fs.mkdirSync(dest);
  await daemon.runtime.call(app, "mutations", "addNote", { text: "saved" });
  assert.equal((await runCli(home, "backups", "notes")).enabled, false);
  await assert.rejects(
    runCli(home, "backups", "notes", "enable", "--copy-to", project),
    /outside app/,
  );
  await runCli(home, "backups", "notes", "enable", "--keep", "1", "--copy-to", dest);
  const { runScheduled, BackupScheduler } = await import("../src/backups.ts");
  const schedule = new BackupScheduler();
  schedule.tick(home, daemon.runtime.apps, (_, message) => assert.fail(message));
  await schedule.running;
  type Status = {
    enabled: boolean;
    local: { file: string; ageSeconds: number };
    copy: { file: string; error?: string };
  };
  const status = () => runCli<Status>(home, "backups", "notes", "status");
  const first = await status();
  assert.ok(first.local.ageSeconds < 30);
  assert.deepEqual(fs.readFileSync(first.local.file), fs.readFileSync(first.copy.file));
  const manual = path.join(path.dirname(first.local.file), "manual.sqlite");
  await exportData(home, "notes", manual);
  const run = { home, id: app.id, now: Date.now() + 86400001 };
  await daemon.runtime.call(app, "mutations", "addNote", { text: "newer" });
  fs.renameSync(dest, dest + "-offline");
  await assert.rejects(runScheduled(run));
  const second = await status();
  assert.ok(second.copy.error);
  assert.ok(fs.existsSync(second.local.file));
  assert.equal(fs.existsSync(first.local.file), false);
  assert.ok(fs.existsSync(manual));
  fs.renameSync(dest + "-offline", dest);
  // A damaged source must fail the copy restore drill before retention runs.
  const bytes = fs.readFileSync(second.local.file);
  fs.writeFileSync(second.local.file, "damaged");
  await assert.rejects(runScheduled({ ...run, now: run.now + 3600001 }));
  assert.ok(fs.existsSync(first.copy.file));
  fs.writeFileSync(second.local.file, bytes);
  await runScheduled({ ...run, now: run.now + 7200002 });
  assert.equal((await status()).copy.error, undefined);
  assert.equal(fs.existsSync(first.copy.file), false);
  await runCli(home, "backups", "notes", "disable");
  await runScheduled({ ...run, now: run.now + 86400001 });
  assert.equal((await status()).local.file, second.local.file);
  const live = await daemon.runtime.call(app, "queries", "notes", null);
  assert.match(JSON.stringify(live), /newer/);
  const copy = new DatabaseSync(second.local.file, { readOnly: true });
  try {
    assert.match(JSON.stringify(copy.prepare("SELECT value FROM kv").all()), /newer/);
  } finally {
    copy.close();
  }
}, 15000);

test("ctx.db.page scans beyond the list cap and bounds UTF-8 output", async () => {
  const { project, daemon } = await fixture({ idleMs: 60_000, pollMs: 60_000 });
  const app = daemon.runtime.find("notes")!;
  app.watcher?.close();
  app.watcher = null;
  write(
    path.join(project, "server", "index.ts"),
    `
    export default {
      mutations: {
        seed({ db }, keys) {
          for (const key of keys) db.set(key, key);
          for (let i = 0; i < 10000; i++) db.set("row:" + String(i).padStart(5, "0"), i);
          for (const key of ["big:a", "big:b"]) db.set(key, "é".repeat(550000));
          db.set("huge", "é".repeat(1100000));
        },
      },
      queries: {
        page: ({ db }, { prefix, ...options }) => db.page(prefix, options),
        list: ({ db }) => db.list("row:"),
      },
    };
  `,
  );
  app.dirty = true;
  await daemon.runtime.build(app);
  assert.equal(app.buildError, null);
  const keys = ["", "a", "a\0b", "aé", "a😀", "b", "\u{10ffff}", "\u{10ffff}z"];
  await daemon.runtime.call(app, "mutations", "seed", keys);
  const page = (prefix: string, limit?: number, cursor?: string | null) =>
    daemon.runtime.call(app, "queries", "page", { prefix, limit, cursor }) as Promise<{
      items: { key: string; value: unknown }[];
      cursor: string | null;
    }>;
  assert.equal((await page("", 1)).cursor, "");
  assert.equal((await page("", 1, "")).items[0].key, "a");
  assert.deepEqual(
    (await page("a")).items.map((x) => x.key),
    keys.slice(1, 5),
  );
  assert.deepEqual(
    (await page(keys[6])).items.map((x) => x.key),
    keys.slice(6),
  );
  await assert.rejects(page("a", 1, "b"), /cursor/);
  await assert.rejects(page("a", 0), /limit/);
  const large = await page("big:");
  assert.equal(large.cursor, "big:a");
  assert.equal((await page("big:", 2, large.cursor)).cursor, null);
  await assert.rejects(page("huge"), /single entry/);
  const list = (await daemon.runtime.call(app, "queries", "list", null)) as unknown[];
  assert.equal(list.length, 1000);
  const first = await page("row:");
  assert.deepEqual(first.items, list.slice(0, 50));
  assert.ok(
    Buffer.byteLength(JSON.stringify(first)) < Buffer.byteLength(JSON.stringify(list)) / 10,
  );
  let cursor: string | null = null;
  let index = 0;
  do {
    const next = await page("row:", 237, cursor);
    for (const entry of next.items) assert.equal(entry.value, index++);
    cursor = next.cursor;
  } while (cursor !== null);
  assert.equal(index, 10000);
});
