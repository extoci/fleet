import assert from "node:assert/strict";
import { on } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Worker } from "node:worker_threads";
import { test } from "bun:test";

test("a v2.3.0 daemon can read a new worker's mutation and query replies after reinstall", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-worker-"));
  const worker = new Worker(new URL("../src/app-worker.ts", import.meta.url), {
    workerData: {
      database: path.join(dir, "app.sqlite"),
      module: new URL("../templates/server/index.ts", import.meta.url).href,
    },
  });
  try {
    const messages = on(worker, "message");
    const next = async () => (await messages.next()).value![0];
    const ready = await next();
    assert.equal(ready.ready, true);
    worker.postMessage({ id: "1", kind: "mutations", name: "addNote", input: { text: "saved" } });
    const change = await next();
    assert.equal(change.data, true);
    const write = await next();
    assert.equal(write.value?.text, "saved");
    worker.postMessage({ id: "2", kind: "queries", name: "notes", input: null });
    const read = await next();
    assert.deepEqual(read.value, [write.value]);
  } finally {
    await worker.terminate();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
