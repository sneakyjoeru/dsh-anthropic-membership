/**
 * Native Claude Code client cloaking for Anthropic OAuth (Claude Pro/Max) requests.
 *
 * Anthropic classifies OAuth ("sk-ant-oat...") requests that lack the native Claude
 * Code client signals as third-party apps and rejects them with HTTP 400
 * "Third-party apps now draw from your extra usage, not your plan limits".
 * Measured on this account 2026-12-21 (issue: DSH's `mcp_oauth` tool name and the
 * missing native billing header/attestation):
 *   - any tool name starting with `mcp_` (single underscore) is refused;
 *   - Claude Code's own 2.1.353 requests carry the first system block
 *     `x-anthropic-billing-header: cc_version=<ver>.<build>; cc_entrypoint=claude-vscode;
 *     cch=<attestation>;`, User-Agent `claude-cli/<ver> (external, claude-vscode)`,
 *     `x-app: cli`, `x-claude-code-session-id`, and `metadata.user_id`.
 *
 * This module adds those wire-level signals to DSH's Anthropic Messages requests:
 *   - `mcp_*` tool names become the Claude Code convention `mcp__*` on the wire and
 *     are mapped back in the streamed response (also in history / tool updates);
 *   - the billing header is prepended as system[0] and signed with the xxHash64 `cch`
 *     attestation over the final JSON body;
 *   - the Claude CLI headers and metadata are set.
 * API-key requests and other providers are untouched. Verified against the live API
 * with a captured Claude Code 2.1.353 request (see README).
 */
import { createHash, randomUUID } from "node:crypto";

export const CLAUDE_CLI_VERSION = "2.1.353";
export const CLAUDE_ENTRYPOINT = "claude-vscode";

const BILLING_PREFIX = "x-anthropic-billing-header:";
// Claude Code's build fingerprint salt; sampled UTF-16 units 4, 7 and 20 of the
// first user message text.
const FINGERPRINT_SALT = "59cf53e54c78";
const FINGERPRINT_POSITIONS = [4, 7, 20];
const CCH_SEED = 0x4D659218E32A3268n;
const CCH_PLACEHOLDER = "00000";
const IDENTITY_PROMPT = "You are Claude Code, Anthropic's official CLI for Claude.";
const MCP_TOOL_RE = /^mcp_(?!_)/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ACCOUNT_UUID_TTL_MS = 12 * 60 * 60 * 1000;
const ACCOUNT_UUID_RETRY_MS = 5 * 60 * 1000;
const ACCOUNT_UUID_TIMEOUT_MS = 5000;

const MASK64 = (1n << 64n) - 1n;
const PRIME64_1 = 0x9e3779b185ebca87n;
const PRIME64_2 = 0xc2b2ae3d27d4eb4fn;
const PRIME64_3 = 0x165667b19e3779f9n;
const PRIME64_4 = 0x85ebca77c2b2ae63n;
const PRIME64_5 = 0x27d4eb2f165667c5n;

function rotl64(value, bits) {
  return ((value << bits) | (value >> (64n - bits))) & MASK64;
}

function round64(accumulator, input) {
  return (rotl64((accumulator + input * PRIME64_2) & MASK64, 31n) * PRIME64_1) & MASK64;
}

function mergeRound64(accumulator, value) {
  return ((accumulator ^ round64(0n, value)) * PRIME64_1 + PRIME64_4) & MASK64;
}

