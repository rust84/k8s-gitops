/**
 * Paseo plugin bootstrap.
 *
 * The upstream image's `paseo-start` copies /etc/paseo/paseo.json over
 * ~/.paseo/config.json on every start, which would erase anything the daemon
 * wrote at runtime. This bootstrap renders /etc/paseo from the ConfigMap
 * templates instead, resolving plugin install paths at boot: `paseo plugin
 * update` re-installs a plugin into a fresh <uuid> directory and deletes the
 * old one (cleanup failures can leave both), so paths must be discovered,
 * never pinned.
 *
 * Declared plugins live in plugins.json next to this script:
 *   { "<install id>": { "source": "<registry owner/slug>", "directory": "<path inside the version dir>" } }
 * `directory` differs per packaging: git-sourced plugins use "checkout",
 * npm-sourced ones use "node_modules/<package>".
 *
 * NOTE: this file is embedded in a ConfigMap that konflate interpolates
 * (dollar-brace VAR syntax) across all rendered resources, so this script must
 * not contain a dollar sign immediately followed by an opening brace — use
 * string concatenation, not template literals.
 *
 * Semantics (deliberate):
 * - The Git template wins for all top-level keys, including `pluginsEnabled`:
 *   a plugins toggle made in the web UI does not survive a restart. Git is the
 *   source of truth for the plugin trust switch.
 * - Per-plugin `enabled` toggles made in the web UI DO survive restarts (they
 *   are carried forward from the previous config for declared plugins).
 * - Removal is additive-only: deleting a plugin from plugins.json does NOT
 *   disable or remove it on the daemon (the previous config is carried over).
 *   To retire one, delete it here and run `paseo plugin remove <id>` once.
 * - Versions are NOT declared: registry installs pin the registry's reviewed
 *   revision, and updates are an explicit `paseo plugin update <id>`.
 *
 * Adapted from the declarative pattern in aumer-amr/labv2 (kubesearch).
 *
 * Modes (chosen by the container command):
 *   node bootstrap.mjs            render /etc/paseo/{paseo.json,opencode.json}
 *   node bootstrap.mjs --install  background: wait for the daemon, then install
 *                                 declared-but-missing plugins, reload failed
 *                                 ones once, and escalate to remove + reinstall
 *                                 (bounded, see REINSTALL_LIMIT) — a broken
 *                                 checkout cannot be repaired by reloading the
 *                                 same directory
 *
 * Tunables (env): PASEO_BOOTSTRAP_ATTEMPTS (default 30), PASEO_BOOTSTRAP_RETRY_SECONDS (default 60).
 */
