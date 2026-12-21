import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  aliasAnthropicToolNames,
  buildToolAliasMap,
  computeBuildHash,
  computeCch,
  createAnthropicNativeFetch,
  extractFirstUserMessageText,
  installAnthropicToolAliases,
  restoreToolNamesInChunk,
  xxHash64,
} from "./native-cloak.mjs";

// Vectors captured from Claude Code 2.1.353 (native app) traffic on 2026-12-21.
assert.equal(computeBuildHash("Reply only READY", "2.1.353"), "cbe");
assert.equal(xxHash64(Buffer.from("abc"), 0n).toString(16), "44bc2cf5ad770999");
const vector = JSON.stringify({
  model: "claude-haiku-5-5",
  messages: [{ role: "user", content: "hi" }],
  system: [
    {
      type: "text",
      text: "x-anthropic-billing-header: cc_version=2.1.353.cbe; cc_entrypoint=claude-vscode; cch=00000;",
    },
  ],
  max_tokens: 16,
  stream: true,
});
assert.equal(computeCch(vector), "f2396");

assert.equal(extractFirstUserMessageText({ messages: [{ role: "user", content: "hello" }] }), "hello");
assert.equal(
  extractFirstUserMessageText({
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: "<system-reminder>ctx</system-reminder>" },
          { type: "text", text: "Reply only READY" },
        ],
      },
    ],
  }),
  "Reply only READY",
);
assert.equal(extractFirstUserMessageText({ messages: [] }), "");

// mcp_* tool names are refused by Anthropic on OAuth; the native convention is mcp__*.
assert.deepEqual([...buildToolAliasMap(["mcp_oauth", "Bash"]).toWire], [["mcp_oauth", "mcp__oauth"]]);
assert.equal(buildToolAliasMap(["mcp_oauth", "Bash"]).toOriginal.get("mcp__oauth"), "mcp_oauth");
const collision = buildToolAliasMap(["mcp_oauth", "mcp__oauth"]);
assert.notEqual(collision.toWire.get("mcp_oauth"), "mcp__oauth");
assert.equal(collision.toOriginal.get(collision.toWire.get("mcp_oauth")), "mcp_oauth");
assert.equal(buildToolAliasMap(["mcp__server__tool", "Bash"]).toWire.size, 0);

const options = {
  provider: "anthropic",
  tools: [
    { name: "mcp_oauth", description: "oauth", parameters: { type: "object", properties: {} } },
    { name: "Bash", description: "bash", parameters: { type: "object", properties: {} } },
  ],
  messages: [
    {
      role: "assistant",
      content: [{ type: "tool-call", id: "c1", name: "mcp_oauth", arguments: "{}" }],
    },
    {
      role: "developer",
      content: [
        { type: "tool-addition", toolName: "mcp_oauth" },
        { type: "tool-removal", toolName: "mcp_oauth" },
      ],
    },
  ],
  toolHistory: {
    tools: [{ name: "mcp_oauth" }],
    updates: [{ messageId: "m1", additions: [{ name: "mcp_oauth" }] }],
  },
};
const aliased = aliasAnthropicToolNames(options);
assert.equal(aliased.options.tools[0].name, "mcp__oauth");
assert.equal(aliased.options.tools[1].name, "Bash");
assert.equal(aliased.options.messages[0].content[0].name, "mcp__oauth");
assert.equal(aliased.options.messages[1].content[0].toolName, "mcp__oauth");
assert.equal(aliased.options.messages[1].content[1].toolName, "mcp__oauth");
assert.equal(aliased.options.toolHistory.tools[0].name, "mcp__oauth");
assert.equal(aliased.options.toolHistory.updates[0].additions[0].name, "mcp__oauth");
assert.equal(options.tools[0].name, "mcp_oauth"); // input untouched
assert.equal(aliased.toOriginal.get("mcp__oauth"), "mcp_oauth");

assert.deepEqual(
  restoreToolNamesInChunk(
    { type: "tool-call-delta", index: 0, id: "c1", name: "mcp__oauth", argumentsDelta: "{" },
    aliased.toOriginal,
  ),
  { type: "tool-call-delta", index: 0, id: "c1", name: "mcp_oauth", argumentsDelta: "{" },
);
const blockEnd = restoreToolNamesInChunk(
  { type: "block-end", index: 0, block: { type: "tool-call", id: "c1", name: "mcp__oauth", arguments: "{}" } },
  aliased.toOriginal,
);
assert.equal(blockEnd.block.name, "mcp_oauth");
assert.equal(
  restoreToolNamesInChunk({ type: "text-delta", index: 1, text: "x" }, aliased.toOriginal).text,
  "x",
);

async function collect(stream) {
  const out = [];
  for await (const chunk of stream) out.push(chunk);
  return out;
}
let seenOptions;
const llm = {
  async *stream(opts) {
    seenOptions = opts;
    const name = opts.tools[0].name;
    yield { type: "tool-call-delta", index: 0, id: "c1", name, argumentsDelta: "{}" };
    yield { type: "block-end", index: 0, block: { type: "tool-call", id: "c1", name, arguments: "{}" } };
    yield { type: "text-delta", index: 1, text: "ok" };
  },
};
installAnthropicToolAliases(llm, { isActive: () => true });
const chunks = await collect(llm.stream(options));
assert.equal(seenOptions.tools[0].name, "mcp__oauth");
assert.equal(chunks[0].name, "mcp_oauth");
assert.equal(chunks[1].block.name, "mcp_oauth");
assert.equal(chunks[2].text, "ok");
installAnthropicToolAliases(llm, { isActive: () => false });
const passthrough = await collect(llm.stream({ ...options, tools: [options.tools[1]] }));
assert.equal(seenOptions.tools[0].name, "Bash");
assert.equal(passthrough[0].name, "Bash");