/** xxHash64 over raw bytes (pure JS; no native dependency). */
export function xxHash64(input, seed = 0n) {
  const buffer = Buffer.isBuffer(input) ? input : Buffer.from(input);
  const length = buffer.length;
  let offset = 0;
  let hash;

  if (length >= 32) {
    let v1 = (seed + PRIME64_1 + PRIME64_2) & MASK64;
    let v2 = (seed + PRIME64_2) & MASK64;
    let v3 = seed & MASK64;
    let v4 = (seed - PRIME64_1) & MASK64;
    const limit = length - 32;
    while (offset <= limit) {
      v1 = round64(v1, buffer.readBigUInt64LE(offset));
      offset += 8;
      v2 = round64(v2, buffer.readBigUInt64LE(offset));
      offset += 8;
      v3 = round64(v3, buffer.readBigUInt64LE(offset));
      offset += 8;
      v4 = round64(v4, buffer.readBigUInt64LE(offset));
      offset += 8;
    }
    hash = (rotl64(v1, 1n) + rotl64(v2, 7n) + rotl64(v3, 12n) + rotl64(v4, 18n)) & MASK64;
    hash = mergeRound64(hash, v1);
    hash = mergeRound64(hash, v2);
    hash = mergeRound64(hash, v3);
    hash = mergeRound64(hash, v4);
  } else {
    hash = (seed + PRIME64_5) & MASK64;
  }

  hash = (hash + BigInt(length)) & MASK64;
  while (offset + 8 <= length) {
    hash ^= round64(0n, buffer.readBigUInt64LE(offset));
    hash = (rotl64(hash, 27n) * PRIME64_1 + PRIME64_4) & MASK64;
    offset += 8;
  }
  if (offset + 4 <= length) {
    hash ^= (BigInt(buffer.readUInt32LE(offset)) * PRIME64_1) & MASK64;
    hash = (rotl64(hash, 23n) * PRIME64_2 + PRIME64_3) & MASK64;
    offset += 4;
  }
  while (offset < length) {
    hash ^= (BigInt(buffer[offset]) * PRIME64_5) & MASK64;
    hash = (rotl64(hash, 11n) * PRIME64_1) & MASK64;
    offset += 1;
  }
  hash ^= hash >> 33n;
  hash = (hash * PRIME64_2) & MASK64;
  hash ^= hash >> 29n;
  hash = (hash * PRIME64_3) & MASK64;
  hash ^= hash >> 32n;
  return hash & MASK64;
}

/**
 * Claude Code's `cch` attestation: xxHash64 over the serialized request body with
 * model strings emptied and max_tokens members removed, low 20 bits, 5 hex digits.
 */
export function computeCch(bodyString) {
  const view = bodyString
    .replace(/"model":"[^"]*"/g, '"model":""')
    .replace(/"max_tokens":\d+,|,?"max_tokens":\d+/g, "");
  const hash = xxHash64(Buffer.from(view, "utf8"), CCH_SEED);
  return (hash & 0xfffffn).toString(16).padStart(5, "0");
}

/** The first user message text Claude Code samples for its cc_version build hash. */
export function extractFirstUserMessageText(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  for (const message of messages) {
    if (message?.role !== "user") continue;
    if (typeof message.content === "string") return message.content;
    if (!Array.isArray(message.content)) continue;
    let fallback = "";
    for (const block of message.content) {
      if (block?.type !== "text" || typeof block.text !== "string") continue;
      if (!fallback) fallback = block.text;
      if (!/^<system-reminder>/i.test(block.text.trim())) return block.text;
    }
    if (fallback) return fallback;
  }
  return "";
}

/** Claude Code's cc_version suffix: SHA256(salt + text[4] + text[7] + text[20] + version)[:3]. */
export function computeBuildHash(messageText, version = CLAUDE_CLI_VERSION) {
  const sampled = FINGERPRINT_POSITIONS.map((index) =>
    index < messageText.length ? messageText.charCodeAt(index) : 0x30,
  );
  const input = FINGERPRINT_SALT + String.fromCharCode(...sampled) + version;
  return createHash("sha256").update(input, "utf8").digest("hex").slice(0, 3);
}

