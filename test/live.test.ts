import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { afterEach, jest, test } from "bun:test";
import type { OperationMap } from "../src/app-definition.ts";
import { Runtime } from "../src/runtime.ts";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  jest.useRealTimers();
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

async function fixture() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-v2-live-"));
  const project = path.join(home, "notes");
  execFileSync(process.execPath, [cli, "init", project, "--json"], {
    env: { ...process.env, FLEET_V2_HOME: home },
    stdio: "pipe",
  });
  const runtime = new Runtime(home, { pollMs: 3_600_000 });
  cleanups.push(async () => {
    await runtime.close();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 10 });
  });
  const app = runtime.find("notes");
  assert.ok(app);
  assert.ok(await runtime.build(app));
  return { app, runtime, project };
}

test("an edit rebuilds the app and announces it without waiting for a tick", async () => {
  const { app, runtime, project } = await fixture();
  const first = app.revision;
  const announced = new Promise<string | undefined>((resolve) =>
    runtime.onRevision((built) => {
      if (built === app) resolve(built.revision);
    }),
  );
  await delay(100);
  fs.appendFileSync(path.join(project, "client", "index.tsx"), "\n// edit\n");
  const revision = await Promise.race([
    announced,
    delay(5000, undefined, { ref: false }).then(() => assert.fail("No rebuild after the edit.")),
  ]);
  assert.notEqual(revision, first);
});

test("nearby edits to different files rebuild once even when ticks run between them", async () => {
  const { app, runtime, project } = await fixture();
  // Schedule edits directly so file watcher delivery cannot race a tick.
  app.watcher?.close();
  app.watcher = null;
  jest.useFakeTimers();

  const revisions: Array<string | undefined> = [];
  runtime.onRevision((built) => revisions.push(built.revision));
  const first = app.revision;
  const edit = (file: string) => {
    fs.appendFileSync(path.join(project, "client", file), "\n/* edit */\n");
    app.dirty = true;
    runtime.scheduleBuild(app);
  };

  edit("index.tsx");
  await runtime.tick();
  assert.equal(app.revision, first);
  jest.advanceTimersByTime(200);
  assert.equal(app.building, null);

  edit("style.css");
  await runtime.tick();
  assert.equal(app.revision, first);
  jest.advanceTimersByTime(50);
  assert.equal(app.building, null);

  jest.advanceTimersByTime(200);
  jest.useRealTimers();
  assert.equal(await app.building, true);
  assert.notEqual(app.revision, first);
  assert.deepEqual(revisions, [app.revision]);
});

test("a rebuild reuses unchanged public files without exposing them to later edits", async () => {
  const { app, runtime, project } = await fixture();
  app.watcher?.close();
  app.watcher = null;
  const root = path.join(project, "public");
  const rebuild = async () => {
    fs.appendFileSync(path.join(project, "client", "index.tsx"), "\n// edit\n");
    app.dirty = true;
    const previous = app.buildDir;
    assert.equal(await runtime.build(app), true);
    assert.equal(app.buildError, null);
    assert.notEqual(app.buildDir, previous);
    return path.join(app.buildDir!, "public");
  };
  const text = (dir: string, name: string) => fs.readFileSync(path.join(dir, name), "utf8");
  const inode = (dir: string, name: string) =>
    fs.statSync(path.join(dir, name), { bigint: true }).ino;

  fs.mkdirSync(path.join(root, "nested"));
  fs.writeFileSync(path.join(root, "nested", "same.txt"), "same");
  fs.writeFileSync(path.join(root, "edited.txt"), "one");
  fs.writeFileSync(path.join(root, "removed.txt"), "gone");
  fs.writeFileSync(path.join(root, "damaged.txt"), "whole");
  fs.writeFileSync(path.join(root, "overwritten.txt"), "right");
  const large = Buffer.alloc(256 * 1024, 42);
  fs.writeFileSync(path.join(root, "large.bin"), large);
  const first = await rebuild();
  const same = path.join("nested", "same.txt");
  assert.notEqual(inode(first, same), inode(root, same));

  // Same length, in place, with the old mtime restored.
  const { atime, mtime } = fs.statSync(path.join(root, "edited.txt"));
  await delay(20);
  fs.writeFileSync(path.join(root, "edited.txt"), "two");
  fs.utimesSync(path.join(root, "edited.txt"), atime, mtime);
  fs.rmSync(path.join(root, "removed.txt"));
  fs.writeFileSync(path.join(first, "damaged.txt"), "");
  fs.writeFileSync(path.join(first, "overwritten.txt"), "wrong");
  const second = await rebuild();
  assert.equal(inode(second, same), inode(first, same));
  assert.equal(inode(second, "large.bin"), inode(first, "large.bin"));
  assert.deepEqual(fs.readFileSync(path.join(second, "large.bin")), large);
  assert.equal(text(second, "edited.txt"), "two");
  assert.equal(text(first, "edited.txt"), "one");
  assert.equal(text(second, "damaged.txt"), "whole");
  assert.equal(text(second, "overwritten.txt"), "right");
  assert.equal(fs.existsSync(path.join(second, "removed.txt")), false);

  // Old builds are pruned, and the shared copies outlive them.
  fs.writeFileSync(path.join(root, same), "live");
  assert.equal(text(second, same), "same");
  const third = await rebuild();
  assert.equal(text(third, same), "live");
  await rebuild();
  await Promise.all(runtime.pruning);
  assert.equal(fs.existsSync(first), false);
  assert.equal(text(second, same), "same");
  assert.equal(
    fs.readdirSync(path.dirname(app.buildDir!)).filter((n) => n !== "current.json").length,
    3,
  );
});

