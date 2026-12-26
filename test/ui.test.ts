import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "bun:test";
import { chromium } from "playwright-core";
import { fleetClientPlugin } from "../src/client-plugin.ts";
import { BODY_FONT_ROUTE, FONT_ROUTE } from "../src/pages.ts";
import { cx, errorMessage, gapStyle, humanize } from "../src/ui/shared.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

function findBrowser(): string | null {
  const candidates = [
    process.env.FLEET_BROWSER_EXECUTABLE,
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/google-chrome",
  ];
  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) return candidate;
  }
  return null;
}

test("ui shared helpers format classes, gaps, errors, and labels", () => {
  assert.equal(cx("a", false, null, undefined, "b"), "a b");
  assert.equal(gapStyle(undefined), undefined);
  assert.deepEqual(gapStyle("none"), { "--fl-gap": "0px" });
  assert.deepEqual(gapStyle("sm"), { "--fl-gap": "var(--fl-space-sm)" });
  assert.equal(errorMessage(new Error("Boom")), "Boom");
  assert.equal(errorMessage("Nope"), "Nope");
  assert.equal(errorMessage(null, "Fallback"), "Fallback");
  assert.equal(humanize("dueDate"), "Due date");
  assert.equal(humanize("created_at"), "Created at");
  assert.equal(humanize("api-key"), "Api key");
});

test("fleet/ui bundles cleanly with externalized Geist fonts and retained CSS layers", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-ui-build-"));
  cleanups.push(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const entry = path.join(tmp, "entry.tsx");
  fs.writeFileSync(
    entry,
    `
    import { render } from "preact";
    import { AppShell, Button, Page } from "fleet/ui";
    render(<AppShell title="Test"><Page title="Hi"><Button>Go</Button></Page></AppShell>, document.body);
    `,
  );
  const result = await Bun.build({
    entrypoints: [entry],
    target: "browser",
    format: "esm",
    naming: "app.[ext]",
    plugins: [fleetClientPlugin],
    jsx: { runtime: "automatic", importSource: "preact" },
  });
  assert.equal(result.success, true);
  const css = await result.outputs.find((o) => o.path.endsWith(".css"))?.text();
  assert.ok(css, "expected bundled CSS output");
  assert.match(css, /@layer fleet/);
  assert.match(css, new RegExp(FONT_ROUTE.replaceAll("/", "\\/")));
  assert.match(css, new RegExp(BODY_FONT_ROUTE.replaceAll("/", "\\/")));
  assert.match(css, /--fl-content-muted/);
  assert.match(css, /\.fl-btn\.fl-btn--confirm/);
});

const browserExecutable = findBrowser();
const browserTest = browserExecutable ? test : test.skip;