const sent = [];
async function fakeFetch(input, init) {
  sent.push({ input, init });
  return new Response("ok", { status: 200, headers: { "content-type": "text/plain" } });
}
const accountUuid = "94db6903-fc5a-4a5c-8931-5f47a1f6568f";
let profileCalls = 0;
const wrapped = createAnthropicNativeFetch(fakeFetch, {
  version: "2.1.353",
  entrypoint: "claude-vscode",
  getSeed: () => "refresh-token-seed",
  fetchAccountUuid: async () => {
    profileCalls++;
    return accountUuid;
  },
});

const dshBody = {
  model: "claude-opus-5-5",
  messages: [{ role: "user", content: "Reply only READY" }],
  system: [
    { type: "text", text: "You are Claude Code, Anthropic's official CLI for Claude." },
    { type: "text", text: "You are a coding agent." },
  ],
  tools: [{ name: "mcp__oauth", description: "d", input_schema: { type: "object" } }],
  max_tokens: 1,
  stream: true,
};
const resp = await wrapped("https://api.anthropic.com/v1/messages?beta=true", {
  method: "POST",
  headers: {
    authorization: "Bearer sk-ant-oat01-secret",
    "content-type": "application/json",
    "anthropic-beta": "oauth-2025-04-20,interleaved-thinking-2025-05-14",
  },
  body: JSON.stringify(dshBody),
});
assert.equal(resp.status, 200);
assert.equal(sent.length, 1);
const init = sent[0].init;
const headers = init.headers;
assert.equal(headers.get("user-agent"), "claude-cli/2.1.353 (external, claude-vscode)");
assert.equal(headers.get("x-app"), "cli");
assert.match(headers.get("x-claude-code-session-id"), /^[0-9a-f-]{36}$/);
assert.ok(headers.get("anthropic-beta").includes("claude-code-20250219"));
assert.equal(headers.get("content-length"), null);
assert.notEqual(init.body, JSON.stringify(dshBody));
const body = JSON.parse(init.body);
assert.equal(body.stream, true);
assert.equal(body.max_tokens, 1);
const billing = body.system[0].text;
assert.match(
  billing,
  /^x-anthropic-billing-header: cc_version=2\.1\.353\.[0-9a-f]{3}; cc_entrypoint=claude-vscode; cch=[0-9a-f]{5};$/,
);
assert.equal(body.system[1].text, "You are Claude Code, Anthropic's official CLI for Claude.");
assert.equal(body.system[2].text, "You are a coding agent.");
assert.equal(body.system.filter((b) => b.text.startsWith("x-anthropic-billing-header:")).length, 1);
const cch = billing.match(/cch=([0-9a-f]{5});/)[1];
const placeholder = init.body.replace(billing, billing.replace(/cch=[0-9a-f]{5};/, "cch=00000;"));
assert.equal(computeCch(placeholder), cch);
const user = JSON.parse(body.metadata.user_id);
assert.equal(user.device_id, createHash("sha256").update("claude-device:refresh-token-seed").digest("hex"));
assert.equal(user.account_uuid, accountUuid);
assert.equal(user.session_id, headers.get("x-claude-code-session-id"));
assert.equal(profileCalls, 1);

// A second request reuses the cached account uuid.
await wrapped("https://api.anthropic.com/v1/messages", {
  method: "POST",
  headers: { authorization: "Bearer sk-ant-oat01-secret", "content-type": "application/json" },
  body: JSON.stringify(dshBody),
});
assert.equal(sent.length, 2);
assert.equal(profileCalls, 1);

// System string + missing identity prompt: identity is inserted after the billing block.
sent.length = 0;
await wrapped("https://api.anthropic.com/v1/messages", {
  method: "POST",
  headers: { authorization: "Bearer sk-ant-oat01-secret", "content-type": "application/json" },
  body: JSON.stringify({ model: "claude-opus-5-5", messages: [{ role: "user", content: "hi" }], system: "my system", max_tokens: 1 }),
});
const body2 = JSON.parse(sent[0].init.body);
assert.equal(body2.system[0].text.startsWith("x-anthropic-billing-header:"), true);
assert.equal(body2.system[1].text, "You are Claude Code, Anthropic's official CLI for Claude.");
assert.equal(body2.system[2].text, "my system");

// API key auth, other hosts and other paths pass through untouched.
sent.length = 0;
const apiKeyInit = {
  method: "POST",
  headers: { authorization: "Bearer sk-ant-api03-key", "content-type": "application/json" },
  body: JSON.stringify(dshBody),
};
await wrapped("https://api.anthropic.com/v1/messages", apiKeyInit);
assert.equal(sent[0].init, apiKeyInit);
const otherUrlInit = {
  method: "POST",
  headers: { authorization: "Bearer sk-ant-oat01-secret", "content-type": "application/json" },
  body: JSON.stringify(dshBody),
};
await wrapped("https://example.test/v1/messages", otherUrlInit);
assert.equal(sent[1].init, otherUrlInit);
await wrapped("https://api.anthropic.com/api/oauth/usage", otherUrlInit);
assert.equal(sent[2].init, otherUrlInit);
await wrapped("https://api.anthropic.com/v1/models", otherUrlInit);
assert.equal(sent[3].init, otherUrlInit);

console.log("native-cloak ok");
