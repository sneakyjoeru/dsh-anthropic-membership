/** Shared Claude Pro/Max OAuth + DSH credential/settings writes. */
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { resolveDshNodeModules } from "./dsh-nm.mjs";

export const PORT = Number(process.env.DSH_MEMBERSHIP_PORT || 8185);
// Resolve the harness node_modules the same way the other modules do
// (DSH_NODE_MODULES env -> import.meta -> argv[1] -> known install paths) instead
// of pinning the macOS homebrew path, so Linux / container installs work too.
export const DSH_NM = resolveDshNodeModules();
export const DSH_HOME = process.env.DSH_HOME || join(homedir(), ".dsh");
export const OLLAMA_SETTINGS = join(homedir(), ".ollama/launch/dsh/settings.yaml");
export const RECORD = "llm-pi-ai/anthropic";
// Extra browser origins may be allowed with DSH_MEMBERSHIP_ORIGINS (comma separated),
// e.g. a DSH served on another port or behind a reverse proxy.
export const ALLOWED_ORIGINS = Object.freeze([
  "http://127.0.0.1:3080",
  "http://localhost:3080",
  ...(process.env.DSH_MEMBERSHIP_ORIGINS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean),
]);

const yamlMod = await import(pathToFileURL(join(DSH_NM, "yaml/dist/index.js")).href);
const YAML = yamlMod.default ?? yamlMod;
const { createModels } = await import(
  pathToFileURL(join(DSH_NM, "@earendil-works/pi-ai/dist/index.js")).href
);
const { anthropicProvider } = await import(
  pathToFileURL(join(DSH_NM, "@earendil-works/pi-ai/dist/providers/anthropic.js")).href
);

export function resolveSettingsPath() {
  if (process.env.DSH_SETTINGS) return process.env.DSH_SETTINGS;
  if (existsSync(OLLAMA_SETTINGS)) return OLLAMA_SETTINGS;
  return join(DSH_HOME, "settings.yaml");
}

export const SETTINGS = resolveSettingsPath();
export const CREDS = join(DSH_HOME, ".credentials.yaml");

function loadYaml(path, fallback) {
  if (!existsSync(path)) return fallback;
  const parsed = YAML.parse(readFileSync(path, "utf8"));
  return parsed && typeof parsed === "object" ? parsed : fallback;
}

function atomicWrite(path, text, mode = 0o600) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, text, { encoding: "utf8", mode });
  chmodSync(tmp, mode);
  renameSync(tmp, path);
}

export function ensureSettings() {
  if (!existsSync(SETTINGS)) {
    atomicWrite(
      SETTINGS,
      YAML.stringify({
        "llm-pi-ai": {
          providers: {
            anthropic: { displayName: "Anthropic (Claude Pro/Max)" },
          },
        },
      }),
      0o600,
    );
    return SETTINGS;
  }
  const doc = YAML.parseDocument(readFileSync(SETTINGS, "utf8"));
  if (!doc.getIn(["llm-pi-ai"])) doc.setIn(["llm-pi-ai"], {});
  if (!doc.getIn(["llm-pi-ai", "providers"])) doc.setIn(["llm-pi-ai", "providers"], {});
  const anth = doc.getIn(["llm-pi-ai", "providers", "anthropic"]);
  if (!anth) {
    doc.setIn(["llm-pi-ai", "providers", "anthropic"], {
      displayName: "Anthropic (Claude Pro/Max)",
    });
  } else if (anth && typeof anth.delete === "function") {
    anth.delete("apiKeyEnv");
    if (!anth.get("displayName")) anth.set("displayName", "Anthropic (Claude Pro/Max)");
  }
  atomicWrite(SETTINGS, String(doc), 0o600);
  return SETTINGS;
}

function loadCredDoc() {
  const doc = loadYaml(CREDS, { version: 1, refs: {}, records: {} });
  if (doc.version == null) doc.version = 1;
  if (!doc.refs || typeof doc.refs !== "object") doc.refs = {};
  if (!doc.records || typeof doc.records !== "object") doc.records = {};
  return doc;
}

