import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Worker, workerData, parentPort } from "node:worker_threads";
import { exportData, restoreData } from "./data.ts";
import { read, readShared, write, withStateLock, type RegisteredApp } from "./state.ts";

const day = 86_400_000;
const retry = 3_600_000;
interface Plan {
  keep: number;
  copyTo?: string;
}
interface Snapshot {
  name: string;
  at: number;
}
interface History {
  files: Snapshot[];
  error?: string;
  retryAt?: number;
}
const schedules = (home: string) => path.join(home, "backups.json");
const folder = (home: string, id: string) => path.join(home, "backups", id);
const historyFile = (home: string, id: string, secondary: boolean) =>
  path.join(folder(home, id), secondary ? "copies.json" : "local.json");

function history(home: string, id: string, secondary: boolean): History & { destination?: string } {
  return readShared(historyFile(home, id, secondary), { files: [] });
}

function destination(home: string, directory: string) {
  if (!directory) throw new Error("Choose an existing backup directory.");
  const resolved = fs.realpathSync(directory);
  if (!fs.statSync(resolved).isDirectory()) throw new Error("Choose an existing backup directory.");
  for (const app of read<RegisteredApp[]>(path.join(home, "apps.json"), [])) {
    const relative = path.relative(app.directory, resolved);
    if (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".." + path.sep)) {
      throw new Error("Keep backups outside app checkouts.");
    }
  }
  return resolved;
}

export function backups(
  home: string,
  name: string,
  action: string,
  keep?: string,
  copyTo?: string,
) {
  if (
    !["enable", "disable", "status"].includes(action) ||
    (action !== "enable" && (keep !== undefined || copyTo !== undefined))
  ) {
    throw new Error(
      "Use fleet backups APP [enable [--keep COUNT] [--copy-to DIR] | disable | status].",
    );
  }
  const app = read<RegisteredApp[]>(path.join(home, "apps.json"), []).find((a) => a.name === name);
  if (!app) throw new Error("Unknown local app. Run this command on the checkout computer.");
  const { id } = app;
  if (action !== "status") {
    const count = Number(keep ?? 7);
    if (!Number.isInteger(count) || count < 1 || count > 365)
      throw new Error("Keep 1 to 365 backups.");
    const directory = copyTo === undefined ? undefined : destination(home, copyTo);
    withStateLock(home, () => {
      const plans = read<Record<string, Plan>>(schedules(home), {});
      if (action === "disable") delete plans[id];
      else plans[id] = { keep: count, copyTo: directory };
      write(schedules(home), plans);
    });
  }
  const plan = read<Record<string, Plan>>(schedules(home), {})[id];
  const status = (secondary: boolean) => {
    const state = history(home, id, secondary);
    const current = !secondary || state.destination === plan?.copyTo;
    const latest = current ? state.files[0] : undefined;
    const directory = secondary ? path.join(plan!.copyTo!, "fleet-" + id) : folder(home, id);
    const file = latest && path.join(directory, latest.name);
    const ageSeconds = latest ? Math.max(0, Math.floor((Date.now() - latest.at) / 1000)) : null;
    const error =
      file && !fs.existsSync(file) ? "Snapshot unavailable." : current ? state.error : undefined;
    return {
      file,
      ageSeconds,
      error,
      overdue: !!plan && ageSeconds !== null && ageSeconds >= day / 1000,
    };
  };
  return {
    enabled: !!plan,
    ...plan,
    local: status(false),
    copy: plan?.copyTo ? status(true) : undefined,
  };
}

// Exercise the normal restore path in a private, disposable Fleet home.
async function verify(home: string, app: RegisteredApp, file: string) {
  const isolated = fs.mkdtempSync(path.join(folder(home, app.id), ".verify-"));
  try {
    write(path.join(isolated, "apps.json"), [app]);
    const db = path.join(isolated, "data", app.id, "app.sqlite");
    fs.mkdirSync(path.dirname(db), { recursive: true, mode: 0o700 });
    new DatabaseSync(db).close();
    await restoreData(isolated, app.name, file);
    const restored = new DatabaseSync(db, { readOnly: true });
    try {
      restored.prepare("SELECT key,value FROM kv LIMIT 1").get();
    } finally {
      restored.close();
    }
  } finally {
    fs.rmSync(isolated, { recursive: true, force: true });
  }
}

