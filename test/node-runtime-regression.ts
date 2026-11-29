/**
 * Regression: OpenChamber web runs OpenCode's server on Node, where the
 * proxy died with "Bun is not defined" (Bun.serve). The bundle, built the
 * way dist/index.js is, must serve health, auth, a streamed chat and cancel
 * the turn when the client disconnects, under Node.
 *
 * Run: bun test/node-runtime-regression.ts
 */
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const tmp = mkdtempSync(join(tmpdir(), "opencode-claude-node-"));
const src = resolve(import.meta.dir, "../src");
const entry = join(tmp, "entry.ts");
writeFileSync(
  entry,
  `export * from ${JSON.stringify(join(src, "proxy.ts"))};
export { setAuthStatusProbe } from ${JSON.stringify(join(src, "detect.ts"))};
export { PROXY_TOKEN_HEADER } from ${JSON.stringify(join(src, "constants.ts"))};`,
);
const built = await Bun.build({ entrypoints: [entry], outdir: tmp, target: "bun" });
assert.ok(built.success, built.logs.join("\n"));

const script = join(tmp, "check.mjs");
writeFileSync(
  script,
  `import assert from "node:assert/strict";
const m = await import(${JSON.stringify(join(tmp, "entry.js"))});
assert.equal(typeof globalThis.Bun, "undefined");
m.setAuthStatusProbe(async () => null);

let release;
let closed = 0;
m.setClaudeQueryStarter(async (params) => ({
  stream: (async function* () {
    yield { type: "system", subtype: "init", session_id: "node-sess" };
    yield { type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "hola" } } };
    if (JSON.stringify(params).includes("hang")) await new Promise((r) => { release = r; });
    yield { type: "result", is_error: false, usage: {} };
  })(),
  close: () => { closed++; release?.(); },
}));

const [a, b] = await Promise.all([m.startProxy(), m.startProxy()]);
assert.equal(a, b, "concurrent starts share one listener");
const base = m.getClaudeProxyBaseUrl();

const health = await fetch(base + "/health");
assert.equal(health.status, 200);
assert.equal((await health.json()).ok, true);

const chat = (content, signal) => fetch(base + "/chat/completions", {
  method: "POST",
  signal,
  headers: {
    "content-type": "application/json",
    [m.PROXY_TOKEN_HEADER]: m.getProxyAuthToken(),
    "x-opencode-claude-session": "node-" + content,
  },
  body: JSON.stringify({ model: "sonnet", stream: true, messages: [{ role: "user", content }] }),
});

const denied = await fetch(base + "/chat/completions", { method: "POST", body: "{}" });
assert.equal(denied.status, 401);

const streamed = await chat("hi");
assert.equal(streamed.status, 200);
assert.match(streamed.headers.get("content-type"), /text\\/event-stream/);
const text = await streamed.text();
assert.match(text, /"content":"hola"/);
assert.match(text, /data: \\[DONE\\]/);

const aborter = new AbortController();
const hanging = await chat("hang", aborter.signal);
const reader = hanging.body.getReader();
const decoder = new TextDecoder();
let seen = "";
while (!seen.includes("hola")) seen += decoder.decode((await reader.read()).value);
const before = closed;
aborter.abort();
const deadline = Date.now() + 5000;
while (closed === before && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
assert.ok(closed > before, "client disconnect closes the Claude turn");

await m.stopProxy();
console.log("node-ok");
process.exit(0);
`,
);

const proc = Bun.spawn(["node", script], {
  env: {
    ...process.env,
    XDG_DATA_HOME: tmp,
    OPENCODE_CLAUDE_RATE_LIMIT_STORE: join(tmp, "rate-limit.json"),
    OPENCODE_CLAUDE_STOP_GRACE_MS: "0",
  },
  stdout: "pipe",
  stderr: "pipe",
});
const [stdout, stderr, code] = await Promise.all([
  new Response(proc.stdout).text(),
  new Response(proc.stderr).text(),
  proc.exited,
]);
assert.equal(code, 0, `node run failed:\n${stdout}\n${stderr}`);
assert.match(stdout, /node-ok/);
console.log("node-runtime-regression: ok");
