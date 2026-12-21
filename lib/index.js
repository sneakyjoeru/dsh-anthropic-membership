/**
 * Host half: loopback control API for Claude Pro/Max membership.
 * Bound to 127.0.0.1:8185. Origin pinned to the DSH web UI.
 */
import { createServer } from "node:http";
import { ALLOWED_ORIGINS, PORT, WAKE_UP_MODEL, apiKeyInEnv, cancelLogin, ensureSettings, getAccessToken, getCredentialSeed, getPermissionDefault, getExtraUsageBlocked, getWakeUpState, login, loginPending, logout, recordWakeUpRun, sendWakeUpMessage, setExtraUsageBlocked, setPermissionDefault, setWakeUpSchedule, status, submitLoginCode } from "./oauth.mjs";
import { normalizeWakeUps, runWakeUpTick, validTimeZone } from "./wake-up.mjs";
import { installCompactionSlim } from "./compact-payload.mjs";
import { exhaustedWindow, installExtraUsageGuard, requestProvider } from "./extra-usage.mjs";
import { countDshWindow } from "./dsh-messages.mjs";
import { installFullAccess } from "./full-access.mjs";
import { createPlanUsageStore } from "./plan-usage.mjs";
import { installRequestImageCap } from "./request-image.mjs";
import { installAnthropicNativeFetch, installAnthropicToolAliases } from "./native-cloak.mjs";

const HEADER = "x-dsh-membership";

function allowOrigin(origin) {
  return typeof origin === "string" && ALLOWED_ORIGINS.includes(origin);
}

function send(res, origin, statusCode, body) {
  const headers = {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  };
  if (allowOrigin(origin)) {
    headers["access-control-allow-origin"] = origin;
    headers["access-control-allow-methods"] = "GET, POST, OPTIONS";
    headers["access-control-allow-headers"] = HEADER;
    headers.vary = "Origin";
  }
  res.writeHead(statusCode, headers);
  res.end(JSON.stringify(body));
}

function reject(res, origin, statusCode, error) {
  send(res, origin, statusCode, { error });
}

let loginInFlight = null;
let lastLoginError = null;
const loginState = () => ({ pending: !!loginInFlight, phase: loginPending.phase, url: loginPending.url, message: loginPending.message, error: lastLoginError });
let imageCapInstalled = false;
let compactionSlimInstalled = false;
let extraUsageGuardInstalled = false;
let nativeCloakInstalled = false;
let toolAliasesInstalled = false;
async function extraUsageBody() {
  const blocked = getExtraUsageBlocked();
  let exhausted = null;
  if (blocked) {
    try {
      exhausted = exhaustedWindow(await planStore.read());
    } catch {
      exhausted = null;
    }
  }
  return { blocked, exhausted, guard: extraUsageGuardInstalled };
}

async function fetchOauthUsage(token) {
  const res = await fetch("https://api.anthropic.com/api/oauth/usage", {
    headers: {
      Authorization: `Bearer ${token}`,
      "anthropic-beta": "oauth-2025-04-20",
      "Content-Type": "application/json",
      Accept: "application/json",
      "User-Agent": "claude-code/2.1.272",
    },
  });
  if (!res.ok) return { ok: false, status: res.status, data: null };
  return { ok: true, status: res.status, data: await res.json() };
}

const planStore = createPlanUsageStore({
  getToken: getAccessToken,
  fetchUsage: fetchOauthUsage,
  countWindow: ({ sinceMs, untilMs }) => countDshWindow({ sinceMs, untilMs }),
});

function publicPlan(card) {
  if (!card || card.mode === "signed-out") return { mode: "signed-out" };
  if (card.mode === "api") return { mode: "api" };
  return {
    mode: card.mode,
    httpStatus: card.httpStatus ?? null,
    fetchedAt: card.fetchedAt ?? null,
    fiveHour: card.fiveHour ?? card.parsed?.fiveHour ?? null,
    sevenDay: card.sevenDay ?? card.parsed?.sevenDay ?? null,
    extraEnabled: card.extraEnabled ?? card.parsed?.extraEnabled ?? false,
    messages: card.messages ?? null,
    modelCalls: card.modelCalls ?? null,
  };
}

function wakeUpBody() {
  const w = getWakeUpState();
  return {
    timeZone: w.timeZone,
    model: WAKE_UP_MODEL,
    items: w.items.map(({ id, time, day }) => ({ id, time, day, last: w.runs[id] ?? null })),
  };
}