test("an unchanged legacy public snapshot gets a manifest on upgrade", async () => {
  const { app, runtime } = await fixture();
  app.watcher?.close();
  app.watcher = null;
  const dir = app.buildDir!;
  const manifest = path.join(dir, "public.json");
  const expected = JSON.parse(fs.readFileSync(manifest, "utf8"));
  const file = path.join(dir, "public", Object.keys(expected)[0]!);
  const original = fs.readFileSync(file);
  fs.rmSync(manifest);
  fs.writeFileSync(file, "stale");
  app.checked = undefined;
  assert.equal(await runtime.build(app), true);
  assert.equal(app.buildError, null);
  assert.equal(app.buildDir, dir);
  assert.deepEqual(JSON.parse(fs.readFileSync(manifest, "utf8")), expected);
  assert.deepEqual(fs.readFileSync(file), original);
});

test("a failed validation does not leave a partial public snapshot for its retry", async () => {
  const { app, runtime, project } = await fixture();
  app.watcher?.close();
  app.watcher = null;
  const first = app.buildDir!;
  fs.writeFileSync(path.join(first, "public.json"), "{ damaged");
  const root = path.join(project, "public", "many");
  fs.mkdirSync(root);
  for (let i = 0; i < 300; i++) fs.writeFileSync(path.join(root, `${i}.txt`), String(i));
  const validate = runtime.validate.bind(runtime);
  runtime.validate = () => Promise.reject(new Error("Transient validation failure."));
  app.dirty = true;
  await runtime.build(app);
  assert.equal(app.buildError, "Transient validation failure.");
  assert.equal(app.buildDir, first);
  assert.deepEqual(
    fs.readdirSync(path.dirname(first)).filter((name) => name !== "current.json"),
    [path.basename(first)],
  );

  runtime.validate = validate;
  app.buildRetryAt = 0;
  assert.equal(await runtime.build(app), true);
  assert.equal(app.buildError, null);
  assert.notEqual(app.buildDir, first);
  assert.equal(fs.readdirSync(path.join(app.buildDir!, "public", "many")).length, 300);
});

test("a transient validation failure retries unchanged input with backoff", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-v2-retry-"));
  const project = path.join(home, "notes");
  execFileSync(process.execPath, [cli, "init", project, "--json"], {
    env: { ...process.env, FLEET_V2_HOME: home },
    stdio: "pipe",
  });
  let validationAttempts = 0;
  class FlakyRuntime extends Runtime {
    validate(modulePath: string): Promise<OperationMap> {
      validationAttempts++;
      if (validationAttempts === 1) {
        return Promise.reject(new Error("Transient validation failure."));
      }
      return super.validate(modulePath);
    }
  }
  const runtime = new FlakyRuntime(home, { pollMs: 3_600_000 });
  cleanups.push(async () => {
    await runtime.close();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 10 });
  });
  const app = runtime.find("notes");
  assert.ok(app);

  assert.equal(await runtime.build(app), false);
  assert.equal(validationAttempts, 1);
  assert.equal(await runtime.build(app), false);
  assert.equal(validationAttempts, 1);

  await delay(2_100);
  assert.equal(await runtime.build(app), true);
  assert.equal(validationAttempts, 2);
  assert.ok(app.revision);
  assert.equal(await runtime.build(app), true);
  assert.equal(validationAttempts, 2);
});

