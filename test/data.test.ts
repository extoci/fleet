import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "bun:test";
import { restoreData } from "../src/data.ts";

test("restore rejects a live daemon even when its lock file is missing", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-data-test-"));
  try {
    fs.writeFileSync(
      path.join(home, "running.json"),
      JSON.stringify({
        pid: process.pid,
        httpsPort: 443,
        adminPort: 1,
        setupPath: "",
        started: new Date().toISOString(),
      }),
    );
    await assert.rejects(restoreData(home, "missing", inputPath(home)), /Stop Fleet/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

function inputPath(home: string): string {
  const file = path.join(home, "input.sqlite");
  fs.writeFileSync(file, "");
  return file;
}