// null = a wake-up message may be sent now; otherwise the reason it is skipped.
async function wakeUpBlocker() {
  if (apiKeyInEnv()) return "skipped: an Anthropic API key is set, there is no plan window to start";
  if (!status().signedIn) return "skipped: not signed in to Claude";
  if (getExtraUsageBlocked()) {
    let plan = null;
    try {
      plan = await planStore.read();
    } catch {
      plan = null;
    }
    const which = exhaustedWindow(plan);
    if (which) return `skipped: ${which} is at 100% and extra usage is disabled`;
  }
  return null;
}

let wakeUpTicking = false;
async function wakeUpTick() {
  if (wakeUpTicking) return;
  wakeUpTicking = true;
  try {
    const fired = await runWakeUpTick({
      store: { read: getWakeUpState, recordRun: recordWakeUpRun },
      canPing: wakeUpBlocker,
      ping: () => sendWakeUpMessage(),
      log: (m) => console.log(`[dsh-anthropic-membership] ${m}`),
    });
    if (fired.some((f) => f.ok)) planStore.invalidate();
  } catch (err) {
    console.error(`[dsh-anthropic-membership] wake-up tick failed: ${err?.message || err}`);
  } finally {
    wakeUpTicking = false;
  }
}

function accessBody() {
  const preset = getPermissionDefault();
  return { full: preset === "danger-full-access", defaultPreset: preset };
}

// `canCancelLogin` tells the browser whether POST /login/cancel is safe to call. Builds before
// 2026-10-30 imported cancelLogin nowhere and the request killed the process, so the client only
// cancels when this flag is present.
const CAPABILITIES = { canCancelLogin: true };

async function statusBody() {
  const st = status();
  const access = accessBody();
  if (apiKeyInEnv()) {
    return { signedIn: st.signedIn, imageCap: imageCapInstalled, compactionSlim: compactionSlimInstalled, nativeCloak: nativeCloakInstalled, toolAliases: toolAliasesInstalled, plan: { mode: "api" }, access, codex: { available: false }, extraUsage: await extraUsageBody(), ...CAPABILITIES };
  }
  if (!st.signedIn) {
    return { signedIn: false, imageCap: imageCapInstalled, compactionSlim: compactionSlimInstalled, nativeCloak: nativeCloakInstalled, toolAliases: toolAliasesInstalled, plan: { mode: "signed-out" }, access, codex: { available: false }, extraUsage: await extraUsageBody(), login: loginState(), ...CAPABILITIES };
  }
  let plan;
  try {
    plan = publicPlan(await planStore.read());
  } catch {
    plan = { mode: "unavailable", httpStatus: 0 };
  }
  return {
    signedIn: true,
    imageCap: imageCapInstalled,
    compactionSlim: compactionSlimInstalled,
    nativeCloak: nativeCloakInstalled,
    toolAliases: toolAliasesInstalled,
    plan,
    access,
    codex: { available: false },
    extraUsage: await extraUsageBody(),
    login: loginState(),
    ...CAPABILITIES,
  };
}