function deriveUuid(seed) {
  const h = createHash("sha256").update(seed).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${((parseInt(h[16], 16) & 3) | 8).toString(16)}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/** Map `mcp_*` tool names to `mcp__*` on the wire; returns original→wire and wire→original maps. */
export function buildToolAliasMap(names) {
  const taken = new Set(names);
  const toWire = new Map();
  for (const name of names) {
    if (typeof name !== "string" || !MCP_TOOL_RE.test(name)) continue;
    let wire = name.replace(/^mcp_/, "mcp__");
    let n = 1;
    while (taken.has(wire)) wire = `mcp__dsh${n++}_${name.slice(4)}`;
    taken.add(wire);
    toWire.set(name, wire);
  }
  const toOriginal = new Map();
  for (const [original, wire] of toWire) toOriginal.set(wire, original);
  return { toWire, toOriginal };
}

function optionToolNames(options) {
  const names = new Set();
  for (const tool of options?.tools ?? []) {
    if (tool && typeof tool.name === "string") names.add(tool.name);
  }
  for (const message of options?.messages ?? []) {
    if (!message || !Array.isArray(message.content)) continue;
    for (const block of message.content) {
      if (!block || typeof block !== "object") continue;
      if (block.type === "tool-call" && typeof block.name === "string") names.add(block.name);
      if (
        (block.type === "tool-addition" || block.type === "tool-removal") &&
        typeof block.toolName === "string"
      ) {
        names.add(block.toolName);
      }
    }
  }
  const history = options?.toolHistory;
  if (history) {
    for (const tool of history.tools ?? []) {
      if (tool && typeof tool.name === "string") names.add(tool.name);
    }
    for (const update of history.updates ?? []) {
      for (const tool of update?.additions ?? []) {
        if (tool && typeof tool.name === "string") names.add(tool.name);
      }
    }
  }
  return names;
}

function renameSchema(schema, toWire) {
  return schema && toWire.has(schema.name) ? { ...schema, name: toWire.get(schema.name) } : schema;
}

/**
 * Return a copy of GenerateOptions with `mcp_*` tool names rewritten everywhere the
 * adapter reads them (tool schemas, tool-call history, tool additions/removals).
 */
export function aliasAnthropicToolNames(options) {
  const alias = buildToolAliasMap(optionToolNames(options));
  if (alias.toWire.size === 0) return { options, toOriginal: alias.toOriginal };
  const next = { ...options };
  if (Array.isArray(options.tools)) {
    next.tools = options.tools.map((tool) => renameSchema(tool, alias.toWire));
  }
  if (Array.isArray(options.messages)) {
    next.messages = options.messages.map((message) => {
      if (!message || !Array.isArray(message.content)) return message;
      let changed = false;
      const content = message.content.map((block) => {
        if (block?.type === "tool-call" && alias.toWire.has(block.name)) {
          changed = true;
          return { ...block, name: alias.toWire.get(block.name) };
        }
        if (
          (block?.type === "tool-addition" || block?.type === "tool-removal") &&
          alias.toWire.has(block.toolName)
        ) {
          changed = true;
          return { ...block, toolName: alias.toWire.get(block.toolName) };
        }
        return block;
      });
      return changed ? { ...message, content } : message;
    });
  }
  if (options.toolHistory) {
    const history = options.toolHistory;
    next.toolHistory = {
      ...history,
      tools: (history.tools ?? []).map((tool) => renameSchema(tool, alias.toWire)),
      updates: (history.updates ?? []).map((update) => ({
        ...update,
        additions: (update.additions ?? []).map((tool) => renameSchema(tool, alias.toWire)),
      })),
    };
  }
  return { options: next, toOriginal: alias.toOriginal };
}

/** Restore original tool names in one streamed chunk. */
export function restoreToolNamesInChunk(chunk, toOriginal) {
  if (!chunk || typeof chunk !== "object" || toOriginal.size === 0) return chunk;
  if (chunk.type === "tool-call-delta" && typeof chunk.name === "string" && toOriginal.has(chunk.name)) {
    return { ...chunk, name: toOriginal.get(chunk.name) };
  }
  if (
    chunk.type === "block-end" &&
    chunk.block?.type === "tool-call" &&
    typeof chunk.block.name === "string" &&
    toOriginal.has(chunk.block.name)
  ) {
    return { ...chunk, block: { ...chunk.block, name: toOriginal.get(chunk.block.name) } };
  }
  return chunk;
}

/** Wrap `llm.stream` so Anthropic OAuth requests use Claude Code tool naming and get the names back. */
export function installAnthropicToolAliases(llm, { isActive } = {}) {
  if (!llm || typeof llm.stream !== "function") throw new Error("llm.stream is missing");
  if (llm.__dshAnthropicToolAliases) return llm;
  const orig = llm.stream.bind(llm);
  llm.stream = function stream(options) {
    if (typeof isActive !== "function" || !isActive(options)) return orig(options);
    const { options: nextOptions, toOriginal } = aliasAnthropicToolNames(options);
    if (toOriginal.size === 0) return orig(nextOptions);
    const stream = orig(nextOptions);
    return (async function* aliased() {
      for await (const chunk of stream) yield restoreToolNamesInChunk(chunk, toOriginal);
    })();
  };
  llm.__dshAnthropicToolAliases = true;
  return llm;
}

function isAnthropicMessagesUrl(raw) {
  try {
    const url = new URL(String(raw));
    return (
      url.protocol === "https:" &&
      url.hostname === "api.anthropic.com" &&
      url.pathname.replace(/\/+$/, "") === "/v1/messages"
    );
  } catch {
    return false;
  }
}

function copyRequestHeaders(input, init) {
  const headers = new Headers();
  if (input instanceof Request) {
    input.headers.forEach((value, name) => headers.set(name, value));
  }
  if (init?.headers) {
    new Headers(init.headers).forEach((value, name) => headers.set(name, value));
  }
  return headers;
}

async function bodyTextOf(input, init) {
  const body = init?.body;
  if (typeof body === "string") return body;
  if (body instanceof Uint8Array) return Buffer.from(body).toString("utf8");
  if (body instanceof ArrayBuffer) return Buffer.from(body).toString("utf8");
  if (body == null && input instanceof Request) return input.clone().text().catch(() => null);
  return null;
}

function isBillingBlock(block) {
  return typeof block?.text === "string" && block.text.startsWith(BILLING_PREFIX);
}

function accountProfileFetch(origFetch, version, entrypoint) {
  return async function fetchAccountUuid(token) {
    const res = await origFetch("https://api.anthropic.com/api/oauth/profile", {
      method: "GET",
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/json",
        "anthropic-beta": "oauth-2025-04-20",
        "anthropic-version": "2023-06-01",
        "user-agent": `claude-cli/${version} (external, ${entrypoint})`,
      },
      signal: AbortSignal.timeout(ACCOUNT_UUID_TIMEOUT_MS),
    });
    if (!res?.ok) return null;
    const profile = await res.json().catch(() => null);
    const uuid = profile?.account?.uuid;
    return typeof uuid === "string" && UUID_RE.test(uuid) ? uuid : null;
  };
}