interface Run {
  home: string;
  id: string;
  now: number;
}
export async function runScheduled({ home, id, now }: Run) {
  const plan = read<Record<string, Plan>>(schedules(home), {})[id];
  const app = read<RegisteredApp[]>(path.join(home, "apps.json"), []).find((a) => a.id === id);
  if (!app || !plan) return;
  if (!Number.isInteger(plan.keep) || plan.keep < 1 || plan.keep > 365)
    throw new Error("Invalid backup retention count.");
  const local = folder(home, id);
  fs.mkdirSync(local, { recursive: true, mode: 0o700 });
  for (const secondary of plan.copyTo ? [false, true] : [false]) {
    const dest = secondary ? plan.copyTo : undefined;
    const stateFile = historyFile(home, id, secondary);
    const old = history(home, id, secondary);
    let files = old.destination === dest ? old.files : [];
    const latest = history(home, id, false).files[0];
    const at = secondary ? latest?.at : now;
    if (
      at === undefined ||
      (files.length && (secondary ? files[0].at === at : files[0].at + day > now))
    )
      continue;
    const name = randomUUID() + ".sqlite";
    const dir = dest ? path.join(dest, "fleet-" + id) : local;
    const output = path.join(dir, name);
    const temp = output + ".part";
    let staged = false;
    try {
      if (dest) {
        if (destination(home, dest) !== dest) throw new Error("Backup destination changed.");
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { mode: 0o700 });
        if (fs.realpathSync(dir) !== dir) throw new Error("Backup directory must not be a link.");
        fs.copyFileSync(path.join(local, latest.name), temp, fs.constants.COPYFILE_EXCL);
      } else {
        await exportData(home, app.name, temp, id);
      }
      staged = true;
      if (dest) fs.chmodSync(temp, 0o600);
      await verify(home, app, temp);
      const current = read<Record<string, Plan>>(schedules(home), {})[id];
      if (current?.keep !== plan.keep || current.copyTo !== plan.copyTo) return;
      fs.renameSync(temp, output);
      staged = false;
      files = [{ name, at }, ...files];
      write(stateFile, { destination: dest, files });
      // Never glob the directory. Only rotate files published by this schedule.
      for (const entry of files.slice(plan.keep)) {
        if (/^[a-f0-9-]{36}\.sqlite$/.test(entry.name))
          fs.rmSync(path.join(dir, entry.name), { force: true });
      }
      write(stateFile, { destination: dest, files: files.slice(0, plan.keep) });
    } catch (error) {
      write(stateFile, {
        files,
        destination: dest,
        error: String(error),
        retryAt: now + retry,
      });
      throw error;
    } finally {
      if (staged) fs.rmSync(temp, { force: true });
    }
  }
}

if (parentPort && workerData?.scheduledBackup) {
  await runScheduled(workerData.scheduledBackup);
  parentPort.postMessage(true);
}

// Serialize restore drills outside the daemon's event loop.
export class BackupScheduler {
  running?: Promise<void>;
  private nextCheck = 0;
  private failures = new Map<string, number>();
  tick(home: string, apps: Map<string, unknown>, log: (id: string, error: string) => void) {
    const now = Date.now();
    if (this.running || now < this.nextCheck) return;
    this.nextCheck = now + 60_000;
    const plans = readShared<Record<string, Plan>>(schedules(home), {});
    for (const [id, plan] of Object.entries(plans)) {
      if (!apps.has(id) || (this.failures.get(id) ?? 0) > now) continue;
      this.failures.delete(id);
      const local = history(home, id, false);
      const copy = history(home, id, true);
      const latest = local.files[0];
      if ((local.retryAt ?? 0) > now) continue;
      if (
        latest &&
        latest.at + day > now &&
        (!plan.copyTo ||
          (copy.destination === plan.copyTo && (copy.retryAt ?? 0) > now) ||
          (copy.destination === plan.copyTo && copy.files[0]?.at === latest.at))
      )
        continue;
      const worker = new Worker(new URL("./backups.ts", import.meta.url), {
        workerData: { scheduledBackup: { home, id, now } },
      });
      this.running = new Promise<void>((resolve) => {
        let failure = "Backup worker stopped.";
        const timer = setTimeout(() => {
          failure = "Backup timed out.";
          void worker.terminate();
        }, 300_000);
        worker.once("message", () => {
          failure = "";
        });
        worker.once("error", (error) => {
          failure = String(error);
        });
        worker.once("exit", () => {
          clearTimeout(timer);
          if (failure) {
            this.failures.set(id, Date.now() + 60_000);
            log(id, failure);
          }
          this.running = undefined;
          this.nextCheck = 0;
          resolve();
        });
      });
      break;
    }
  }
}