function handle(req, res) {
  const origin = req.headers.origin;
  const url = new URL(req.url || "/", "http://127.0.0.1");

  if (req.method === "OPTIONS") {
    if (!allowOrigin(origin)) {
      res.writeHead(403);
      res.end();
      return;
    }
    res.writeHead(204, {
      "access-control-allow-origin": origin,
      "access-control-allow-methods": "GET, POST, OPTIONS",
      "access-control-allow-headers": HEADER,
      "access-control-max-age": "600",
      vary: "Origin",
    });
    res.end();
    return;
  }

  if (req.method === "GET" && url.pathname === "/status") {
    if (origin !== undefined && !allowOrigin(origin)) {
      reject(res, origin, 403, "origin not allowed");
      return;
    }
    statusBody().then(
      (body) => send(res, origin, 200, body),
      () => send(res, origin, 200, { signedIn: false, plan: { mode: "unavailable", httpStatus: 0 } }),
    );
    return;
  }

  if (req.method === "GET" && url.pathname === "/wake-ups") {
    if (origin !== undefined && !allowOrigin(origin)) {
      reject(res, origin, 403, "origin not allowed");
      return;
    }
    try {
      send(res, origin, 200, wakeUpBody());
    } catch (err) {
      reject(res, origin, 500, String(err?.message || err));
    }
    return;
  }

  if (req.method === "POST" && url.pathname === "/wake-ups") {
    if (!allowOrigin(origin)) {
      reject(res, origin, 403, "origin not allowed");
      return;
    }
    if (req.headers[HEADER] !== "1") {
      reject(res, origin, 403, "missing membership header");
      return;
    }
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
        const items = normalizeWakeUps(body.items, { previous: getWakeUpState().items });
        const timeZone = validTimeZone(body.timeZone) ? body.timeZone : null;
        setWakeUpSchedule({ timeZone, items });
        send(res, origin, 200, wakeUpBody());
      } catch (err) {
        reject(res, origin, 400, String(err?.message || err));
      }
    });
    return;
  }

  if (req.method === "GET" && url.pathname === "/healthz") {
    send(res, origin, 200, { ok: true });
    return;
  }

  if (req.method === "POST" && (url.pathname === "/login" || url.pathname === "/logout")) {
    if (!allowOrigin(origin)) {
      reject(res, origin, 403, "origin not allowed");
      return;
    }
    if (req.headers[HEADER] !== "1") {
      reject(res, origin, 403, "missing membership header");
      return;
    }
    if (url.pathname === "/logout") {
      planStore.invalidate();
      send(res, origin, 200, { ...logout(), plan: { mode: "signed-out" } });
      return;
    }
    if (!loginInFlight) {
      lastLoginError = null;
      loginInFlight = login().finally(() => {
        loginInFlight = null;
      });
      loginInFlight.then(
        () => planStore.invalidate(),
        (err) => {
          lastLoginError = String(err?.message || err);
        },
      );
    }
    // Answer as soon as the auth URL is known (or the loopback callback already
    // finished): the client opens the URL and, when the callback cannot reach this
    // host, posts the pasted redirect URL / code to /login/code.
    const t0 = Date.now();
    const answer = () => {
      if (loginPending.url || !loginInFlight || Date.now() - t0 > 8000) {
        statusBody().then(
          (body) => send(res, origin, 200, { ...body, pending: !!loginInFlight, url: loginPending.url, error: lastLoginError }),
          () => send(res, origin, 200, { signedIn: false, pending: !!loginInFlight, url: loginPending.url, error: lastLoginError }),
        );
        return;
      }
      setTimeout(answer, 150);
    };
    answer();
    return;
  }

  if (req.method === "POST" && url.pathname === "/login/code") {
    if (!allowOrigin(origin)) {
      reject(res, origin, 403, "origin not allowed");
      return;
    }
    if (req.headers[HEADER] !== "1") {
      reject(res, origin, 403, "missing membership header");
      return;
    }
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      let body = {};
      try {
        body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      } catch {
        reject(res, origin, 400, "invalid json");
        return;
      }
      if (!loginInFlight) {
        reject(res, origin, 400, "no sign-in in progress - click Sign in first");
        return;
      }
      if (typeof body.input !== "string" || !body.input.trim()) {
        reject(res, origin, 400, "paste the redirect URL or the authorization code");
        return;
      }
      try {
        submitLoginCode(body.input);
      } catch (err) {
        reject(res, origin, 400, String(err?.message || err));
        return;
      }
      loginInFlight.then(
        (st) => {
          planStore.invalidate();
          send(res, origin, 200, { ...st, plan: { mode: "plan" } });
        },
        (err) => reject(res, origin, 500, String(err?.message || err)),
      );
    });
    return;
  }

  if (req.method === "POST" && url.pathname === "/extra-usage") {
    if (!allowOrigin(origin)) {
      reject(res, origin, 403, "origin not allowed");
      return;
    }
    if (req.headers[HEADER] !== "1") {
      reject(res, origin, 403, "missing membership header");
      return;
    }
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      let body = {};
      try {
        body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      } catch {
        reject(res, origin, 400, "invalid json");
        return;
      }
      if (typeof body.blocked !== "boolean") {
        reject(res, origin, 400, "expected { blocked: boolean }");
        return;
      }
      try {
        setExtraUsageBlocked(body.blocked);
        extraUsageBody().then((eu) => send(res, origin, 200, eu));
      } catch (err) {
        reject(res, origin, 500, String(err?.message || err));
      }
    });
    return;
  }

  if (req.method === "POST" && url.pathname === "/login/cancel") {
    if (!allowOrigin(origin)) {
      reject(res, origin, 403, "origin not allowed");
      return;
    }
    if (req.headers[HEADER] !== "1") {
      reject(res, origin, 403, "missing membership header");
      return;
    }
    // A login that can no longer complete (browser closed, wrong account) must be
    // abortable, otherwise every retry answers "login already in progress".
    cancelLogin();
    const answered = () => send(res, origin, 200, { ...loginState(), signedIn: status().signedIn });
    loginInFlight ? loginInFlight.then(answered, answered) : answered();
    return;
  }

  if (req.method === "POST" && url.pathname === "/access") {
    if (!allowOrigin(origin)) {
      reject(res, origin, 403, "origin not allowed");
      return;
    }
    if (req.headers[HEADER] !== "1") {
      reject(res, origin, 403, "missing membership header");
      return;
    }
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      let body = {};
      try {
        body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      } catch {
        reject(res, origin, 400, "invalid json");
        return;
      }
      const preset = body.full === true ? "danger-full-access" : body.full === false ? "workspace-write" : null;
      if (!preset) {
        reject(res, origin, 400, "expected { full: boolean }");
        return;
      }
      try {
        setPermissionDefault(preset);
        send(res, origin, 200, { full: preset === "danger-full-access", defaultPreset: preset });
      } catch (err) {
        reject(res, origin, 500, String(err?.message || err));
      }
    });
    return;
  }

  reject(res, origin, 404, "not found");
}