function fileStore() {
  return {
    async read(providerId) {
      if (providerId !== "anthropic") return undefined;
      const rec = loadCredDoc().records[RECORD];
      if (rec?.kind === "grant" && rec.payload?.type === "oauth") return rec.payload;
      return undefined;
    },
    async list() {
      const rec = loadCredDoc().records[RECORD];
      if (rec?.kind === "grant" && rec.payload?.type === "oauth") {
        return [{ providerId: "anthropic", type: "oauth" }];
      }
      return [];
    },
    async modify(providerId, fn) {
      if (providerId !== "anthropic") {
        throw new Error(`this store only holds anthropic, not ${providerId}`);
      }
      const doc = loadCredDoc();
      const rec = doc.records[RECORD];
      const current =
        rec?.kind === "grant" && rec.payload?.type === "oauth" ? rec.payload : undefined;
      const next = await fn(current);
      if (next == null) delete doc.records[RECORD];
      else doc.records[RECORD] = { kind: "grant", payload: next };
      atomicWrite(CREDS, YAML.stringify(doc), 0o600);
      return next;
    },
    async delete(providerId) {
      if (providerId !== "anthropic") return;
      const doc = loadCredDoc();
      delete doc.records[RECORD];
      atomicWrite(CREDS, YAML.stringify(doc), 0o600);
    },
  };
}

function openUrl(url) {
  // Without an error listener a missing `open` binary (Linux, containers) raises an
  // unhandled 'error' event that can take the web process down mid-login.
  const child = spawn("open", [url], { detached: true, stdio: "ignore" });
  child.on("error", () => {});
  child.unref();
}

export function status() {
  const rec = loadCredDoc().records[RECORD];
  const payload = rec?.kind === "grant" ? rec.payload : undefined;
  const signedIn = payload?.type === "oauth" && typeof payload.access === "string";
  return {
    signedIn,
    expiresAt: signedIn && typeof payload.expires === "number" ? payload.expires : null,
  };
}

/** Access token for host-side usage fetch. Never log the return value. */
export function getAccessToken() {
  const rec = loadCredDoc().records[RECORD];
  const payload = rec?.kind === "grant" ? rec.payload : undefined;
  if (payload?.type === "oauth" && typeof payload.access === "string") return payload.access;
  return null;
}

/** Stable per-account seed (refresh token, else access token) for native client identity. Never log it. */
export function getCredentialSeed() {
  const rec = loadCredDoc().records[RECORD];
  const payload = rec?.kind === "grant" ? rec.payload : undefined;
  if (payload?.type !== "oauth") return null;
  if (typeof payload.refresh === "string" && payload.refresh) return payload.refresh;
  return typeof payload.access === "string" && payload.access ? payload.access : null;
}

export function apiKeyInEnv() {
  return Boolean(process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN);
}

const PERMISSION_PRESETS = new Set(["danger-full-access", "workspace-write"]);

export function getPermissionDefault() {
  const doc = loadYaml(SETTINGS, {});
  const v = doc?.permission?.defaultPreset;
  return PERMISSION_PRESETS.has(v) ? v : "workspace-write";
}

// Extra-usage toggle (membership card). "allowed" keeps Anthropic's behaviour;
// "blocked" makes the plugin refuse Claude requests while a plan window is at
// 100 % so nothing is billed as extra usage. Kept in its own file: DSH >= 0.2.0
// imports and renames settings.yaml at boot, so values stored there vanish.
export const MEMBERSHIP_SETTINGS = join(DSH_HOME, "anthropic-membership.yaml");

export function getExtraUsageBlocked() {
  const doc = loadYaml(MEMBERSHIP_SETTINGS, {});
  return doc?.extraUsage === "blocked";
}

export function setExtraUsageBlocked(blocked) {
  mkdirSync(dirname(MEMBERSHIP_SETTINGS), { recursive: true });
  const doc = existsSync(MEMBERSHIP_SETTINGS)
    ? YAML.parseDocument(readFileSync(MEMBERSHIP_SETTINGS, "utf8"))
    : new YAML.Document({});
  doc.set("extraUsage", blocked ? "blocked" : "allowed");
  atomicWrite(MEMBERSHIP_SETTINGS, String(doc), 0o600);
  return blocked;
}