browserTest(
  "fleet/ui components handle theming, forms, confirmation, retry, dialogs, tabs, lists, tables, and toasts",
  async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-ui-e2e-"));
    cleanups.push(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const entry = path.join(tmp, "index.tsx");
    fs.writeFileSync(
      entry,
      `
      import { render } from "preact";
      import { useState } from "preact/hooks";
      import {
        AppShell,
        Button,
        Combobox,
        DataTable,
        Dialog,
        Field,
        List,
        Menu,
        MutationButton,
        MutationForm,
        Page,
        QueryView,
        Section,
        Select,
        Sheet,
        Stat,
        Tabs,
        Tooltip,
        toast,
      } from "fleet/ui";

      function App() {
        const [dialogOpen, setDialogOpen] = useState(false);
        const [sheetOpen, setSheetOpen] = useState(false);
        const [mountDialog, setMountDialog] = useState(true);
        const [selected, setSelected] = useState("");
        const [menuPicked, setMenuPicked] = useState("");
        const [comboValue, setComboValue] = useState("");
        const [savedPayloads, setSavedPayloads] = useState<unknown[]>([]);
        const [targetId, setTargetId] = useState("a");
        return (
          <AppShell title="Suite" gate={false}>
            <Page title="UI Test">
              <Section title="Overview">
                <Stat label="Items" value={3} />
              </Section>
              <div id="selected">{selected}</div>
              <div id="menu-picked">{menuPicked}</div>
              <div id="combo-value">{comboValue}</div>
              <pre id="payloads">{JSON.stringify(savedPayloads)}</pre>

              <MutationForm
                mutation="quickAdd"
                inline
                submitLabel="Quick add"
                fields={{
                  title: { label: "Quick task", placeholder: "Quick task", hideLabel: true },
                }}
              />

              <MutationForm
                mutation="saveRecord"
                submitLabel="Submit record"
                reset={false}
                onSuccess={(_res, values) => setSavedPayloads((prev) => [...prev, values])}
                fields={{
                  name: { label: "Name", defaultValue: "Ada" },
                  count: { type: "number", label: "Count", required: false },
                  category: {
                    type: "select",
                    label: "Category",
                    required: false,
                    placeholder: "None",
                    options: ["Work", "Home"],
                  },
                  active: { type: "switch", label: "Active", defaultValue: true },
                  notes: { type: "textarea", label: "Notes", required: false },
                }}
              />

              <MutationForm
                mutation="saveRecord"
                submitLabel="Transform fail"
                transform={() => {
                  throw new Error("Transform rejected.");
                }}
                fields={{ item: { label: "Item", defaultValue: "x" } }}
              />

              <Field label="Standalone optional">
                <Select placeholder="Any" options={["Alpha", "Beta"]} />
              </Field>

              <MutationButton
                mutation="removeItem"
                input={{ id: targetId }}
                variant="ghost"
                size="sm"
                confirm="Delete?"
                successMessage="Removed."
              >
                Delete
              </MutationButton>
              <Button onClick={() => setTargetId("b")}>Switch target</Button>

              <QueryView<string[]> query="flaky" empty="Nothing here.">
                {(items) => (
                  <List
                    items={items.map((text, i) => ({ id: String(i), text }))}
                    title={(item) => item.text}
                    onSelect={(item) => setSelected(item.text)}
                  />
                )}
              </QueryView>

              <DataTable
                caption="Metrics"
                rows={[{ itemName: "Alpha", totalCount: 42, extra: null }]}
                columns={[
                  { key: "itemName" },
                  { key: "totalCount", align: "end" },
                  { key: "extra" },
                ]}
              />

              <Tabs
                label="Demo tabs"
                tabs={[
                  { id: "first", label: "First", content: <p>First panel</p> },
                  { id: "second", label: "Second", content: <p>Second panel</p> },
                  { id: "third", label: "Third", content: <p>Third panel</p> },
                ]}
              />

              <Button onClick={() => setDialogOpen(true)}>Open modal</Button>
              <Button onClick={() => setMountDialog(false)}>Unmount modal</Button>
              {mountDialog && (
                <Dialog
                  open={dialogOpen}
                  onClose={() => setDialogOpen(false)}
                  title="Confirm action"
                  actions={<Button onClick={() => setDialogOpen(false)}>Close modal</Button>}
                >
                  <p>Modal body text</p>
                </Dialog>
              )}

              <Button onClick={() => setSheetOpen(true)}>Open sheet</Button>
              <Sheet
                open={sheetOpen}
                onClose={() => setSheetOpen(false)}
                title="Sheet title"
                description="Sheet description"
                actions={<Button onClick={() => setSheetOpen(false)}>Done</Button>}
              >
                <p>Sheet body text</p>
              </Sheet>

              <Menu
                label="Row actions"
                items={[
                  { label: "Rename", onSelect: () => setMenuPicked("rename") },
                  { label: "Disabled item", disabled: true, onSelect: () => setMenuPicked("disabled") },
                  { type: "separator" },
                  { label: "Archive", onSelect: () => setMenuPicked("archive") },
                  { label: "Delete", tone: "danger", onSelect: () => setMenuPicked("delete") },
                ]}
              />

              <Field label="Fruit">
                <Combobox
                  value={comboValue}
                  onValue={setComboValue}
                  clearable
                  placeholder="Search fruit…"
                  options={[
                    { value: "apple", label: "Apple", description: "Crisp" },
                    { value: "apricot", label: "Apricot", disabled: true },
                    { value: "banana", label: "Banana", description: "Yellow" },
                    { value: "cherry", label: "Cherry", description: "Tart" },
                  ]}
                />
              </Field>

              <Tooltip content="Syncs across your tailnet" delay={0}>
                <Button>Sync info</Button>
              </Tooltip>

              <Button
                onClick={() => {
                  for (let i = 1; i <= 5; i++) {
                    toast("Toast " + i, {
                      tone: i === 5 ? "danger" : "neutral",
                      duration: 0,
                    });
                  }
                }}
              >
                Fire 5 toasts
              </Button>
            </Page>
          </AppShell>
        );
      }

      render(<App />, document.getElementById("app")!);
      `,
    );

    const built = await Bun.build({
      entrypoints: [entry],
      target: "browser",
      format: "esm",
      naming: "app.[ext]",
      plugins: [fleetClientPlugin],
      jsx: { runtime: "automatic", importSource: "preact" },
    });
    assert.equal(built.success, true);
    const js = await built.outputs.find((o) => o.path.endsWith(".js"))!.text();
    const css = await built.outputs.find((o) => o.path.endsWith(".css"))!.text();

    let flakyAttempts = 0;
    let lastMutation: { name: string; input: unknown } | null = null;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const url = new URL(request.url);
        if (url.pathname === "/") {
          return new Response(
            `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/app.css"></head><body><div id="app"></div><script type="module" src="/app.js"></script></body></html>`,
            { headers: { "Content-Type": "text/html; charset=utf-8" } },
          );
        }
        if (url.pathname === "/app.js") {
          return new Response(js, { headers: { "Content-Type": "text/javascript" } });
        }
        if (url.pathname === "/app.css") {
          return new Response(css, { headers: { "Content-Type": "text/css" } });
        }
        if (url.pathname === "/__fleet/events") {
          const stream = new ReadableStream<string>({
            start(c) {
              c.enqueue(": ok\n\n");
            },
          });
          return new Response(stream, {
            headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-store" },
          });
        }
        const api = /^\/__fleet\/api\/(queries|mutations)\/([^/]+)$/.exec(url.pathname);
        if (api && request.method === "POST") {
          const [, kind, name] = api;
          const input: unknown = await request.json();
          if (kind === "queries" && name === "flaky") {
            flakyAttempts++;
            if (flakyAttempts === 1) {
              return Response.json({ error: "Temporary outage." }, { status: 500 });
            }
            return Response.json({ value: ["Recovered item"] });
          }
          if (kind === "mutations") {
            lastMutation = { name, input };
            return Response.json({ value: { ok: true } });
          }
        }
        return new Response(null, { status: 204 });
      },
    });
    cleanups.push(() => server.stop(true));

    const browser = await chromium.launch({
      executablePath: browserExecutable!,
      headless: true,
    });
    cleanups.push(() => browser.close());

    const context = await browser.newContext({
      colorScheme: "dark",
      viewport: { width: 1280, height: 900 },
    });
    const page = await context.newPage();
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(String(error)));

    await page.goto(`http://127.0.0.1:${server.port}/`, { waitUntil: "domcontentloaded" });
    await page.getByRole("heading", { name: "UI Test" }).waitFor();

    // 1. QueryView Retry recovers from initial error + List onSelect works
    await page.getByText("Temporary outage.").waitFor();
    await page.getByRole("button", { name: "Retry" }).click();
    const listItemBtn = page.getByRole("button", { name: "Recovered item" });
    await listItemBtn.waitFor();
    await listItemBtn.click();
    assert.equal(await page.locator("#selected").textContent(), "Recovered item");

    // 2. Wordmark inherits currentColor in dark mode AND when data-theme="light" overrides dark OS
    const darkWordmark = await page.evaluate(() => {
      const pathEl = document.querySelector(".fl-shell__mark svg path[fill='currentColor']");
      const shell = document.querySelector(".fl-shell")!;
      return {
        pathColor: pathEl ? getComputedStyle(pathEl).color : null,
        shellFg: getComputedStyle(shell).color,
        htmlBg: getComputedStyle(document.documentElement).backgroundColor,
        shellBg: getComputedStyle(shell).backgroundColor,
      };
    });
    assert.equal(darkWordmark.pathColor, darkWordmark.shellFg);
    assert.equal(darkWordmark.htmlBg, darkWordmark.shellBg);

    await page.evaluate(() => {
      document.documentElement.dataset.theme = "light";
    });
    const lightWordmark = await page.evaluate(() => {
      const pathEl = document.querySelector(".fl-shell__mark svg path[fill='currentColor']");
      const shell = document.querySelector(".fl-shell")!;
      return {
        pathColor: pathEl ? getComputedStyle(pathEl).color : null,
        shellFg: getComputedStyle(shell).color,
      };
    });
    assert.equal(lightWordmark.pathColor, lightWordmark.shellFg);
    assert.notEqual(lightWordmark.pathColor, darkWordmark.pathColor);
    await page.evaluate(() => {
      delete document.documentElement.dataset.theme;
    });

    // 2. Inline MutationForm stays aligned on validation error
    const quickInput = page.getByPlaceholder("Quick task");
    const quickBtn = page.getByRole("button", { name: "Quick add" });
    const beforeIn = (await quickInput.boundingBox())!;
    const beforeBtn = (await quickBtn.boundingBox())!;
    await quickBtn.click();
    await page.getByText("Required.").waitFor();
    const afterIn = (await quickInput.boundingBox())!;
    const afterBtn = (await quickBtn.boundingBox())!;
    assert.equal(Math.round(beforeBtn.y - beforeIn.y), 0);
    assert.equal(Math.round(afterBtn.y - afterIn.y), 0);

    // 3. MutationForm optional Select can be cleared, number -> null, switch -> boolean, Cmd+Enter works
    const category = page.getByLabel("Category");
    await category.selectOption("Work");
    assert.equal(await category.inputValue(), "Work");
    await category.selectOption("");
    assert.equal(await category.inputValue(), "");
    const notes = page.getByLabel("Notes");
    await notes.fill("Hello");
    await notes.press(process.platform === "darwin" ? "Meta+Enter" : "Control+Enter");
    await page.waitForFunction(
      () => JSON.parse(document.getElementById("payloads")!.textContent || "[]").length === 1,
    );
    const [payload] = JSON.parse((await page.locator("#payloads").textContent())!) as [
      Record<string, unknown>,
    ];
    assert.deepEqual(payload, {
      name: "Ada",
      count: null,
      category: "",
      active: true,
      notes: "Hello",
    });
    // reset={false} keeps the entered value
    assert.equal(await notes.inputValue(), "Hello");

    // Transform error surfaces in an alert Notice
    await page.getByRole("button", { name: "Transform fail" }).click();
    await page.getByRole("alert").getByText("Transform rejected.").waitFor();

    // 4. MutationButton confirm stays danger red while hovered and disarms on Escape
    const delBtn = page.getByRole("button", { name: "Delete" });
    await delBtn.hover();
    await delBtn.click();
    const confirmBtn = page.getByRole("button", { name: "Delete?" });
    await confirmBtn.waitFor();
    await page.waitForFunction(() => {
      const el = document.querySelector(".fl-btn--confirm");
      if (!el) return false;
      const style = getComputedStyle(el);
      return style.color === "rgb(9, 9, 9)" && style.backgroundColor !== "rgb(22, 22, 22)";
    });
    await confirmBtn.press("Escape");
    await delBtn.waitFor();
    await delBtn.click();
    await confirmBtn.waitFor();
    await confirmBtn.click();
    await page.getByText("Removed.").waitFor();
    assert.deepEqual(lastMutation, { name: "removeItem", input: { id: "a" } });

    // 6. DataTable humanized headers and alignment
    assert.equal(await page.getByRole("columnheader", { name: "Item name" }).isVisible(), true);
    assert.equal(await page.getByRole("columnheader", { name: "Total count" }).isVisible(), true);

    // 7. Tabs keyboard navigation
    const firstTab = page.getByRole("tab", { name: "First" });
    await firstTab.focus();
    await page.keyboard.press("ArrowRight");
    assert.equal(
      await page.getByRole("tab", { name: "Second" }).getAttribute("aria-selected"),
      "true",
    );
    await page.keyboard.press("End");
    assert.equal(
      await page.getByRole("tab", { name: "Third" }).getAttribute("aria-selected"),
      "true",
    );
    await page.keyboard.press("Home");
    assert.equal(await firstTab.getAttribute("aria-selected"), "true");

    // 8. Dialog: drag from inside to backdrop does NOT close; Escape closes & returns focus
    const openModalBtn = page.getByRole("button", { name: "Open modal" });
    await openModalBtn.focus();
    await openModalBtn.click();
    const dialog = page.locator("dialog.fl-dialog");
    await page.getByText("Modal body text").waitFor();
    const bodyBox = (await page.locator(".fl-dialog__body").boundingBox())!;
    await page.mouse.move(bodyBox.x + 20, bodyBox.y + 20);
    await page.mouse.down();
    await page.mouse.move(5, 5);
    await page.mouse.up();
    assert.equal(await dialog.evaluate((el: HTMLDialogElement) => el.open), true);
    await page.keyboard.press("Escape");
    assert.equal(await dialog.evaluate((el: HTMLDialogElement) => el.open), false);
    assert.equal(await page.evaluate(() => document.activeElement?.textContent), "Open modal");

    // 9. Toasts cap at 4, render danger as role="alert", and dismiss cleanly
    await page.getByRole("button", { name: "Fire 5 toasts" }).click();
    assert.equal(await page.locator(".fl-toast").count(), 4);
    assert.equal(await page.locator(".fl-toast", { hasText: "Toast 1" }).count(), 0);
    assert.equal(
      await page.locator(".fl-toast", { hasText: "Toast 5" }).getAttribute("role"),
      "alert",
    );
    await page
      .locator(".fl-toast", { hasText: "Toast 5" })
      .getByRole("button", { name: "Dismiss" })
      .click();
    assert.equal(await page.locator(".fl-toast").count(), 3);

    // 10. Sheet: drag from inside does NOT close; close button & Escape close and return focus
    const openSheetBtn = page.getByRole("button", { name: "Open sheet" });
    await openSheetBtn.focus();
    await openSheetBtn.click();
    const sheet = page.locator("dialog.fl-sheet");
    await page.getByText("Sheet body text").waitFor();
    const sheetBox = (await page.locator(".fl-sheet__panel").boundingBox())!;
    await page.mouse.move(sheetBox.x + 20, sheetBox.y + 20);
    await page.mouse.down();
    await page.mouse.move(5, 5);
    await page.mouse.up();
    assert.equal(await sheet.evaluate((el: HTMLDialogElement) => el.open), true);
    await page.keyboard.press("Escape");
    assert.equal(await sheet.evaluate((el: HTMLDialogElement) => el.open), false);
    assert.equal(await page.evaluate(() => document.activeElement?.textContent), "Open sheet");

    // 11. Menu: keyboard open, arrow navigation skips disabled, typeahead, select, focus return
    const menuTrigger = page.getByRole("button", { name: /Row actions/ });
    await menuTrigger.focus();
    await page.keyboard.press("ArrowDown");
    await page.getByRole("menu").waitFor();
    assert.equal(await page.evaluate(() => document.activeElement?.textContent), "Rename");
    await page.keyboard.press("ArrowDown");
    assert.equal(await page.evaluate(() => document.activeElement?.textContent), "Archive");
    await page.keyboard.press("d");
    assert.equal(await page.evaluate(() => document.activeElement?.textContent), "Delete");
    await page.keyboard.press("Enter");
    assert.equal(await page.locator("#menu-picked").textContent(), "delete");
    assert.equal(await page.getByRole("menu").count(), 0);
    assert.equal(
      await page.evaluate(() => document.activeElement?.getAttribute("aria-haspopup")),
      "menu",
    );

    // 12. Combobox: Field label association, filtering skips disabled, Enter selects, clearable works
    const combo = page.getByRole("combobox", { name: "Fruit" });
    await combo.click();
    const listbox = page.getByRole("listbox");
    await listbox.waitFor();
    await combo.fill("ban");
    assert.equal(await listbox.getByRole("option").count(), 1);
    await combo.press("Enter");
    assert.equal(await page.locator("#combo-value").textContent(), "banana");
    assert.equal(await combo.inputValue(), "Banana");
    await page.getByRole("button", { name: "Clear selection" }).click();
    assert.equal(await page.locator("#combo-value").textContent(), "");
    assert.equal(await combo.inputValue(), "");
    await combo.fill("zzzz");
    await page.getByText("No matches.").waitFor();
    await combo.press("Escape");
    assert.equal(await page.getByRole("listbox").count(), 0);

    // 13. Tooltip: shows on hover and keyboard focus, persists across pointer leave while focused, dismisses on Escape
    const tipBtn = page.getByRole("button", { name: "Sync info" });
    await tipBtn.hover();
    const tooltip = page.getByRole("tooltip", { name: "Syncs across your tailnet" });
    await tooltip.waitFor();
    const tipId = await tooltip.getAttribute("id");
    assert.ok(tipId);
    assert.equal(await tipBtn.getAttribute("aria-describedby"), tipId);
    await page.keyboard.press("Escape");
    assert.equal(await page.getByRole("tooltip").count(), 0);
    await page.mouse.move(5, 5);
    await page.keyboard.press("Shift");
    await tipBtn.focus();
    await tooltip.waitFor();
    await tipBtn.hover();
    await page.mouse.move(5, 5);
    await page.waitForTimeout(150);
    assert.equal(await tooltip.isVisible(), true);
    await page.keyboard.press("Escape");
    assert.equal(await page.getByRole("tooltip").count(), 0);

    // 14. Dither canvas renders pixelated Bayer 8x8 wash & h2 uses Geist Pixel Square
    const ditherCheck = await page.evaluate(() => {
      const pageCanvas = document.querySelector<HTMLCanvasElement>(
        ".fl-page__head canvas.fl-dither-canvas",
      );
      const statCanvas = document.querySelector<HTMLCanvasElement>(
        ".fl-stat canvas.fl-dither-canvas",
      );
      const btnCanvas = document.querySelector<HTMLCanvasElement>(
        ".fl-btn--primary canvas.fl-dither-canvas",
      );
      const h2 = document.querySelector(".fl-heading--2");
      return {
        pageW: pageCanvas?.width ?? 0,
        pageH: pageCanvas?.height ?? 0,
        statW: statCanvas?.width ?? 0,
        statH: statCanvas?.height ?? 0,
        btnW: btnCanvas?.width ?? 0,
        btnH: btnCanvas?.height ?? 0,
        h2Font: h2 ? getComputedStyle(h2).fontFamily : "",
      };
    });
    assert.ok(ditherCheck.pageW >= 4 && ditherCheck.pageH >= 4);
    assert.ok(ditherCheck.statW >= 4 && ditherCheck.statH >= 4);
    assert.ok(ditherCheck.btnW >= 4 && ditherCheck.btnH >= 4);
    assert.match(ditherCheck.h2Font, /Fleet Geist Pixel Square/);

    assert.deepEqual(errors, []);
  },
  30_000,
);

