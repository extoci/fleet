import fs from "node:fs";
import https from "node:https";
import path from "node:path";
import { authority } from "./certificates.ts";
import { type FleetConfig, configuration, read, type RunningInfo } from "./state.ts";

export interface RotateDeps {
  service: () => { home: string; active: boolean } | undefined;
  install: (home: string, config: FleetConfig) => Promise<void>;
  untrust: (certFile: string) => void;
  verify: (home: string, ca: string) => Promise<void>;
}

function daemonRunning(home: string): boolean {
  const running = read<RunningInfo | null>(path.join(home, "running.json"), null);
  if (!running) return false;
  try {
    process.kill(running.pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

function probe(port: number, ca: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const request = https.request(
      {
        host: "127.0.0.1",
        port,
        servername: "gate.fleet",
        headers: { Host: "gate.fleet" },
        path: "/__fleet/login",
        ca,
        agent: false,
        timeout: 3000,
      },
      (response) => {
        response.resume();
        if (response.statusCode === 200 || response.statusCode === 303) resolve();
        else reject(new Error(`Fleet Gate returned HTTP ${response.statusCode}.`));
      },
    );
    request.on("timeout", () => request.destroy(new Error("Fleet Gate did not answer.")));
    request.on("error", reject);
    request.end();
  });
}

/** Waits until Gate serves a certificate signed by exactly this root. */
export async function verifyGate(home: string, ca: string, timeout = 30_000): Promise<void> {
  const deadline = Date.now() + timeout;
  let last: unknown;
  do {
    const running = read<RunningInfo | null>(path.join(home, "running.json"), null);
    try {
      if (!running) throw new Error("Fleet has not started.");
      await probe(running.httpsPort, ca);
      return;
    } catch (error) {
      last = error;
    }
    await Bun.sleep(300);
  } while (Date.now() < deadline);
  throw new Error("Fleet did not start with its new certificate.", { cause: last });
}

/** Checks everything that can be refused before the user is asked to confirm. */
export function rotationPlan(
  home: string,
  service: RotateDeps["service"],
): { config: FleetConfig; managed: boolean } {
  const config = configuration(home);
  if (!config || !fs.existsSync(path.join(home, "pki", "root.pem"))) {
    throw new Error("Run fleet setup first.");
  }
  if (config.mode === "node") {
    throw new Error(
      "Run this on your Fleet gateway. This computer uses the gateway's certificate.",
    );
  }
  if (read<unknown[]>(path.join(home, "peers.json"), []).length) {
    throw new Error(
      "Joined computers only accept the current certificate. Remove them with fleet peers remove ID, then join them again afterwards.",
    );
  }
  for (const name of ["pki.previous", "pki.next"]) {
    if (fs.existsSync(path.join(home, name))) {
      throw new Error(
        `An earlier certificate change was interrupted. Check ${path.join(home, name)}.`,
      );
    }
  }
  const installed = service();
  const managed = Boolean(installed && path.resolve(installed.home) === path.resolve(home));
  if (!managed && daemonRunning(home)) {
    throw new Error("Stop the foreground Fleet daemon first.");
  }
  return { config, managed };
}

export async function rotateAuthority(
  home: string,
  deps: RotateDeps,
): Promise<{ managed: boolean; warning?: string }> {
  const { config, managed } = rotationPlan(home, deps.service);
  const current = path.join(home, "pki");
  const previous = path.join(home, "pki.previous");
  const next = path.join(home, "pki.next");

  // Build the new root completely before touching the one in use.
  try {
    authority(next);
    fs.renameSync(current, previous);
    try {
      fs.renameSync(path.join(next, "pki"), current);
    } catch (error) {
      fs.renameSync(previous, current);
      throw error;
    }
  } finally {
    fs.rmSync(next, { recursive: true, force: true });
  }

  if (managed) {
    try {
      await deps.install(home, config);
      await deps.verify(home, authority(home).pem);
    } catch (error) {
      const failed = path.join(home, "pki.next");
      fs.renameSync(current, failed);
      fs.renameSync(previous, current);
      try {
        await deps.install(home, config);
        await deps.verify(home, authority(home).pem);
      } catch (recovery) {
        throw new Error(
          `The new certificate failed and Fleet did not restart. Your original certificate is back in place. Run fleet setup --install. ${recovery instanceof Error ? recovery.message : String(recovery)}`,
          { cause: recovery },
        );
      }
      try {
        deps.untrust(path.join(failed, "root.pem"));
      } catch {
        // Its private key is deleted below, so a leftover entry is unusable.
      }
      fs.rmSync(failed, { recursive: true, force: true });
      throw new Error(
        `Fleet kept your original certificate. ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
  }

  let warning: string | undefined;
  if (managed) {
    try {
      deps.untrust(path.join(previous, "root.pem"));
    } catch {
      warning =
        "This computer may still list the old certificate. It can no longer be used because its private key is gone.";
    }
  }
  fs.rmSync(previous, { recursive: true, force: true });
  return { managed, ...(warning ? { warning } : {}) };
}
