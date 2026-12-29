import fs from "node:fs";
import https from "node:https";
import path from "node:path";
import type { DoctorCheck } from "./cli-ui.ts";
import type { LocalAppState, Runtime } from "./runtime.ts";

export async function checkBuild(runtime: Runtime, app: LocalAppState): Promise<DoctorCheck[]> {
  const { revision, buildDir, doctorQuery } = app;
  if (!revision || !buildDir) {
    return [{ check: "revision", ok: false, error: "No active build. Check fleet logs." }];
  }
  const checks: DoctorCheck[] = [
    { check: "revision", ok: true, revision, detail: app.name + " " + revision.slice(0, 12) },
  ];
  if (app.buildError)
    checks.push({ check: "build", ok: false, error: "Last build failed. Check fleet logs." });
  const files = ["server.mjs"];
  if (app.hasClient) files.push("app.js");
  if (app.hasCss) files.push("app.css");
  const missing = files.filter((file) => {
    try {
      const stat = fs.lstatSync(path.join(buildDir, file));
      return !stat.isFile() || !stat.size;
    } catch {
      return true;
    }
  });
  checks.push(
    missing.length
      ? { check: "assets", ok: false, error: "Missing or empty " + missing.join(", ") }
      : { check: "assets", ok: true, detail: files.join(", ") },
  );
  if (!doctorQuery) {
    checks.push({ check: "probe", ok: null, skipped: true, reason: "No doctorQuery declared." });
  } else {
    try {
      // A cold wake can publish an edit. Never use a previous build's permission.
      const worker = await runtime.wake(app);
      if (app.worker !== worker || app.revision !== revision || app.doctorQuery !== doctorQuery)
        throw new Error();
      const result = await runtime.callEncoded(app, "queries", doctorQuery, null);
      if (result !== "true") throw new Error();
      checks.push({ check: "probe", ok: true, detail: doctorQuery });
    } catch {
      // Query values and thrown errors may contain private app data.
      checks.push({
        check: "probe",
        ok: false,
        error: "The declared query must return true. Check fleet logs.",
      });
    }
  }
  return checks;
}

// Check SNI, the Fleet CA and the real unauthenticated route without creating a session.
export async function checkTls(home: string, app: string, port: number): Promise<DoctorCheck> {
  const servername = app + ".fleet";
  try {
    await new Promise<void>((resolve, reject) => {
      const request = https.get(
        {
          hostname: "127.0.0.1",
          port,
          servername,
          agent: false,
          headers: { Host: servername + ":" + port },
          ca: fs.readFileSync(path.join(home, "pki", "root.pem")),
          rejectUnauthorized: true,
          signal: AbortSignal.timeout(5000),
        },
        (response) => {
          response.resume();
          const expected = new URL("https://gate.fleet:" + port + "/__fleet/login?app=" + app);
          if (response.statusCode === 303 && response.headers.location === expected.href) resolve();
          else reject(new Error("Expected a redirect to Fleet Gate."));
        },
      );
      request.once("error", reject);
    });
    return { check: "tls", ok: true, detail: servername };
  } catch (error) {
    return {
      check: "tls",
      ok: false,
      error: error instanceof Error ? error.message : "HTTPS failed.",
    };
  }
}