browserTest(
  "dithered components paint each canvas once on mount, with one pixel upload",
  async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-ui-dither-"));
    cleanups.push(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const entry = path.join(tmp, "index.tsx");
    fs.writeFileSync(
      entry,
      `
      import { render } from "preact";
      import { Button, Stat } from "fleet/ui";
      render(<><Button variant="primary">Save</Button><Stat label="Items" value={3} /></>, document.body);
      `,
    );
    const built = await Bun.build({
      entrypoints: [entry],
      target: "browser",
      format: "esm",
      naming: "app.[ext]",
      plugins: [fleetClientPlugin],
      jsx: { runtime: "automatic", importSource: "preact" },
    });
    const js = await built.outputs.find((o) => o.path.endsWith(".js"))!.text();
    const css = await built.outputs.find((o) => o.path.endsWith(".css"))!.text();

    const browser = await chromium.launch({ executablePath: browserExecutable!, headless: true });
    cleanups.push(() => browser.close());
    const page = await browser.newPage();
    await page.setContent("<!doctype html><body></body>");
    await page.addStyleTag({ content: css });
    await page.evaluate(() => {
      const calls = { fills: 0, uploads: 0 };
      Object.assign(window, { calls });
      const proto = CanvasRenderingContext2D.prototype;
      const { fillRect, putImageData } = proto;
      proto.fillRect = function (...args) {
        calls.fills++;
        return fillRect.apply(this, args);
      };
      proto.putImageData = function (this: CanvasRenderingContext2D, ...args: unknown[]) {
        calls.uploads++;
        return Reflect.apply(putImageData, this, args);
      };
    });
    await page.addScriptTag({ content: js, type: "module" });
    await page.waitForFunction(() => {
      const canvases = [...document.querySelectorAll("canvas")];
      return (
        canvases.length === 2 &&
        canvases.every((canvas) =>
          canvas
            .getContext("2d")!
            .getImageData(0, 0, canvas.width, canvas.height)
            .data.some((value) => value > 0),
        )
      );
    });
    // Let any second, redundant paint land before counting.
    await page.evaluate(
      () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
    );
    // The four fills are the sides of the button outline.
    assert.deepEqual(await page.evaluate(() => (window as Window & { calls?: unknown }).calls), {
      fills: 4,
      uploads: 2,
    });
  },
  30_000,
);