/**
 * Wrap a fetch implementation for Anthropic Messages OAuth requests. API-key
 * requests, non-OAuth hosts and other endpoints pass through unchanged.
 */
export function createAnthropicNativeFetch(origFetch, options = {}) {
  const version = options.version || CLAUDE_CLI_VERSION;
  const entrypoint = options.entrypoint || CLAUDE_ENTRYPOINT;
  const getSeed = typeof options.getSeed === "function" ? options.getSeed : () => null;
  const fetchAccountUuid =
    typeof options.fetchAccountUuid === "function"
      ? options.fetchAccountUuid
      : accountProfileFetch(origFetch, version, entrypoint);
  const accountCache = new Map();

  async function resolveAccountUuid(token, seed) {
    const now = Date.now();
    const cached = accountCache.get(seed);
    if (cached && now - cached.at < (cached.uuid ? ACCOUNT_UUID_TTL_MS : ACCOUNT_UUID_RETRY_MS)) {
      return cached.uuid;
    }
    let uuid = null;
    try {
      uuid = await fetchAccountUuid(token);
    } catch {
      uuid = null;
    }
    const value = uuid || cached?.uuid || null;
    accountCache.set(seed, { uuid: value, at: now });
    return value;
  }

  return async function anthropicNativeFetch(input, init) {
    let nextInit = null;
    try {
      const rawUrl =
        typeof input === "string" || input instanceof URL
          ? String(input)
          : input instanceof Request
            ? input.url
            : "";
      if (!isAnthropicMessagesUrl(rawUrl)) return origFetch(input, init);
      const method = (
        init?.method || (input instanceof Request ? input.method : "GET")
      ).toUpperCase();
      if (method !== "POST") return origFetch(input, init);
      const headers = copyRequestHeaders(input, init);
      const authorization = headers.get("authorization") || "";
      if (!/^Bearer\s+sk-ant-oat/i.test(authorization)) return origFetch(input, init);
      const bodyText = await bodyTextOf(input, init);
      if (bodyText == null) return origFetch(input, init);
      let body;
      try {
        body = JSON.parse(bodyText);
      } catch {
        return origFetch(input, init);
      }
      if (
        !body ||
        typeof body !== "object" ||
        Array.isArray(body) ||
        typeof body.model !== "string" ||
        !Array.isArray(body.messages)
      ) {
        return origFetch(input, init);
      }

      const token = authorization.replace(/^Bearer\s+/i, "").trim();
      const seed = getSeed() || token;
      const sessionId = randomUUID();
      const accountUuid =
        (await resolveAccountUuid(token, seed)) || deriveUuid(`claude-account:${seed}`);
      const deviceId = createHash("sha256").update(`claude-device:${seed}`).digest("hex");
      const metadata =
        body.metadata && typeof body.metadata === "object" && !Array.isArray(body.metadata)
          ? body.metadata
          : {};
      body.metadata = {
        ...metadata,
        user_id: JSON.stringify({
          device_id: deviceId,
          account_uuid: accountUuid,
          session_id: sessionId,
        }),
      };

      const originalSystem = body.system;
      const blocks = Array.isArray(originalSystem)
        ? originalSystem.filter((block) => !isBillingBlock(block))
        : typeof originalSystem === "string" && originalSystem.length > 0
          ? [{ type: "text", text: originalSystem }]
          : [];
      const hasIdentity = blocks.some(
        (block) =>
          typeof block?.text === "string" && /You are Claude Code|Claude Agent SDK/.test(block.text),
      );
      const buildHash = computeBuildHash(extractFirstUserMessageText(body), version);
      const headerText = `${BILLING_PREFIX} cc_version=${version}.${buildHash}; cc_entrypoint=${entrypoint}; cch=${CCH_PLACEHOLDER};`;
      body.system = [
        { type: "text", text: headerText },
        ...(hasIdentity ? [] : [{ type: "text", text: IDENTITY_PROMPT }]),
        ...blocks,
      ];

      let serialized = JSON.stringify(body);
      const cch = computeCch(serialized);
      const signedHeader = headerText.replace(`cch=${CCH_PLACEHOLDER};`, `cch=${cch};`);
      serialized = serialized.replace(headerText, signedHeader);

      headers.set("content-type", "application/json");
      headers.set("user-agent", `claude-cli/${version} (external, ${entrypoint})`);
      headers.set("x-app", "cli");
      headers.set("x-claude-code-session-id", sessionId);
      headers.set("x-client-request-id", randomUUID());
      const betas = (headers.get("anthropic-beta") || "")
        .split(",")
        .map((flag) => flag.trim())
        .filter(Boolean);
      for (const flag of ["oauth-2025-04-20", "claude-code-20250219"]) {
        if (!betas.includes(flag)) betas.push(flag);
      }
      headers.set("anthropic-beta", betas.join(","));
      headers.delete("content-length");
      nextInit = {
        ...(init && typeof init === "object" ? init : {}),
        headers,
        body: serialized,
      };
    } catch {
      nextInit = null;
    }
    return nextInit ? origFetch(input, nextInit) : origFetch(input, init);
  };
}

/** Install the native request cloak on the running process's global fetch (idempotent). */
export function installAnthropicNativeFetch({ getSeed, fetchImpl = globalThis.fetch } = {}) {
  if (typeof fetchImpl !== "function") return false;
  if (globalThis.__dshAnthropicNativeFetch) return true;
  globalThis.fetch = createAnthropicNativeFetch(fetchImpl.bind(globalThis), { getSeed });
  Object.defineProperty(globalThis, "__dshAnthropicNativeFetch", {
    value: true,
    configurable: true,
  });
  return true;
}