import { copyFileSync, existsSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";

const TEMPLATE_DIR = process.env.PASEO_TEMPLATE_DIR ?? "/etc/paseo-template";
const OUTPUT_DIR = process.env.PASEO_RUNTIME_CONFIG_DIR ?? "/etc/paseo";
const PASEO_HOME = process.env.PASEO_HOME ?? process.env.HOME + "/.paseo";
const ATTEMPTS = Number(process.env.PASEO_BOOTSTRAP_ATTEMPTS ?? 30);
const RETRY_SECONDS = Number(process.env.PASEO_BOOTSTRAP_RETRY_SECONDS ?? 60);
const REINSTALL_LIMIT = 2; // remove+add cycles per failed plugin per boot, then leave it for the next restart

const declared = () => JSON.parse(readFileSync(TEMPLATE_DIR + "/plugins.json", "utf8"));

/**
 * A candidate path qualifies if a parseable manifest exists there AND the
 * real (symlink-resolved) path sits inside the plugin's managed root — the
 * same containment rule the daemon itself applies. Resolving symlinks matters
 * because config.json is writable by anything running as the daemon user, so
 * the previous-path branch must not be able to escape the managed root via a
 * planted symlink.
 */
function validCheckout(pluginId, candidate) {
  try {
    const manifest = JSON.parse(readFileSync(candidate + "/paseo-plugin.json", "utf8"));
    const root = realpathSync(PASEO_HOME + "/plugins/" + pluginId);
    const resolved = realpathSync(candidate);
    if (!manifest || !resolved.startsWith(root + path.sep)) return null;
    return { resolved: resolved, manifestId: manifest.id };
  } catch {
    return null;
  }
}

/**
 * Locate the checkout for a declared plugin on the persistent volume.
 * 1. The daemon's own recorded path is authoritative — it tracks whichever
 *    version `plugin update` installed — so prefer it while it still
 *    validates. A cleanup failure after an update can leave BOTH the old and
 *    new version directories on disk, and directory order is not age order,
 *    so scanning first could silently roll a plugin back to older code.
 * 2. Otherwise scan the version directories, newest first. (Scan candidates
 *    come from readdir withFileTypes, so symlinked version dirs are excluded.)
 * A manifest id that differs from the declared id is only a warning: the
 * server installs under the runtime id, so the path is still authoritative.
 */
function discoverCheckout(pluginId, relativeDirectory, previousPath) {
  const root = path.resolve(PASEO_HOME + "/plugins/" + pluginId);
  let chosen = previousPath ? validCheckout(pluginId, previousPath) : null;
  if (!chosen) {
    let entries;
    try {
      entries = readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory());
    } catch {
      return null; // plugin never installed
    }
    const scored = [];
    for (const entry of entries) {
      const candidate = path.join(root, entry.name, relativeDirectory);
      const valid = validCheckout(pluginId, candidate);
      if (valid) {
        let mtime = 0;
        try {
          mtime = statSync(path.join(root, entry.name)).mtimeMs;
        } catch {
          // unreadable version dir; treat as oldest
        }
        scored.push({ mtime: mtime, resolved: valid.resolved, manifestId: valid.manifestId });
      }
    }
    scored.sort((a, b) => b.mtime - a.mtime);
    chosen = scored[0] ?? null;
  }
  if (!chosen) return null;
  if (chosen.manifestId !== pluginId) {
    console.error(
      '[bootstrap] warning: plugin "' + pluginId + '" manifest id is "' + chosen.manifestId + '"; check plugins.json',
    );
  }
  return chosen.resolved;
}

/** Render the daemon startup config: Git template + discovered plugin paths. */
function render() {
  const config = JSON.parse(readFileSync(TEMPLATE_DIR + "/paseo.json", "utf8"));
  // Keep plugins added at runtime that Git does not declare (additive-only;
  // see the removal note in the header).
  let previous = {};
  try {
    previous = JSON.parse(readFileSync(PASEO_HOME + "/config.json", "utf8")).plugins ?? {};
  } catch {
    // first boot; no previous state
  }
  const plugins = { ...previous, ...config.plugins };
  for (const [pluginId, spec] of Object.entries(declared())) {
    const checkout = discoverCheckout(pluginId, spec.directory, previous[pluginId]?.path);
    if (checkout) {
      plugins[pluginId] = {
        source: "directory",
        path: checkout,
        enabled: previous[pluginId]?.enabled !== false,
      };
    } else {
      // declared but not installed yet: never carry a stale path across a
      // restart; the background installer adds it after the daemon is up
      delete plugins[pluginId];
    }
  }
  writeFileSync(OUTPUT_DIR + "/paseo.json", JSON.stringify({ ...config, plugins }, null, 2) + "\n", {
    mode: 0o600,
  });
  copyFileSync(TEMPLATE_DIR + "/opencode.json", OUTPUT_DIR + "/opencode.json");
}

/**
 * After the daemon is up, reconcile declared plugins: install missing ones;
 * failed ones get ONE reload, then at most REINSTALL_LIMIT remove+reinstall
 * cycles; beyond that they are left failed until the next pod restart (a
 * permanently broken plugin must not cause unbounded reinstall churn). The
 * daemon is queried ONCE per attempt — calling it per-plugin lets a daemon
 * hiccup between calls turn into redundant `plugin add` runs, and `plugin
 * add` is not idempotent (it runs the full registry fetch + npm/git
 * acquisition before its own guard).
 */
