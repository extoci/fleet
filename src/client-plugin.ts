import path from "node:path";
import { fileURLToPath } from "node:url";
import type { BunPlugin } from "bun";

const here = path.dirname(fileURLToPath(import.meta.url));
const packageRoot = path.resolve(here, "..");
const uiStyle = path.join(here, "ui", "ui.css");

const reactAliases: Record<string, string> = {
  react: "preact/compat",
  "react-dom": "preact/compat",
  "react-dom/client": "preact/compat/client",
  "react/jsx-runtime": "preact/jsx-runtime",
  "react/jsx-dev-runtime": "preact/jsx-dev-runtime",
};

export const fleetClientPlugin: BunPlugin = {
  name: "fleet-client",
  setup(build) {
    build.onResolve({ filter: /^fleet\/client$/ }, () => ({
      path: path.join(here, "client.ts"),
    }));
    // The optional UI kit ships with the daemon so it always matches the
    // runtime and shares the single pinned Preact instance.
    build.onResolve({ filter: /^fleet\/ui$/ }, () => ({
      path: path.join(here, "ui", "index.ts"),
    }));
    build.onResolve(
      { filter: /^\/__fleet\/assets\/geist(-pixel-square)?\.woff2$/ },
      ({ path: specifier, importer }) =>
        path.normalize(importer) === uiStyle ? { path: specifier, external: true } : undefined,
    );
    build.onResolve({ filter: /^(preact|react|react-dom)(\/|$)/ }, ({ path: specifier }) => {
      const target =
        specifier === "preact" || specifier.startsWith("preact/")
          ? specifier
          : reactAliases[specifier];
      if (target) return { path: Bun.resolveSync(target, packageRoot) };
    });
  },
};
