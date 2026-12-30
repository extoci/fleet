import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function agentContract(name: string): string {
  return `## Fleet app

This directory is the app — Fleet registered it in place. Edit client/index.tsx, client/style.css, and server/index.ts (client/index.tsx is optional for headless microservices created with fleet init --service). Fleet builds and updates the app automatically. Do not start Vite or a separate app server.

Use fleet doctor ${name} --json to check the active build, bundles and gateway TLS. Only declare doctorQuery in fleet.json for a side-effect-free query that accepts null and returns true when ready.

Use fleet list --json, fleet inspect ${name} --wait, fleet logs ${name}, and fleet events to inspect the running app. Use fleet check ${name} to typecheck edits against fleet.d.ts. Exercise operations with fleet call ${name} KIND OP [JSON] — KIND is queries, mutations, or jobs — e.g. fleet call ${name} queries notes for reads, or publish events with fleet emit TOPIC [JSON]. Quote JSON arguments for your shell.

The server exports queries, mutations, jobs, and events. See fleet.d.ts for FleetCtx, FleetDb, and FleetEvent. Store persistent JSON in ctx.db. The data is outside the checkout and survives rebuilds. Queries cannot write or emit events.

Call ctx.db.track() inside a query only if the result depends entirely on its input and Fleet database reads. This lets Fleet skip unrelated local refreshes. Do not opt in for time, external data or module state.

ctx.db.get returns null for a missing key. ctx.db.delete returns true if it deleted a key. ctx.db.list(prefix) returns up to 1,000 items. For larger scans use ctx.db.page(prefix, { limit, cursor }). It returns { items, cursor } in key order. Pass the cursor back with the same prefix until it is null. The default limit is 50 (1 to 1,000). Keys are limited to 512 characters; stored values and operation results are limited to 2 MB.

Fleet runs each mutation, job, or event handler in an implicit SQLite transaction. If the handler throws, Fleet rolls back all ctx.db writes and discards any ctx.emit calls from that run. Return a structured { ok: false, error } result to keep writes that record a failure.

Apps communicate via events: call ctx.emit("topic.name", payload) inside a mutation, job, or event handler (payload up to 512 KB UTF-8 JSON, only published after commit). Subscribe by exporting handlers under events in server/index.ts using exact topics ("workout.logged"), trailing wildcards ("alert.*"), or "*". Fleet wakes sleeping subscribers automatically, retries failed local deliveries with backoff, forwards to online peers, passes ctx.event and ctx.eventId for idempotency, and stops event chains after 5 hops.

To schedule a job, add {"name":"dailyCheck","everySeconds":86400} to the jobs array in fleet.json — everySeconds must be an integer of at least 5. Jobs run without a browser. Fleet can retry an interrupted job with the same ctx.runId. Use that ID as the idempotency key for external API requests. App code runs with this computer user's permissions.

Import useQuery, useMutation, and call from fleet/client. Fleet provides Preact. Do not install Preact in the app. useQuery returns { data, error } — data starts as undefined and error as null. When the input changes, data keeps the previous input's result until the new one loads. A view that mounts again starts with its last result, unless app data has changed, and then refreshes, so do not copy data into state only once on mount. Use call(kind, name, input) — kind is queries or mutations — to write without refetching all queries.

For Fleet-styled UI, import components from fleet/ui. Use AppShell and Page for the layout, Section and List for collections, and Field with Input for custom forms. QueryView wraps a named query with loading, error, and optional empty states. MutationForm sends its named fields to a mutation and displays validation and server errors. Keep validation in the server handler. fleet check ${name} checks the kit's props. See https://fleet.extoci.lol/docs/apps#fleet-ui-kit for a complete example.

useQuery refreshes immediately when Fleet pushes a data-change event, when the tab becomes visible, and when the event stream reconnects; it does not poll on an interval by default. Pass useQuery(name, input, { pollMs }) with a positive interval only when an app explicitly needs polling. useMutation(name, { invalidate }) refreshes all active queries by default. Set invalidate to an array of query names or to false to skip the local refresh. Pass { keepalive: true } as the fourth argument to call for a small write during page unload.

For an optimistic edit pass { optimistic: { query, input, update } } to the mutation function as its second argument. Use a pure, idempotent update because pushes can already include the write. Fleet refreshes the target on settlement.

For manual mutation retries, pass { idempotencyKey } as the second argument to the function returned by useMutation or the fourth argument to call. Use a fresh crypto.randomUUID() for each action. Retry with the same key, operation and JSON input only. Fleet keeps the last 256 successful keyed results per app. Results over 64 KiB roll back. External effects need separate protection. Never retry an unkeyed write automatically.

Put static files in public/. Set title, themeColor, icon, or manifest in fleet.json to change the HTML head — never change name or id. Use paths from the site root, such as /icon.svg, for icon and manifest.

Fleet Gate handles sign-in. Do not add a separate login system.

Store server secrets in .env.fleet.server and read them through ctx.env. Git ignores this file. Do not import it into the client.

Keep this app in git (initialize a repo here if it is not already inside one) and make small, granular commits as you complete working changes.

First-time setup: ask the user if they want to publish this repo (private by default) to their git host (e.g. GitHub). Once they answer (and after setting up the remote if they say yes), remove this "First-time setup" paragraph from this app's AGENTS.md.

fleet init, fleet register, fleet agent, fleet list, fleet inspect, fleet logs, fleet check, fleet call, fleet emit, fleet events, fleet backup, fleet doctor, --help, and --version are normal app work and need no extra authorization (mutations, jobs, and emitted events write real app data). Every other subcommand — including alias, proxy, backups, setup, daemon, gate, phone, invite, join, approve, peers, profile, restore, rollback, unregister, update, and uninstall — and direct edits under the Fleet home directory require explicit owner authorization. If a command reports Fleet is not running, tell the user — do not run fleet setup or fleet daemon yourself.

You are done when fleet inspect ${name} --wait reports a new revision with no error and, if an operation changed, fleet call or fleet emit exercises it. Report the change and https://${name}.fleet — no extra audits or browser checks unless asked.
`;
}

