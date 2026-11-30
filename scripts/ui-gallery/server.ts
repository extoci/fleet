import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { fleetClientPlugin } from "../../src/client-plugin.ts";
import { BODY_FONT_ROUTE, FONT_ROUTE } from "../../src/pages.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../..");

interface Task {
  id: string;
  title: string;
  notes: string;
  priority: "low" | "normal" | "high";
  due: string | null;
  done: boolean;
}

let tasks: Task[] = [
  {
    id: "t1",
    title: "Water the plants",
    notes: "Ferns on the balcony need extra.",
    priority: "normal",
    due: null,
    done: false,
  },
  {
    id: "t2",
    title: "Renew passport",
    notes: "",
    priority: "high",
    due: new Date(Date.now() + 86_400_000 * 9).toISOString().slice(0, 10),
    done: false,
  },
  {
    id: "t3",
    title: "Back up photo library",
    notes: "Use fleet backup for the photos app too.",
    priority: "low",
    due: null,
    done: true,
  },
];
let latency = 450;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type Operation = (input: Record<string, unknown>) => unknown;

const queries: Record<string, Operation> = {
  tasks: ({ done }) => tasks.filter((task) => done === undefined || task.done === done),
  stats: () => ({
    open: tasks.filter((task) => !task.done).length,
    done: tasks.filter((task) => task.done).length,
    high: tasks.filter((task) => !task.done && task.priority === "high").length,
  }),
  empty: () => [],
  broken: () => {
    throw new Error("The preview server rejected this query.");
  },
  settings: () => ({ latency }),
};

const mutations: Record<string, Operation> = {
  addTask: (input) => {
    const title = typeof input.title === "string" ? input.title.trim() : "";
    if (!title) throw new Error("A task needs a title.");
    if (title.length > 120) throw new Error("Use 120 characters or fewer.");
    const task: Task = {
      id: crypto.randomUUID(),
      title,
      notes: String(input.notes ?? ""),
      priority: input.priority === "low" || input.priority === "high" ? input.priority : "normal",
      due: typeof input.due === "string" && input.due ? input.due : null,
      done: false,
    };
    tasks = [task, ...tasks];
    return task;
  },
  toggleTask: ({ id }) => {
    tasks = tasks.map((task) => (task.id === id ? { ...task, done: !task.done } : task));
    return null;
  },
  deleteTask: ({ id }) => {
    const before = tasks.length;
    tasks = tasks.filter((task) => task.id !== id);
    return before !== tasks.length;
  },
  clearDone: () => {
    tasks = tasks.filter((task) => !task.done);
    return null;
  },
  explode: () => {
    throw new Error("The preview server rejected this change.");
  },
  setLatency: ({ ms }) => {
    latency = Math.max(0, Math.min(3000, Number(ms) || 0));
    return latency;
  },
};

let revision = "";
let assets: { js: string; css: string } = { js: "", css: "" };
let lastError = "";
const streams = new Set<ReadableStreamDefaultController<string>>();

function broadcast(data: object) {
  for (const stream of streams) {
    try {
      stream.enqueue(`data: ${JSON.stringify(data)}\n\n`);
    } catch {
      streams.delete(stream);
    }
  }
}

async function build() {
  const result = await Bun.build({
    throw: false,
    entrypoints: [path.join(here, "index.tsx")],
    target: "browser",
    format: "esm",
    naming: "app.[ext]",
    plugins: [fleetClientPlugin],
    jsx: { runtime: "automatic", importSource: "preact" },
  });
  if (!result.success) {
    lastError = result.logs.map((log) => String(log)).join("\n");
    console.error(`\nBuild failed:\n${lastError}`);
    return;
  }
  const next = { js: "", css: "" };
  for (const output of result.outputs) {
    if (output.path.endsWith(".js")) next.js = await output.text();
    if (output.path.endsWith(".css")) next.css = await output.text();
  }
  lastError = "";
  assets = next;
  revision = Bun.hash(next.js + next.css).toString(36);
  broadcast({ revision });
}

await build();
if (!revision) process.exit(1);

let pending: ReturnType<typeof setTimeout> | undefined;
let buildQueue = Promise.resolve();
for (const dir of [path.join(root, "src/ui"), here]) {
  fs.watch(dir, { recursive: true }, () => {
    clearTimeout(pending);
    pending = setTimeout(() => {
      buildQueue = buildQueue.then(build).catch((error) => console.error(error));
    }, 80);
  });
}

const fonts: Record<string, string> = {
  [FONT_ROUTE]: path.join(root, "src/assets/GeistPixel-Square.woff2"),
  [BODY_FONT_ROUTE]: path.join(root, "src/assets/Geist-Variable.woff2"),
};

const page = () =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>fleet/ui gallery</title><link rel="stylesheet" href="/app.css?v=${revision}"></head><body><div id="app"></div><script type="module" src="/app.js?v=${revision}"></script><script>const revision=${JSON.stringify(revision)};const events=new EventSource('/__fleet/events');window.__fleet={revision,events};events.onmessage=e=>{const s=JSON.parse(e.data);if(s.revision&&s.revision!==revision)location.reload()};</script></body></html>`;

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: Number(process.env.PORT ?? 0),
  idleTimeout: 0,
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/") {
      if (lastError) {
        return new Response(`Build failed:\n\n${lastError}`, { status: 500 });
      }
      return new Response(page(), { headers: { "Content-Type": "text/html; charset=utf-8" } });
    }
    if (url.pathname === "/favicon.ico") {
      return new Response(null, { status: 204 });
    }
    if (url.pathname === "/app.js") {
      return new Response(assets.js, { headers: { "Content-Type": "text/javascript" } });
    }
    if (url.pathname === "/app.css") {
      return new Response(assets.css, { headers: { "Content-Type": "text/css" } });
    }
    if (Object.hasOwn(fonts, url.pathname)) {
      return new Response(Bun.file(fonts[url.pathname]), {
        headers: { "Content-Type": "font/woff2" },
      });
    }
    if (url.pathname === "/__fleet/events") {
      let controller: ReadableStreamDefaultController<string>;
      const stream = new ReadableStream<string>({
        start(c) {
          controller = c;
          streams.add(c);
          c.enqueue(`data: ${JSON.stringify({ revision })}\n\n`);
        },
        cancel() {
          streams.delete(controller);
        },
      });
      return new Response(stream, {
        headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-store" },
      });
    }
    const api = /^\/__fleet\/api\/(queries|mutations)\/([^/]+)$/.exec(url.pathname);
    if (api && request.method === "POST") {
      const [, kind, name] = api;
      const table = kind === "queries" ? queries : mutations;
      await sleep(latency);
      try {
        const operation = decodeURIComponent(name);
        if (!Object.hasOwn(table, operation)) {
          return Response.json({ error: `Unknown ${kind} operation.` }, { status: 404 });
        }
        const input: unknown = await request.json();
        const value = table[operation](
          input && typeof input === "object" ? (input as Record<string, unknown>) : {},
        );
        if (kind === "mutations") broadcast({ type: "data" });
        return Response.json({ value: value ?? null });
      } catch (error) {
        return Response.json(
          { error: error instanceof Error ? error.message : String(error) },
          { status: 400 },
        );
      }
    }
    return new Response("Not found", { status: 404 });
  },
});

console.log(`Fleet UI gallery at http://127.0.0.1:${server.port}/`);