// Wake-up schedule (membership card), stored next to the extra-usage toggle:
// wakeUp: { timeZone, items: [{ id, time: "HH:MM", day: "daily"|"mon".."sun", updatedAt }], runs: { <id>: { key, at, ok, detail } } }
export function getWakeUpState() {
  const w = loadYaml(MEMBERSHIP_SETTINGS, {})?.wakeUp;
  return {
    timeZone: typeof w?.timeZone === "string" ? w.timeZone : null,
    items: Array.isArray(w?.items) ? w.items : [],
    runs: w?.runs && typeof w.runs === "object" ? w.runs : {},
  };
}

function writeWakeUp(mutate) {
  mkdirSync(dirname(MEMBERSHIP_SETTINGS), { recursive: true });
  const doc = existsSync(MEMBERSHIP_SETTINGS)
    ? YAML.parseDocument(readFileSync(MEMBERSHIP_SETTINGS, "utf8"))
    : new YAML.Document({});
  const next = mutate(getWakeUpState());
  doc.set("wakeUp", next);
  atomicWrite(MEMBERSHIP_SETTINGS, String(doc), 0o600);
  return next;
}

/** Replace the schedule; runs of removed rows are dropped. `items` must already be normalized. */
export function setWakeUpSchedule({ timeZone, items }) {
  return writeWakeUp((cur) => {
    const runs = {};
    for (const it of items) if (cur.runs[it.id]) runs[it.id] = cur.runs[it.id];
    return { timeZone: timeZone || cur.timeZone || "UTC", items, runs };
  });
}

export function recordWakeUpRun(id, run) {
  return writeWakeUp((cur) => (cur.items.some((it) => it.id === id) ? { ...cur, runs: { ...cur.runs, [id]: run } } : cur));
}

// The cheapest plan model; any Claude message opens the 5-hour window.
// 2026-12-21: haiku-4-5's tentative retirement date (2026-10-15) has passed — default to haiku-5-5.
export const WAKE_UP_MODEL = process.env.DSH_ANTHROPIC_WAKE_UP_MODEL || "claude-haiku-5-5";

/**
 * Send one minimal message ("hi", max 1 output token, ~23 tokens total) through the membership
 * grant. pi-ai refreshes an expired access token through the same credential file DSH watches.
 */
export async function sendWakeUpMessage({ timeoutMs = 60_000 } = {}) {
  const models = createModels({ credentials: fileStore() });
  models.setProvider(anthropicProvider());
  const model = models.getModel("anthropic", WAKE_UP_MODEL);
  if (!model) throw new Error(`unknown wake-up model ${WAKE_UP_MODEL}`);
  const res = await models.completeSimple(
    model,
    { messages: [{ role: "user", content: "hi", timestamp: Date.now() }] },
    { maxTokens: 1, signal: AbortSignal.timeout(timeoutMs) },
  );
  if (!res || res.stopReason === "error" || res.stopReason === "aborted") {
    throw new Error(res?.errorMessage || `Claude answered ${res?.stopReason || "nothing"}`);
  }
  return { model: WAKE_UP_MODEL, input: res.usage?.input ?? 0, output: res.usage?.output ?? 0 };
}

export function setPermissionDefault(preset) {
  if (!PERMISSION_PRESETS.has(preset)) throw new Error("unknown permission preset");
  ensureSettings();
  const doc = YAML.parseDocument(readFileSync(SETTINGS, "utf8"));
  if (!doc.get("permission")) doc.set("permission", {});
  doc.setIn(["permission", "defaultPreset"], preset);
  atomicWrite(SETTINGS, String(doc), 0o600);
  return preset;
}