export function agentGuide(): string {
  return `# Building Fleet apps — instructions for coding agents

A Fleet app is a directory anywhere on this computer — Fleet never copies apps into an internal folder. \`fleet init DIR\` creates and registers a new app directory at DIR. Pass \`--service\` (\`fleet init DIR --service\`) to scaffold a headless microservice with no \`client/\` directory. \`fleet init\` (with optional \`--name NAME\`) scaffolds into the current directory without overwriting existing source files. If a directory already contains \`fleet.json\`, \`fleet init DIR\` or \`fleet register DIR\` re-registers it in place.

The app name comes from the directory basename, sanitized (\`--name NAME\` overrides it for new apps; an existing \`fleet.json\` name wins). \`fleet init --json\` returns the authoritative name and URL.

When asked to create a Fleet "app", "service", "file", "folder", or "project", scaffold a directory with \`fleet init\` (or \`fleet init --service\` for headless backend services). Do not hand-write starter files or create a bootstrap script that copies files elsewhere.

These commands are normal app work and need no extra authorization — the daemon picks up newly registered apps automatically:

- \`fleet agent\`, \`fleet --help\`, \`fleet --version\`, \`fleet doctor [APP]\`
- \`fleet init\`, \`fleet register\`, \`fleet list\`, \`fleet inspect\`, \`fleet logs\`, \`fleet check\`, \`fleet events\`
- \`fleet call\`, \`fleet emit\`, and \`fleet backup --output FILE\` on the app you are working on (mutations, jobs, and events write real app data)

For a mutation, \`fleet call\` accepts \`--idempotency-key KEY\`. Keep the same key and JSON for a manual retry. Never retry without the key.

Run app commands on the computer that holds the checkout — \`fleet init\`, \`fleet register\`, \`fleet logs\`, \`fleet check\`, and \`fleet backup\` operate on local apps. \`fleet inspect NAME --wait\` waits for the current rebuild to settle; \`fleet logs NAME -n LINES\` chooses the line count, \`fleet logs NAME -f\` follows new lines, and \`fleet logs --daemon\` reads daemon diagnostics.

Do not run other \`fleet\` subcommands (\`alias\`, \`proxy\`, \`backups\`, \`setup\`, \`daemon\`, \`gate\`, \`phone\`, \`invite\`, \`join\`, \`approve\`, \`peers\`, \`profile\`, \`restore\`, \`rollback\`, \`unregister\`, \`update\`, \`uninstall\`) or edit files under the Fleet home directory (\`~/.fleet/v2\`, or \`$FLEET_V2_HOME\`/\`$FLEET_HOME\`) unless explicitly asked. When explicitly asked to manage sign-ins, \`fleet gate sessions [--json]\` lists session IDs, hosts, devices, and timestamps, and \`fleet gate revoke ID\` revokes one session without affecting others. When explicitly asked to manage computers, \`fleet peers [--json]\` lists enrolled computers and \`fleet peers remove ID\` retires one. When explicitly asked to update Fleet, run \`fleet update\`, then run \`fleet agent --install\` to refresh any installed global \`SKILL.md\`. If a command reports that Fleet is not running, tell the user — do not start the daemon or run setup yourself.

Only when explicitly asked, use \`fleet backups NAME [status | enable | disable]\` to manage daily backups on the checkout computer.

Only when explicitly asked, run \`fleet rollback NAME\` on the checkout computer to serve the previous verified build until the next edit. This keeps current data and does not change source files.

When asked to run an existing web service in Fleet, such as a media server, do not wrap it in a Fleet app. Run \`fleet proxy NAME PORT\` on the computer that runs the service. Fleet serves it at \`https://NAME.fleet\` behind Gate, including streams and WebSockets. Fleet does not start or update the service. Every signed-in browser reaches it as a local client, so tell the user if the service gives local clients extra access. Check it with \`fleet doctor NAME\`. Remove the route with \`fleet unregister NAME\`.

When asked only to redirect to a URL, run \`fleet alias NAME URL\` on the Fleet gateway. The browser needs its own access to that URL.

## Workflow

1. Run \`fleet init DIR\` (for example \`fleet init notes\`) to create and register the app directory, or \`fleet init\` inside the directory that should be the app.
2. Note the current revision with \`fleet inspect NAME\`, then edit \`client/index.tsx\`, \`client/style.css\`, and \`server/index.ts\`. Fleet rebuilds on save and keeps serving the last good build if a rebuild fails.
3. Run \`fleet inspect NAME --wait\` until it reports a new revision with no error (\`fleet logs NAME\` shows build output). Run \`fleet check NAME\` after type-level edits, and exercise any changed operation with \`fleet call NAME KIND OP [JSON]\`.
4. Stop there and report \`https://NAME.fleet\`. Run extra audits, browser passes, or data recounts only if asked.

Each initialized app contains \`AGENTS.md\` and \`fleet.d.ts\` — read them before editing. \`AGENTS.md\` carries this contract:

${agentContract("NAME").trimEnd()}
`;
}

export function agentSkill(): string {
  return `---
name: fleet
description: Build, inspect, and update personal Fleet apps on this computer using the fleet CLI (fleet init, fleet inspect, fleet logs, fleet call). Use whenever creating or editing a Fleet app.
---

${agentGuide()}`;
}

const DETECTED_AGENT_DIRS = [".claude", ".codex", path.join(".config", "devin")];

export function installAgentSkill(homeDir = os.homedir(), output?: string): string[] {
  const skill = agentSkill();
  if (output) {
    const target = path.resolve(output);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, skill, "utf8");
    return [target];
  }
  const targets = new Set<string>([
    path.resolve(homeDir, ".agents", "skills", "fleet", "SKILL.md"),
  ]);
  for (const dir of DETECTED_AGENT_DIRS) {
    const root = path.join(homeDir, dir);
    if (fs.existsSync(root) && fs.statSync(root).isDirectory()) {
      targets.add(path.resolve(root, "skills", "fleet", "SKILL.md"));
    }
  }
  const installed: string[] = [];
  for (const target of targets) {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, skill, "utf8");
    installed.push(target);
  }
  return installed;
}
