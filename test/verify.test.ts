import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "bun:test";
import { browserTools, runChecks } from "../scripts/verify.ts";

const directories: string[] = [];
afterEach(() => {
  for (const dir of directories.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
function temporary(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-verify-test-"));
  directories.push(dir);
  return dir;
}

test("verify runs checks together and reports every failure with its output", async () => {
  const dir = temporary();
  // Each check exits only after the other has started, so running them in turn cannot pass.
  const meet = (own: string, other: string) =>
    `const fs = require("node:fs");
     fs.writeFileSync(${JSON.stringify(path.join(dir, own))}, "");
     while (!fs.existsSync(${JSON.stringify(path.join(dir, other))})) await Bun.sleep(5);`;
  const script = (code: string) => [process.execPath, "-e", code];
  const lines: string[] = [];
  const log = (line: string) => lines.push(line);

  const passed = await runChecks(
    [
      { name: "one", cmd: script(`${meet("a", "b")} console.log(" 3 pass\\n 2 skip");`) },
      { name: "two", cmd: script(meet("b", "a")) },
    ],
    process.env,
    log,
  );
  assert.equal(passed, true);
  assert.match(
    lines.find((line) => line.includes("one"))!,
    /^ok .*: 3 pass, 2 skip$/,
  );

  lines.length = 0;
  const failed = await runChecks(
    [
      { name: "good", cmd: script("") },
      { name: "bad", cmd: script('console.log("first detail"); process.exit(3);') },
      { name: "worse", cmd: script('console.error("second detail"); process.exit(4);') },
    ],
    process.env,
    log,
  );
  assert.equal(failed, false);
  assert.equal(lines.length, 3);
  assert.match(lines.join("\n"), /FAIL bad .*exit 3\)\nfirst detail/);
  assert.match(lines.join("\n"), /FAIL worse .*exit 4\)\nsecond detail/);
});

test("verify picks the newest browser that starts and respects explicit paths", () => {
  const explicit = { FLEET_BROWSER_EXECUTABLE: "/browser", FLEET_CERTUTIL: "/certutil" };
  assert.deepEqual(browserTools(explicit, "/missing", "darwin"), {
    browser: "/browser",
    certutil: "/certutil",
  });
  assert.equal(browserTools({ PATH: "" }, "/missing", "linux"), null);
  if (process.platform === "win32") return;

  const cache = temporary();
  const add = (revision: number, exit: number) => {
    const file = path.join(cache, `chromium-${revision}`, "chrome-linux64", "chrome");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `#!/bin/sh\nexit ${exit}\n`, { mode: 0o755 });
    return file;
  };
  add(9, 0);
  const newest = add(10, 0);
  add(11, 127);
  const env = { PATH: "", PLAYWRIGHT_BROWSERS_PATH: cache, FLEET_CERTUTIL: "/certutil" };
  assert.deepEqual(browserTools(env, "/missing", "linux"), {
    browser: newest,
    certutil: "/certutil",
  });
  assert.equal(browserTools(env, "/missing", "win32"), null);
});