test("data versions never repeat after a crash and do not write a file per commit", async () => {
  const { app, runtime, project } = await fixture();
  const home = path.dirname(project);
  const file = path.join(home, "data-versions.json");
  const announced: number[] = [];
  runtime.onData((changed) => announced.push(changed.dataVersion));
  await runtime.call(app, "mutations", "addNote", { text: "One" });
  const inode = fs.statSync(file, { bigint: true }).ino;
  await runtime.call(app, "mutations", "addNote", { text: "Two" });
  await runtime.call(app, "mutations", "addNote", { text: "Three" });
  assert.deepEqual(announced, [1, 2, 3]);
  assert.equal(fs.statSync(file, { bigint: true }).ino, inode, "A commit rewrote the file.");

  // A second runtime sees only what a crashed one left on disk.
  const reopen = () => {
    const next = new Runtime(home, { pollMs: 3_600_000 });
    cleanups.push(() => next.close());
    const found = next.find("notes");
    assert.ok(found);
    return { next, found };
  };
  const first = reopen();
  assert.ok(first.found.dataVersion >= app.dataVersion);
  // Run past the reserved block, then crash again.
  const start = first.found.dataVersion;
  for (let i = 0; i < 2_500; i++) first.next.dataChanged(first.found);
  assert.equal(first.found.dataVersion, start + 2_500);
  assert.ok(reopen().found.dataVersion >= first.found.dataVersion);
});

test("client edits keep a pending mutation and idle unload still reopens the latest build", async () => {
  const { app, runtime, project } = await fixture();
  app.watcher?.close();
  app.watcher = null;
  fs.writeFileSync(
    path.join(project, "server", "index.ts"),
    `
    let release;
    export default {
      mutations:{async save(ctx){
        ctx.db.set("saved",true);
        await new Promise(resolve => { release = resolve; });
        return "committed";
      }},
      queries:{
        ready(){return Boolean(release)},
        resume(){ release(); },
        saved(ctx){return ctx.db.get("saved")}
      }
    };
  `,
  );
  await runtime.settleBuild(app);
  const worker = await runtime.wake(app);
  const pending = runtime.call(app, "mutations", "save", null);
  void pending.catch(() => {});
  const deadline = Date.now() + 2000;
  while (!(await runtime.call(app, "queries", "ready", null))) {
    assert.ok(Date.now() < deadline, "The mutation did not start.");
    await delay(5);
  }
  const revision = app.revision;
  for (const file of ["index.tsx", "style.css", "index.tsx"]) {
    fs.appendFileSync(path.join(project, "client", file), "\n/* client edit */\n");
    await runtime.settleBuild(app);
    assert.equal(app.buildError, null);
    assert.ok(app.worker === worker, "A client edit interrupted the mutation.");
  }
  assert.notEqual(app.revision, revision);
  await runtime.call(app, "queries", "resume", null);
  assert.equal(await pending, "committed");
  app.lastUsed = 0;
  await runtime.tick();
  assert.equal(app.worker, null);
  assert.equal(await runtime.call(app, "queries", "saved", null), true);
  assert.equal(app.generation, 2);
});

test("shared inputs, environment changes and unknown dependencies replace the worker", async () => {
  const { app, runtime, project } = await fixture();
  app.watcher?.close();
  app.watcher = null;
  const shared = path.join(project, "client", "shared.ts");
  const client = path.join(project, "client", "index.tsx");
  const server = path.join(project, "server", "index.ts");
  fs.writeFileSync(shared, "export const label = 'first';");
  fs.appendFileSync(client, "\nimport { label } from './shared'; document.title=label;");
  fs.writeFileSync(
    server,
    `import { label } from '../client/shared'; export default {queries:{read(ctx){return [label,ctx.env.TEST]}}};`,
  );
  await runtime.settleBuild(app);
  const read = () => runtime.call(app, "queries", "read", null);
  assert.deepEqual(await read(), ["first", null]);
  const edit = async (file: string, content: string) => {
    const generation = app.generation;
    fs.writeFileSync(file, content);
    await runtime.settleBuild(app);
    assert.equal(app.buildError, null);
    const value = await read();
    assert.equal(app.generation, generation + 1);
    return value;
  };
  // Even a shared edit that compiles to identical bytes requires a new worker.
  await edit(shared, "export const label = 'first'; // changed");
  assert.deepEqual(await edit(shared, "export const label = 'second';"), ["second", null]);
  assert.deepEqual(await edit(path.join(project, ".env.fleet.server"), "TEST=updated"), [
    "second",
    "updated",
  ]);
  // An editor can restore an environment file's timestamp while saving the UI.
  const env = path.join(project, ".env.fleet.server");
  const original = fs.statSync(env);
  fs.writeFileSync(env, "TEST=changed");
  fs.utimesSync(env, original.atime, original.mtime);
  assert.deepEqual(await edit(client, fs.readFileSync(client, "utf8") + "\n// style"), [
    "second",
    "changed",
  ]);
  await edit(path.join(project, "client", "untracked.txt"), "unknown");
  await edit(
    server,
    `import fs from 'node:fs'; export default {queries:{read(){return typeof fs.readFile}}};`,
  );
  await edit(client, fs.readFileSync(client, "utf8") + "\n// edit");
});
