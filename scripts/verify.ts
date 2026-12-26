// Runs every root check at once and reports each as it finishes. Failures print
// their full output, and one failure never hides another.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface Check {
  name: string;
  cmd: string[];
}

type Env = Record<string, string | undefined>;

export async function runChecks(
  checks: Check[],
  env: Env = process.env,
  log: (line: string) => void = console.log,
): Promise<boolean> {
  const passed = await Promise.all(
    checks.map(async ({ name, cmd }) => {
      const started = performance.now();
      const child = Bun.spawn(cmd, { env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
      const [stdout, stderr, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      const seconds = ((performance.now() - started) / 1000).toFixed(1);
      const output = `${stdout}${stderr}`.trim();
      if (code !== 0) {
        log(`FAIL ${name} (${seconds}s, exit ${code})\n${output}`);
        return false;
      }
      // Test counts stay visible so skipped tests are never mistaken for passes.
      const counts = output.match(/^\s*\d+ (?:pass|skip)$/gm)?.map((line) => line.trim());
      log(`ok   ${name} (${seconds}s)${counts ? `: ${counts.join(", ")}` : ""}`);
      return true;
    }),
  );
  return passed.every(Boolean);
}

/** Finds the tools browser tests need. Linux only: other systems' certutil is a different program. */
export function browserTools(
  env: Env = process.env,
  home = os.homedir(),
  platform: string = process.platform,
): { browser: string; certutil: string } | null {
  if (env.FLEET_BROWSER_EXECUTABLE && env.FLEET_CERTUTIL) {
    return { browser: env.FLEET_BROWSER_EXECUTABLE, certutil: env.FLEET_CERTUTIL };
  }
  if (platform !== "linux") return null;
  const which = (name: string) => Bun.which(name, { PATH: env.PATH ?? "" });
  const certutil = env.FLEET_CERTUTIL || which("certutil");
  if (!certutil) return null;

  const cache = env.PLAYWRIGHT_BROWSERS_PATH || path.join(home, ".cache", "ms-playwright");
  const revision = (file: string) => Number(file.match(/-(\d+)\//)?.[1] ?? 0);
  const cached = fs.existsSync(cache)
    ? [
        ...new Bun.Glob(
          "chromium*-*/chrome*-linux*/{chrome,chrome-headless-shell,headless_shell}",
        ).scanSync({ cwd: cache }),
      ]
        .sort((a, b) => revision(b) - revision(a) || a.localeCompare(b))
        .map((file) => path.join(cache, file))
    : [];
  const candidates = env.FLEET_BROWSER_EXECUTABLE
    ? [env.FLEET_BROWSER_EXECUTABLE]
    : [...cached, which("chromium"), which("google-chrome")];
  for (const browser of candidates) {
    // A downloaded browser can be present but missing system libraries.
    if (browser && starts(browser)) return { browser, certutil };
  }
  return null;
}

function starts(browser: string): boolean {
  try {
    return (
      Bun.spawnSync([browser, "--version"], {
        stdin: "ignore",
        stdout: "ignore",
        stderr: "ignore",
        timeout: 5_000,
      }).exitCode === 0
    );
  } catch {
    return false;
  }
}

if (import.meta.main) {
  process.chdir(path.join(import.meta.dir, ".."));
  const bun = process.execPath;
  const tools = browserTools();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-verify-"));
  let ok: boolean;
  try {
    ok = await runChecks(
      [
        { name: "typecheck", cmd: [bun, "run", "typecheck"] },
        { name: "format", cmd: [bun, "run", "format:check"] },
        { name: "lint", cmd: [bun, "run", "lint", "--max-warnings", "0"] },
        { name: "tests", cmd: [bun, "run", "test"] },
      ],
      {
        ...process.env,
        FLEET_V2_HOME: home,
        ...(tools && {
          FLEET_BROWSER_EXECUTABLE: tools.browser,
          FLEET_CERTUTIL: tools.certutil,
        }),
      },
    );
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
  if (!tools) {
    console.log(
      "note browser tests were skipped: set FLEET_BROWSER_EXECUTABLE and FLEET_CERTUTIL to run them",
    );
  }
  process.exit(ok ? 0 : 1);
}