function ensureInstalled(attempts = ATTEMPTS) {
  const configured = () => {
    try {
      const stdout = execFileSync("paseo", ["plugin", "ls", "--json"], {
        encoding: "utf8",
        timeout: 15_000,
      });
      return JSON.parse(stdout);
    } catch {
      return null; // daemon not ready yet (or transient CLI failure)
    }
  };

  let waited = 0;
  while (configured() === null) {
    if (++waited >= attempts) {
      console.error("[bootstrap] daemon never became ready");
      return;
    }
    execFileSync("sleep", ["5"]);
  }
  console.error("[bootstrap] daemon ready after ~" + waited * 5 + "s");

  const repairs = new Map(); // pluginId -> { reloaded: boolean, reinstalls: number }

  for (let attempt = 1; attempt <= attempts; attempt++) {
    const list = configured();
    if (list === null) {
      console.error("[bootstrap] daemon unreachable; waiting before retrying");
      execFileSync("sleep", ["60"]);
      continue;
    }
    const statusById = new Map(list.map((plugin) => [plugin.id, plugin.status]));
    const work = [];
    const capped = [];
    for (const [pluginId, spec] of Object.entries(declared())) {
      const status = statusById.get(pluginId);
      if (status !== "failed") {
        if (status === undefined) work.push(["add", pluginId, spec]);
        continue; // running or disabled: nothing to do
      }
      const state = repairs.get(pluginId) ?? { reloaded: false, reinstalls: 0 };
      if (!state.reloaded) work.push(["reload", pluginId, spec]);
      else if (state.reinstalls < REINSTALL_LIMIT) work.push(["reinstall", pluginId, spec]);
      else capped.push(pluginId);
    }
    if (work.length === 0) {
      if (capped.length > 0) {
        console.error(
          "[bootstrap] still failing after " + REINSTALL_LIMIT + " reinstalls: " + capped.join(", ") +
            "; leaving for the next pod restart",
        );
      } else {
        console.error("[bootstrap] all declared plugins installed");
      }
      return;
    }
    for (const [action, pluginId, spec] of work) {
      const state = repairs.get(pluginId) ?? { reloaded: false, reinstalls: 0 };
      repairs.set(pluginId, state);
      if (action === "reload") {
        console.error('[bootstrap] plugin "' + pluginId + '" failed to start; reloading');
        state.reloaded = true;
        try {
          execFileSync("paseo", ["plugin", "reload", pluginId], {
            timeout: 300_000,
            stdio: ["ignore", "ignore", "pipe"],
          });
        } catch (err) {
          console.error("[bootstrap] reload attempt " + attempt + " failed: " + err.message);
        }
        continue;
      }
      if (action === "reinstall") {
        console.error('[bootstrap] plugin "' + pluginId + '" still failing after reload; reinstalling');
        state.reinstalls += 1;
        try {
          execFileSync("paseo", ["plugin", "remove", pluginId], {
            timeout: 60_000,
            stdio: ["ignore", "ignore", "pipe"],
          });
        } catch (err) {
          console.error("[bootstrap] remove attempt " + attempt + " failed: " + err.message);
          continue;
        }
      }
      console.error("[bootstrap] installing " + pluginId + " from " + spec.source);
      try {
        execFileSync("paseo", ["plugin", "add", spec.source, "--id", pluginId], {
          timeout: 300_000,
          stdio: ["ignore", "ignore", "pipe"],
        });
      } catch (err) {
        const detail = err.message + " " + (err.stderr?.toString() ?? "");
        if (/already configured/.test(detail)) {
          console.error("[bootstrap] " + pluginId + " already configured; treating as installed");
        } else {
          console.error("[bootstrap] install attempt " + attempt + " failed: " + detail.trim());
        }
      }
    }
    execFileSync("sleep", [String(RETRY_SECONDS)]);
  }
  console.error("[bootstrap] giving up; the next pod restart will retry");
}

if (process.argv.includes("--install")) {
  ensureInstalled();
} else {
  render();
}