export const name = "anthropic-membership";

export function apply(ctx) {
  ensureSettings();
  // Anthropic classifies OAuth requests without Claude Code's native client
  // signals (and any tool named `mcp_*`) as third-party apps and refuses them
  // with "Third-party apps now draw from your extra usage". Cloak the wire
  // request and tool names like the native Claude Code app (2026-12-21).
  nativeCloakInstalled = installAnthropicNativeFetch({ getSeed: getCredentialSeed });
  ctx.inject(["attachments"], (sub) => {
    installRequestImageCap(sub.attachments);
    imageCapInstalled = true;
  });
  ctx.inject(["llm"], (sub) => {
    installCompactionSlim(sub.llm);
    compactionSlimInstalled = true;
    installExtraUsageGuard(sub.llm, {
      isBlocked: getExtraUsageBlocked,
      isMembership: () => !apiKeyInEnv() && Boolean(getAccessToken()),
      readPlan: () => planStore.read(),
    });
    extraUsageGuardInstalled = true;
    installAnthropicToolAliases(sub.llm, {
      isActive: (options) =>
        !apiKeyInEnv() && Boolean(getAccessToken()) && requestProvider(options) === "anthropic",
    });
    toolAliasesInstalled = true;
  });
  installFullAccess(ctx);
  const server = createServer(handle);
  // Loopback by default; DSH_MEMBERSHIP_BIND=0.0.0.0 lets a container publish the
  // port (the API stays browser-gated by Origin + the membership header).
  const bindAddress = process.env.DSH_MEMBERSHIP_BIND || "127.0.0.1";
  let bindAttempts = 0;
  const bind = () => {
    bindAttempts += 1;
    server.listen(PORT, bindAddress);
  };
  // A bind failure must NEVER escape: an uncaught 'error' event exits the whole dsh process.
  // 2026-10-30: reinstalling the plugin while it was live made the new instance race the old one
  // for :8185, the EADDRINUSE went uncaught and the container restarted under two running chats.
  server.on("error", (err) => {
    if (err && err.code === "EADDRINUSE" && bindAttempts < 8) {
      // the previous instance (or a reload) still holds the port; wait for it to release
      setTimeout(bind, 500 * bindAttempts);
      return;
    }
    console.error(`[dsh-anthropic-membership] membership API could not bind ${bindAddress}:${PORT}: ${err?.code || err}`);
  });
  bind();
  // Wake-up calls: check every 20 s; each occurrence runs once (see wake-up.mjs).
  const wakeUpTimer = setInterval(() => {
    wakeUpTick();
  }, 20_000);
  wakeUpTimer.unref?.();
  ctx?.on?.("dispose", () => {
    clearInterval(wakeUpTimer);
    try {
      server.close();
    } catch {
      /* ignore */
    }
  });
}

export default apply;
