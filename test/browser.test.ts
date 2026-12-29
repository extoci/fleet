import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, test } from "bun:test";
import { type BrowserContext, chromium } from "playwright-core";
import { authority } from "../src/certificates.ts";
import { start } from "../src/server.ts";
import { secret, write } from "../src/state.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

const browserTest =
  process.env.FLEET_BROWSER_EXECUTABLE && process.env.FLEET_CERTUTIL ? test : test.skip;

browserTest(
  "a mobile-size browser signs in, saves data, and receives live edits over trusted HTTPS",
  async () => {
    const browserExecutable = process.env.FLEET_BROWSER_EXECUTABLE!;
    const certutil = process.env.FLEET_CERTUTIL!;
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-browser-"));
    const home = path.join(temporary, "fleet");
    const browserHome = path.join(temporary, "browser-home");
    const project = path.join(temporary, "notes");
    const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
    execFileSync(process.execPath, [cli, "init", project], {
      env: { ...process.env, FLEET_V2_HOME: home },
      stdio: "pipe",
    });
    const client = path.join(project, "client", "index.tsx");
    const localPreact = path.join(project, "node_modules", "preact");
    fs.cpSync(new URL("../node_modules/preact/", import.meta.url), localPreact, {
      recursive: true,
    });
    write(
      client,
      `import { useState as reactUseState } from 'react';
import { useState as preactUseState } from 'preact/hooks';
import { render as reactRender } from 'react-dom';
import { render as compatRender } from 'preact/compat';
if (reactUseState !== preactUseState || reactRender !== compatRender)
  throw new Error('Multiple Preact copies');
${fs.readFileSync(client, "utf8")}`,
    );
    write(path.join(home, "config.json"), {
      version: 2,
      addresses: ["127.0.0.1"],
      adminToken: secret(),
      httpsPort: 0,
      dnsPort: 0,
      adminPort: 0,
    });
    const daemon = await start(home, {
      hosts: ["127.0.0.1"],
      httpsPort: 0,
      adminPort: 0,
      noDns: true,
      pollMs: 150,
    });
    const browserRef: { current?: BrowserContext } = {};
    cleanups.push(async () => {
      await browserRef.current?.close();
      await daemon.close();
      fs.rmSync(temporary, {
        recursive: true,
        force: true,
        maxRetries: 10,
        retryDelay: 100,
      });
    });
    // Import the private root into an isolated Linux NSS database. Do not use
    // ignoreHTTPSErrors, insecure-origin overrides, or a system trust mutation.
    const nss = path.join(browserHome, ".pki", "nssdb");
    fs.mkdirSync(nss, { recursive: true });
    execFileSync(certutil, ["-N", "-d", `sql:${nss}`, "--empty-password"]);
    execFileSync(certutil, [
      "-A",
      "-d",
      `sql:${nss}`,
      "-n",
      "Fleet test root",
      "-t",
      "C,,",
      "-i",
      authority(home).certFile,
    ]);
    const browser = await chromium.launchPersistentContext(path.join(temporary, "profile"), {
      executablePath: browserExecutable,
      headless: true,
      env: { ...process.env, HOME: browserHome },
      viewport: { width: 390, height: 844 },
      isMobile: true,
      args: ["--host-resolver-rules=MAP *.fleet 127.0.0.1", "--no-proxy-server"],
    });
    browserRef.current = browser;
    const page = await browser.newPage();
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(`https://notes.fleet:${daemon.httpsPort}/`);
    await page.getByLabel("Device code").fill(daemon.gate.pair());
    await page.getByRole("button", { name: "Connect device" }).click();
    try {
      await page.getByLabel("New note").waitFor({ timeout: 10000 });
    } catch (error) {
      throw new Error(
        `${error instanceof Error ? error.message : String(error)}\nURL: ${page.url()}\nBrowser errors: ${errors.join("; ")}\nPage: ${await page.locator("body").innerText()}`,
        { cause: error },
      );
    }
    await page.waitForFunction(() => {
      const logo = document.querySelector<HTMLImageElement>('img[alt="Fleet"]');
      const loadedFonts = [...document.fonts]
        .filter((font) => font.status === "loaded")
        .map((font) => font.family.replaceAll('"', ""));
      return (
        logo &&
        logo.naturalWidth > 0 &&
        ["Geist", "Geist Pixel Square"].every((font) => loadedFonts.includes(font))
      );
    });
    // Lose the response after SQLite commits. Only a second click should retry it.
    await page.evaluate(() => {
      const original = window.fetch;
      (window as unknown as { fetch: unknown }).fetch = async (
        ...args: Parameters<typeof fetch>
      ) => {
        if (!String(args[0]).endsWith("/keyed-mutations/addNote")) return original(...args);
        window.fetch = original;
        const response = await original(...args);
        if (!response.ok) return response;
        await response.text();
        throw new Error("Lost response");
      };
    });
    await page.getByLabel("New note").fill("My phone can use this app.");
    await page.getByRole("button", { name: "Save note" }).click();
    await page.getByText("Lost response").waitFor();
    const retry = page.waitForResponse((response) =>
      response.url().endsWith("/keyed-mutations/addNote"),
    );
    await page.getByRole("button", { name: "Save note" }).click();
    const replayed = await retry;
    assert.equal(replayed.status(), 200);
    assert.equal((await replayed.json()).value.text, "My phone can use this app.");
    await page.getByText("My phone can use this app.", { exact: true }).waitFor();
    // Hold the write until the preview is visible, then reject it.
    const deletion = "**/__fleet/api/mutations/deleteNote";
    const held = new Promise<import("playwright-core").Route>((resolve) => {
      void page.route(deletion, (route) => resolve(route));
    });
    const note = page.locator(".notes li");
    await page.locator(".delete").click();
    const route = await held;
    await note.waitFor({ state: "detached" });
    await route.fulfill({ status: 409, json: { error: "Delete refused" } });
    await page.getByText("Delete refused").waitFor();
    await note.waitFor();
    await page.unroute(deletion);
    assert.equal(await page.evaluate(() => window.isSecureContext && Boolean(crypto.subtle)), true);
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      true,
    );
    assert.ok(
      (await browser.cookies()).some(
        (cookie) => cookie.name === "__Host-fleet" && cookie.secure && cookie.httpOnly,
      ),
    );
    write(client, fs.readFileSync(client, "utf8").replace("<h1>Notes</h1>", "<h1>My notes</h1>"));
    await page.getByRole("heading", { name: "My notes" }).waitFor({ timeout: 15000 });
    await page.getByText("My phone can use this app.", { exact: true }).waitFor();
    assert.deepEqual(errors, []);

    await page.goto(`https://gate.fleet:${daemon.httpsPort}/`);
    await page.getByRole("heading", { name: "Welcome back." }).waitFor();
    const gateName = page.locator(".app-name").first();
    await gateName.waitFor();
    assert.equal(await gateName.textContent(), "notes");
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      true,
    );
    assert.equal(
      await page.evaluate(() => document.documentElement.hasAttribute("data-blur-pii")),
      false,
    );
    const toggle = page.locator("[data-blur-toggle]");
    const blurToggle = page.getByRole("button", { name: "Blur app names" });
    await blurToggle.waitFor();
    assert.equal(await toggle.getAttribute("aria-pressed"), "false");
    assert.equal(await gateName.evaluate((el) => getComputedStyle(el).filter), "none");
    await blurToggle.click();
    await page.waitForFunction(() => document.documentElement.dataset.blurPii === "1");
    const showToggle = page.getByRole("button", { name: "Show app names" });
    await showToggle.waitFor();
    assert.equal(await toggle.getAttribute("aria-pressed"), "true");
    await page.waitForFunction(() => {
      const name = document.querySelector(".app-name");
      if (!name) return false;
      const styles = getComputedStyle(name);
      return styles.filter.includes("blur(4px)") && styles.userSelect === "none";
    });
    await page.waitForFunction(() => document.querySelector(".app-name")?.textContent !== "notes");
    const redacted = await gateName.textContent();
    assert.ok(redacted);
    assert.notEqual(redacted, "notes");
    assert.equal(redacted.length, "notes".length);
    await page.reload();
    await page.getByRole("heading", { name: "Welcome back." }).waitFor();
    assert.equal(await page.evaluate(() => document.documentElement.dataset.blurPii), "1");
    const persistedToggle = page.getByRole("button", { name: "Show app names" });
    await persistedToggle.waitFor();
    assert.equal(await toggle.getAttribute("aria-pressed"), "true");
    await page.waitForFunction(() => {
      const name = document.querySelector(".app-name");
      return name !== null && getComputedStyle(name).filter.includes("blur(4px)");
    });
    await page.waitForFunction(
      (expected) => document.querySelector(".app-name")?.textContent === expected,
      redacted,
    );
    assert.equal(await gateName.textContent(), redacted);
    await persistedToggle.click();
    await page.waitForFunction(() => !document.documentElement.dataset.blurPii);
    const restoredToggle = page.getByRole("button", { name: "Blur app names" });
    await restoredToggle.waitFor();
    assert.equal(await toggle.getAttribute("aria-pressed"), "false");
    await page.waitForFunction(() => document.querySelector(".app-name")?.textContent === "notes");
    assert.equal(await gateName.textContent(), "notes");
    await page.evaluate(() => {
      const btn = document.querySelector<HTMLButtonElement>("[data-blur-toggle]");
      btn?.click();
      btn?.click();
    });
    await page.waitForTimeout(250);
    assert.equal(
      await page.evaluate(() => document.documentElement.hasAttribute("data-blur-pii")),
      false,
    );
    assert.equal(await gateName.textContent(), "notes");
    const opening: string[] = [];
    const record = (request: { url: () => string }) =>
      opening.push(new URL(request.url()).pathname);
    page.on("request", record);
    await page.goto(`https://notes.fleet:${daemon.httpsPort}/`);
    await page.getByText("My phone can use this app.", { exact: true }).waitFor();
    page.off("request", record);
    // The first query gets the page's open connection instead of waiting for a new one.
    const firstQuery = opening.indexOf("/__fleet/api/queries/notes");
    const stream = opening.indexOf("/__fleet/events");
    assert.ok(firstQuery >= 0 && (stream === -1 || firstQuery < stream), opening.join(" "));
    assert.deepEqual(errors, []);

    // An app that fails to start still opens the stream, so fixing it reloads the page.
    const working = fs.readFileSync(client, "utf8");
    write(client, 'throw new Error("Broken at startup");');
    await page.waitForFunction(() => document.getElementById("app")?.childElementCount === 0);
    await page.waitForFunction(
      () =>
        (window as unknown as { __fleet: { events?: EventSource } }).__fleet.events?.readyState ===
        1,
    );
    write(client, working);
    await page.getByText("My phone can use this app.", { exact: true }).waitFor();
    assert.ok(errors.every((message: string) => message.includes("Broken at startup")));
    errors.length = 0;

    const reports = ["Browser exception", "Browser rejection"].map((message) =>
      page.waitForResponse(
        (response) =>
          response.url().endsWith("/__fleet/client-error") &&
          Boolean(
            (response.request().postDataJSON() as { message?: string } | null)?.message?.includes(
              message,
            ),
          ),
      ),
    );
    await page.evaluate(() => {
      setTimeout(() => {
        throw new Error("Browser exception");
      }, 0);
      Promise.reject(new Error("Browser rejection"));
    });
    for (const response of await Promise.all(reports)) {
      assert.equal(response.status(), 204);
    }
    const app = daemon.runtime.find("notes");
    assert.ok(app);
    const log = fs.readFileSync(path.join(home, "logs", `${app.id}.log`), "utf8");
    assert.match(log, /Client error: .*Browser exception/);
    assert.match(log, /Client error: Browser rejection/);
    errors.length = 0;

    write(
      client,
      `
      import { render } from "preact";
      import { useState } from "preact/hooks";
      import { AppShell, Button, Field, List, MutationButton, MutationForm, Page, QueryView, Select } from "fleet/ui";
      function App() {
        const [query, setQuery] = useState("notes");
        const [folders, setFolders] = useState([]);
        const [differentTarget, setDifferentTarget] = useState(false);
        return (
          <AppShell title="Notes">
            <Page title="Notes with Fleet UI">
              <MutationForm
                mutation="addNote"
                fields={{ elements: { label: "New note" } }}
                transform={({ elements }) => ({ text: elements })}
                submitLabel="Save note"
              />
              <form>
                <Field label="Folder">
                  <Select required options={["Work", "Home"]} placeholder="Choose a folder" />
                </Field>
                <Field label="Default folder">
                  <Select options={folders} defaultValue="Home" />
                </Field>
                <Button type="reset">Reset folder</Button>
              </form>
              <Button onClick={() => setFolders(["Work", "Home"])}>Load folders</Button>
              <Button onClick={() => setDifferentTarget((previous) => !previous)}>Change target</Button>
              <Button onClick={() => setQuery("unavailableNotes")}>Change query</Button>
              <QueryView query={query} empty="No notes yet.">
                {(notes) => (
                  <List
                    items={notes}
                    title={(note) => note.text}
                    actions={(note) => (
                      <MutationButton
                        mutation="deleteNote"
                        input={{ id: differentTarget ? "different-id" : note.id }}
                        confirm
                      >
                        Delete
                      </MutationButton>
                    )}
                  />
                )}
              </QueryView>
            </Page>
          </AppShell>
        );
      }
      render(<App />, document.getElementById("app"));
      `,
    );
    await page.getByRole("heading", { name: "Notes with Fleet UI" }).waitFor();
    await page.getByText("My phone can use this app.", { exact: true }).waitFor();
    await page.waitForFunction(() =>
      ["Fleet Geist", "Fleet Geist Pixel Square"].every((family) =>
        [...document.fonts].some(
          (font) => font.family.replaceAll('"', "") === family && font.status === "loaded",
        ),
      ),
    );
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      true,
    );

    const save = page.getByRole("button", { name: "Save note" });
    const noteInput = page.getByLabel("New note");
    await noteInput.evaluate((element) => {
      element.addEventListener(
        "focus",
        () => {
          const description = element.getAttribute("aria-describedby");
          (element as HTMLElement).dataset.errorOnFocus = String(
            description && document.getElementById(description)?.textContent === "Required.",
          );
        },
        { once: true },
      );
    });
    await save.click();
    assert.equal(await noteInput.getAttribute("aria-invalid"), "true");
    assert.equal(await noteInput.getAttribute("data-error-on-focus"), "true");
    await noteInput.fill("Saved with Fleet UI");
    const [saved] = await Promise.all([
      page.waitForResponse((response) => response.url().endsWith("/__fleet/api/mutations/addNote")),
      save.click(),
    ]);
    assert.equal(saved.status(), 200);
    assert.equal((await saved.json()).value.text, "Saved with Fleet UI");
    await page.getByText("Saved with Fleet UI", { exact: true }).waitFor();
    const folder = page.getByRole("combobox", { name: "Folder", exact: true });
    assert.equal(await folder.inputValue(), "");
    await folder.selectOption("Work");
    assert.equal(await folder.inputValue(), "Work");
    await page.getByRole("button", { name: "Load folders" }).click();
    const defaultFolder = page.getByRole("combobox", { name: "Default folder" });
    assert.equal(await defaultFolder.inputValue(), "Home");
    await defaultFolder.selectOption("Work");
    await page.getByRole("button", { name: "Reset folder" }).click();
    assert.equal(await folder.inputValue(), "");
    assert.equal(await defaultFolder.inputValue(), "Home");

    const originalNote = page
      .getByRole("listitem")
      .filter({ hasText: "My phone can use this app." });
    await originalNote.getByRole("button", { name: "Delete" }).focus();
    await page.keyboard.down("Enter");
    const confirm = originalNote.getByRole("button", { name: "Confirm?" });
    await confirm.waitFor();
    await page.keyboard.down("Enter");
    await page.keyboard.up("Enter");
    assert.equal(await confirm.isVisible(), true);
    const changeTarget = page.getByRole("button", { name: "Change target" });
    // Simulate a background update without moving focus away from the mutation button.
    await changeTarget.evaluate((button: HTMLButtonElement) => button.click());
    await confirm.waitFor({ state: "hidden" });
    await changeTarget.evaluate((button: HTMLButtonElement) => button.click());
    assert.equal(await confirm.isVisible(), false);
    await page.keyboard.press("Enter");
    await confirm.waitFor();
    const [deleted] = await Promise.all([
      page.waitForResponse((response) =>
        response.url().endsWith("/__fleet/api/mutations/deleteNote"),
      ),
      page.keyboard.press("Enter"),
    ]);
    assert.equal(deleted.status(), 200);
    assert.equal((await deleted.json()).value, null);
    await originalNote.waitFor({ state: "detached" });

    await page.getByRole("button", { name: "Change query" }).click();
    await page.getByRole("alert").getByText("Could not load").waitFor();
    assert.equal(await page.getByText("Saved with Fleet UI", { exact: true }).count(), 0);
    assert.deepEqual(errors, []);

    write(
      client,
      `
      import { render } from "preact";
      import { useState } from "preact/hooks";
      import { useQuery } from "fleet/client";
      const mounted = [];
      const kept = [];
      Object.assign(window, { seen: { mounted, kept } });
      function View({ input, log }) {
        const { data } = useQuery("notes", input);
        const text = data ? String(data.length) : "loading";
        log.push(text);
        return <output>{text}</output>;
      }
      function App() {
        const [input, setInput] = useState(1);
        const go = (next) => () => {
          mounted.length = kept.length = 0;
          setInput(next);
        };
        return <main>
          <View key={input} input={input} log={mounted} />
          <View input={input} log={kept} />
          <button onClick={go(1)}>One</button>
          <button onClick={go(2)}>Two</button>
        </main>;
      }
      render(<App />, document.getElementById("app"));
      `,
    );
    await page.getByRole("button", { name: "Two" }).waitFor();
    const settled = () =>
      page.waitForFunction(() =>
        [...document.querySelectorAll("output")].every((item) => item.textContent === "1"),
      );
    const seen = () =>
      page.evaluate(
        () => (window as unknown as { seen: Record<"mounted" | "kept", string[]> }).seen,
      );
    await settled();
    await page.waitForFunction(
      () =>
        (window as unknown as { __fleet: { events: EventSource } }).__fleet.events.readyState === 1,
    );
    await page.getByRole("button", { name: "Two" }).click();
    await settled();
    const changed = await seen();
    assert.deepEqual(changed.mounted, ["loading", "1"], "a new view starts without a result");
    assert.ok(!changed.kept.includes("loading"), "new input must keep the previous result");
    const revalidated = page.waitForResponse((response) => response.url().endsWith("/notes"));
    await page.getByRole("button", { name: "One" }).click();
    await revalidated;
    const returned = await seen();
    assert.deepEqual(returned.mounted, ["1"], "a view that comes back must not show loading");
    assert.ok(!returned.kept.includes("loading"));

    await page.addInitScript(() => {
      const win = window as unknown as {
        requests: Array<{ route: string; keepalive?: boolean }>;
        delayPoll?: boolean;
        finishPoll?: () => void;
      };
      win.requests = [];
      (window as unknown as { fetch: unknown }).fetch = async (
        route: string | URL | Request,
        options?: RequestInit,
      ) => {
        const url = String(route);
        win.requests.push({ route: url, keepalive: options?.keepalive });
        if (win.delayPoll && url.endsWith("/timedPoll")) {
          win.delayPoll = false;
          return new Promise((resolve) => {
            win.finishPoll = () => resolve(Response.json({ value: "stale" }));
          });
        }
        return Response.json({ value: "ready" });
      };
    });
    await page.clock.install();
    write(
      client,
      `
      import { render } from "preact";
      import { call, useMutation, useQuery } from "fleet/client";
      function App() {
        const { data } = useQuery("timedPoll", null, { pollMs: 10_000 });
        useQuery("defaultPoll");
        useQuery("noPoll", null, { pollMs: false });
        useQuery("zeroPoll", null, { pollMs: 0 });
        const selective = useMutation("selective", { invalidate: ["noPoll"] });
        const quiet = useMutation("quiet", { invalidate: false });
        const all = useMutation("all");
        return <main>
          <output>{data}</output>
          <button onClick={() => selective()}>Selective</button>
          <button onClick={() => quiet()}>Quiet</button>
          <button onClick={() => all()}>All</button>
          <button onClick={() => call("mutations", "leaving", null, { keepalive: true })}>Leaving</button>
        </main>;
      }
      render(<App />, document.getElementById("app"));
    `,
    );
    await page.getByText("ready", { exact: true }).waitFor();
    const requestNames = () =>
      page.evaluate(() =>
        (window as unknown as { requests: Array<{ route: string }> }).requests.map(({ route }) =>
          route.split("/").at(-1),
        ),
      );
    // The stub above behaves like an older gateway without version headers.
    // Wait for its one verification pass before advancing the polling clock.
    const activeQueries = ["timedPoll", "defaultPoll", "noPoll", "zeroPoll"];
    await page.waitForFunction(
      () => (window as unknown as { requests: unknown[] }).requests.length >= 8,
    );
    assert.deepEqual(await requestNames(), [...activeQueries, ...activeQueries]);
    await page.evaluate(() => {
      const win = window as unknown as { requests: unknown[]; delayPoll: boolean };
      win.requests.length = 0;
      win.delayPoll = true;
    });
    await page.clock.fastForward(10_000);
    assert.deepEqual(await requestNames(), ["timedPoll"]);

    // The delayed poll is still running. Once it looks stuck, refreshes stop waiting for it.
    await page.clock.fastForward(6_000);
    await page.getByRole("button", { name: "Selective" }).click();
    await page.getByRole("button", { name: "Quiet" }).click();
    await page.getByRole("button", { name: "All" }).click();
    await page.getByRole("button", { name: "Leaving" }).click();
    assert.deepEqual((await requestNames()).slice(1), [
      "selective",
      "noPoll",
      "quiet",
      "all",
      "timedPoll",
      "defaultPoll",
      "noPoll",
      "zeroPoll",
      "leaving",
    ]);
    assert.deepEqual(
      await page.evaluate(() =>
        (
          window as unknown as { requests: Array<{ route: string; keepalive?: boolean }> }
        ).requests.at(-1),
      ),
      {
        route: "/__fleet/api/mutations/leaving",
        keepalive: true,
      },
    );
    const expectRefresh = async (dispatch: string) => {
      await page.evaluate((source) => {
        const win = window as unknown as {
          requests: Array<{ route: string }>;
          __fleet: { events: EventSource };
        };
        win.requests.length = 0;
        if (source === "data") {
          win.__fleet.events.dispatchEvent(
            new MessageEvent("message", {
              data: JSON.stringify({ type: "data", dataVersion: 1 }),
            }),
          );
        } else if (source === "visibility") {
          document.dispatchEvent(new Event("visibilitychange"));
        } else {
          win.__fleet.events.dispatchEvent(new Event("open"));
        }
      }, dispatch);
      // A reconnect can queue the refresh behind the previous response body.
      await page.waitForFunction(
        () => (window as unknown as { requests: unknown[] }).requests.length >= 4,
        undefined,
        { timeout: 2000 },
      );
      assert.deepEqual(await requestNames(), activeQueries);
    };
    await page.waitForFunction(
      () =>
        (window as unknown as { __fleet: { events?: EventSource } }).__fleet.events?.readyState ===
        1,
    );
    await expectRefresh("data");
    await expectRefresh("visibility");
    await expectRefresh("reconnect");
    await page.evaluate(async () => {
      (window as unknown as { finishPoll?: () => void }).finishPoll?.();
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    });
    assert.equal(await page.locator("output").innerText(), "ready");
    const crashReports = await page.evaluate(() => {
      const win = window as unknown as {
        requests: Array<{ route: string; keepalive?: boolean }>;
      };
      win.requests.length = 0;
      for (let i = 0; i < 7; i++) {
        window.dispatchEvent(new ErrorEvent("error", { message: "Repeated crash" }));
      }
      return win.requests.filter(({ route }) => route === "/__fleet/client-error");
    });
    assert.equal(crashReports.length, 5);
    assert.ok(crashReports.every(({ keepalive }) => keepalive));
    assert.deepEqual(errors, []);
  },
  30_000,
);