// Remote / headless sign-in: when the browser is on another machine (DSH behind a
// reverse proxy) or the host has no browser, pi-ai's loopback callback
// (localhost:53692) never fires. Keep the auth URL and the manual-code resolver
// here; index.js hands the URL to the client and feeds the pasted redirect URL or
// code back through submitLoginCode(). The loopback callback still works as before.
export const loginPending = { url: null, message: null, phase: null, startedAt: 0, resolveCode: null, rejectCode: null };
// pi-ai's Anthropic flow asks for the login METHOD first (interaction.prompt({type:"select"}))
// and only then builds the authorize URL. Answering that prompt is what makes the URL appear;
// without it the card sits on "Preparing the Claude sign-in link…" forever (2026-10-26 fix).
// "browser" still works remotely: approve in the browser, then paste the redirect URL.
export const LOGIN_METHOD = process.env.DSH_ANTHROPIC_LOGIN_METHOD || "browser";
const LOGIN_TIMEOUT_MS = Number(process.env.DSH_ANTHROPIC_LOGIN_TIMEOUT_MS || 15 * 60 * 1000);
let loginAbort = null;
export function submitLoginCode(input) {
  const resolve = loginPending.resolveCode;
  if (!resolve) throw new Error("no sign-in in progress");
  loginPending.resolveCode = null;
  loginPending.rejectCode = null;
  resolve(String(input || "").trim());
}
export function chooseLoginMethod(question) {
  const ids = (question?.options || []).map((o) => o.id);
  return ids.includes(LOGIN_METHOD) ? LOGIN_METHOD : ids[0];
}
export function cancelLogin() {
  loginAbort?.abort(new Error("sign-in cancelled"));
  return { cancelled: true };
}
export async function login({ onNotice } = {}) {
  ensureSettings();
  const models = createModels({ credentials: fileStore() });
  models.setProvider(anthropicProvider());
  loginPending.url = null;
  loginPending.message = null;
  loginPending.phase = "starting";
  loginPending.startedAt = Date.now();
  const controller = new AbortController();
  loginAbort = controller;
  const timer = setTimeout(() => controller.abort(new Error("sign-in timed out")), LOGIN_TIMEOUT_MS);
  try {
    const cred = await models.login("anthropic", "oauth", {
      signal: controller.signal,
      notify(event) {
        // Any event that carries a URL is the sign-in link (auth_url today; info/device_code
        // in other providers). Capture by shape, not by the event name.
        const url = event?.url || event?.links?.[0]?.url || event?.verificationUri;
        if (url) {
          loginPending.url = url;
          loginPending.phase = "waiting-approval";
          onNotice?.({ message: event?.message || "Opening Claude Pro/Max in the browser", url });
          try {
            openUrl(url);
          } catch {
            /* ignore */
          }
          return;
        }
        if (event?.message) {
          loginPending.message = event.message;
          onNotice?.({ message: event.message });
        }
      },
      prompt(question) {
        // 1) Method selection: answer immediately, otherwise no authorize URL is ever built.
        if (question?.type === "select") {
          loginPending.phase = "method";
          return Promise.resolve(chooseLoginMethod(question));
        }
        // 2) Manual code / redirect URL paste (remote browser, headless host).
        loginPending.phase = "waiting-code";
        return new Promise((resolve, reject) => {
          loginPending.resolveCode = resolve;
          loginPending.rejectCode = reject;
          controller.signal.addEventListener("abort", () => {
            loginPending.resolveCode = null;
            loginPending.rejectCode = null;
            reject(controller.signal.reason ?? new Error("sign-in cancelled"));
          }, { once: true });
        });
      },
    });
    if (!cred || cred.type !== "oauth" || !cred.access) {
      throw new Error("login returned no OAuth grant");
    }
    return status();
  } finally {
    clearTimeout(timer);
    if (loginAbort === controller) loginAbort = null;
    loginPending.url = null;
    loginPending.message = null;
    loginPending.phase = null;
    loginPending.startedAt = 0;
    loginPending.resolveCode = null;
    loginPending.rejectCode = null;
  }
}

export function logout() {
  const doc = loadCredDoc();
  delete doc.records[RECORD];
  atomicWrite(CREDS, YAML.stringify(doc), 0o600);
  return status();
}
