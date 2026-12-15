/**
 * Regression: the V2 setup registers the claude-code provider against the
 * live proxy (catalog, limits, effort variants), the Claude CLI sign-in
 * integration, and per-request session/effort/directory/request-kind headers.
 *
 * Run: bun test/plugin-v2-regression.ts
 */
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

async function main() {
  const tmp = mkdtempSync(join(tmpdir(), "opencode-claude-v2-"));
  process.env.XDG_DATA_HOME = tmp;
  process.env.OPENCODE_CLAUDE_RATE_LIMIT_STORE = join(tmp, "rate-limit.json");
  // A signed-in CLI, so the first setup connects the provider on its behalf.
  const bin = join(tmp, "bin");
  mkdirSync(bin);
  writeFileSync(
    join(bin, "claude"),
    `#!/bin/sh
case "$1" in
  --version) echo "2.1.300 (Claude Code)" ;;
  auth) echo '{"loggedIn":true,"authMethod":"claude.ai"}' ;;
esac
`,
  );
  chmodSync(join(bin, "claude"), 0o755);
  process.env.PATH = `${bin}:${process.env.PATH ?? ""}`;

  const {
    DIRECTORY_HEADER,
    EFFORT_HEADER,
    PROVIDER_ID,
    PROXY_TOKEN_HEADER,
    REQUEST_KIND_HEADER,
    SESSION_HEADER,
    SYSTEM_PREPARED_HEADER,
  } = await import("../src/constants.ts");
  const { decodeClaudeModelSelection } = await import(
    "../src/model-selection.ts"
  );
  const { getClaudeModels, refreshClaudeModels } = await import("../src/models.ts");
  await refreshClaudeModels(async () => [
    { value: "sonnet", resolvedModel: "claude-sonnet-5-5", supportedEffortLevels: ["low", "high"] },
    { value: "haiku", resolvedModel: "claude-haiku-4-5-20251001", supportedEffortLevels: [] },
    { value: "claude-haiku-5-5", supportedEffortLevels: ["low", "high"] },
  ]);
  const { getClaudeProxyBaseUrl, getProxyAuthToken, getProxyPort } =
    await import("../src/proxy.ts");
  const plugin = (await import("../src/index.ts")).default;

  // One entrypoint serves both loaders: V2 reads id/setup, V1 calls server().
  assert.equal(plugin.id, "opencode-claude");
  assert.equal(typeof plugin.setup, "function");
  assert.equal(typeof plugin.server, "function");

  let added: { info: any; models: any[] } | null = null;
  let methodRegistration: any = null;
  let connected = (_input: { integrationID: string; methodID: string }) => {};
  const connectedCli = new Promise<{ integrationID: string; methodID: string }>((resolve) => {
    connected = resolve;
  });
  const hooks = new Map<string, (event: any) => Promise<void>>();
  const stopEvents: Array<{
    type: "session.execution.interrupted" | "session.execution.failed";
    data: { sessionID: string };
  }> = [];
  const subscriptions: AbortSignal[] = [];
  let wakeEvents: (() => void) | undefined;
  const emitStop = (event: typeof stopEvents[number]) => {
    stopEvents.push(event);
    wakeEvents?.();
  };

  const ctx = {
    location: { directory: "/work/project" },
    // `{ "package": …, "options": { "compactAt": 400000 } }` in opencode.json.
    options: { compactAt: 400_000 },
    event: {
      subscribe({ signal }: { signal: AbortSignal }) {
        subscriptions.push(signal);
        return (async function* () {
          while (!signal.aborted) {
            if (stopEvents.length === 0) {
              await new Promise<void>((resolve) => {
                wakeEvents = resolve;
                signal.addEventListener("abort", resolve, { once: true });
              });
            }
            if (signal.aborted) return;
            const event = stopEvents.shift();
            if (event) yield event;
          }
        })();
      },
    },
    provider: {
      async transform(callback: (editor: any) => void) {
        callback({
          add(input: any) {
            added = input;
          },
        });
        return { async dispose() {} };
      },
    },
    integration: {
      async transform(callback: (editor: any) => void) {
        callback({
          update(_id: string, update: (draft: any) => void) {
            const draft = { name: PROVIDER_ID };
            update(draft);
            assert.equal(draft.name, "Claude Code");
          },
          method: {
            update(input: any) {
              methodRegistration = input;
            },
          },
        });
        return { async dispose() {} };
      },
      connection: {
        async active(_id: string) {
          return undefined;
        },
      },
      oauth: {
        async connect(input: { integrationID: string; methodID: string }) {
          connected(input);
        },
      },
    },
    session: {
      async hook(name: string, callback: (event: any) => void, options?: { providerID?: string }) {
        if (name !== "model.request") assert.equal(options?.providerID, PROVIDER_ID, `${name} hook scoped to the provider`);
        hooks.set(name, callback);
        return { async dispose() {} };
      },
    },
    agent: {
      async get({ agentID }: { agentID: string }) {
        return { data: { system: agentID === "reviewer" ? "You are a strict reviewer." : undefined } };
      },
    },
  };

  const cleanup = await plugin.setup(ctx as never);
  try {
    const { getBridge, putBridge } = await import("../src/bridge-pool.ts");
    let stopped = () => {};
    const stoppedTurn = new Promise<void>((resolve) => { stopped = resolve; });
    const bridge = (sessionID: string, close: () => void) => ({
      id: sessionID,
      conversationKey: sessionID,
      handle: { stream: (async function* () {})(), close },
      pendingTools: new Map(),
      seenAssistantUsageIds: new Set<string>(),
      resume: async function* () {},
    });
    putBridge(bridge("sess-stopped", stopped));
    putBridge(bridge("sess-other", () => {}));
    emitStop({ type: "session.execution.interrupted", data: { sessionID: "sess-stopped" } });
    await stoppedTurn;
    assert.equal(getBridge("sess-stopped"), undefined);
    assert.ok(getBridge("sess-other"), "other session keeps its parked turn");
    let failed = () => {};
    const failedTurn = new Promise<void>((resolve) => { failed = resolve; });
    putBridge(bridge("sess-failed", failed));
    emitStop({ type: "session.execution.failed", data: { sessionID: "sess-failed" } });
    await failedTurn;
    assert.equal(getBridge("sess-failed"), undefined);
    assert.ok(getBridge("sess-other"));
    assert.ok(getProxyPort(), "proxy started by setup");
    assert.ok(added, "provider registered");
    assert.equal(added!.info.name, "Claude Code");
    assert.equal(added!.info.package, "@opencode/ai/providers/openai-compatible");
    assert.equal(added!.info.integrationID, PROVIDER_ID);
    assert.equal(added!.info.settings.baseURL, getClaudeProxyBaseUrl());
    // The proxy secret rides on both paths: the saved connection-marker
    // credential may replace the API key, never the dedicated header.
    const token = getProxyAuthToken();
    assert.match(token, /^[0-9a-f]{64}$/);
    assert.equal(added!.info.settings.apiKey, token);

    const models = added!.models;
    assert.equal(models.length, getClaudeModels().length);
    const sonnet = models.find((m) => m.id === "claude-sonnet-5-5");
    assert.ok(sonnet);
    assert.equal(sonnet.limit.context, 1_000_000);
    // compactAt: OpenCode compacts at the input limit minus its 15% reserve,
    // so the limit puts that point at the option; the window stays 1M.
    assert.equal(sonnet.limit.input, 470_588);
    assert.equal(Math.round(sonnet.limit.input * 0.85), 400_000);
    assert.equal(models.find((m) => m.limit.context === 200_000)?.limit.input, undefined, "smaller models are left alone");
    assert.equal(sonnet.limit.output, 128_000);
    // Titles run on Haiku 5 (Model.small looks up family "claude-haiku").
    for (const m of models) {
      assert.equal(m.family, m.id.startsWith("claude-haiku-5") ? "claude-haiku" : undefined, m.id);
    }
    assert.equal(models.find((m) => m.family === "claude-haiku")?.id, "claude-haiku-5-5", "4.5 is listed first");
    // Without the option no input limit: V2 keeps its own reserve, and an
    // input limit on top compacted 1M chats at 81%.
    const { compactionInputLimit, toModelInfo } = await import("../src/v2.ts");
    const oneM = getClaudeModels().find((m) => m.id === "claude-sonnet-5-5")!;
    assert.equal("input" in toModelInfo(oneM).limit, false);
    for (const bad of [undefined, "400000", 0, -1, Number.NaN, 2_000_000]) {
      assert.equal(compactionInputLimit(oneM, bad), undefined, String(bad));
    }
    assert.deepEqual(
      sonnet.capabilities.input,
      ["text", "image", "pdf"],
    );
    assert.deepEqual(
      sonnet.variants.map((v: { id: string }) => v.id),
      ["low", "high"],
    );
    assert.deepEqual(models.find((m) => m.id === "claude-haiku-4-5-20251001")?.variants, []);

    assert.ok(methodRegistration, "integration method registered");
    assert.equal(methodRegistration.integrationID, PROVIDER_ID);
    assert.equal(methodRegistration.method.type, "oauth");
    assert.equal(typeof methodRegistration.authorize, "function");
    assert.equal(typeof methodRegistration.refresh, "function");
    assert.deepEqual(
      await Promise.race([
        connectedCli,
        new Promise((resolve) => setTimeout(resolve, 15_000, "never connected")),
      ]),
      { integrationID: PROVIDER_ID, methodID: methodRegistration.method.id },
      "a signed-in CLI with no saved connection gets connected",
    );
    const { claimCliConnection } = await import("../src/v2.ts");
    assert.equal(claimCliConnection(), false, "setup holds the claim, so other copies skip");
    const lock = join(tmp, "opencode-claude", "cli-connection.lock");
    const stale = new Date(Date.now() - 11 * 60 * 1_000);
    utimesSync(lock, stale, stale);
    assert.equal(claimCliConnection(), true, "a stale claim can be taken again");
    assert.equal(claimCliConnection(), false);

    const onModelRequest = hooks.get("model.request");
    assert.ok(onModelRequest, "model.request hook registered");
    const event = {
      sessionID: "sess-v2",
      model: { providerID: PROVIDER_ID, id: "sonnet", variant: "high" },
      kind: "compaction",
      headers: {} as Record<string, string>,
    };
    await onModelRequest!(event);
    assert.equal(event.baseURL, getClaudeProxyBaseUrl());
    assert.deepEqual(decodeClaudeModelSelection(event.headers[EFFORT_HEADER]), {
      modelId: "sonnet",
      effort: "high",
    });
    assert.equal(event.headers[SESSION_HEADER], "sess-v2");
    assert.equal(decodeURIComponent(event.headers[DIRECTORY_HEADER]!), "/work/project");
    assert.equal(event.headers[PROXY_TOKEN_HEADER], token);
    assert.equal(event.headers[REQUEST_KIND_HEADER], "compaction");
    assert.equal(event.headers[SYSTEM_PREPARED_HEADER], "1");
    const title = { ...event, kind: "title", headers: {} as Record<string, string> };
    await onModelRequest!(title);
    assert.equal(SYSTEM_PREPARED_HEADER in title.headers, false, "titles keep the proxy's handling");

    // The system prompt is reduced by structure before OpenCode joins it.
    for (const name of ["context", "compaction", "generate"]) assert.ok(hooks.get(name), `${name} hook registered`);
    const sources = [
      { key: "core/instructions", text: "Instructions from: /repo/AGENTS.md\nRun tests sequentially." },
      { key: "core/date", text: "Today's date: Thu Oct 01 2026" },
      { key: "core/environment", text: "<env>\n  Working directory: /repo\n</env>" },
    ];
    const context = {
      agent: "reviewer",
      tools: { read: {} },
      system: [
        { type: "text", text: "You are an AI agent running in OpenCode." },
        { type: "text", text: "# Your Model\n- Name: Sonnet\n- Provider ID: claude-code\n- Model ID: sonnet" },
        { type: "text", text: sources.map((s) => s.text).join("\n\n"), metadata: { experimental: { instructions: sources } } },
      ],
    };
    await hooks.get("context")!(context);
    assert.equal(context.system.length, 1);
    assert.match(context.system[0]!.text, /# Agent role[\s\S]*strict reviewer[\s\S]*Run tests sequentially/);
    assert.doesNotMatch(context.system[0]!.text, /Your Model|Working directory|Today's date/);
    // Before 2.2.3 nothing is keyed: refuse rather than guess.
    await assert.rejects(
      hooks.get("context")!({ agent: "build", tools: {}, system: [{ type: "text", text: "You are OpenCode.\n<env>\n</env>" }] }),
      /OpenCode 2\.2\.3 or later/,
    );

    // A stateless generate call has no session: no header, not "undefined".
    const generate = { ...event, sessionID: undefined, kind: "generate", headers: {} as Record<string, string> };
    await onModelRequest!(generate as unknown as typeof event);
    assert.equal(SESSION_HEADER in generate.headers, false);

    // The token is what the live proxy demands: a V2 request shaped like the
    // host's (marker bearer + hook headers) is admitted, one without the
    // header is refused. The body has no user turn, so an admitted request
    // stops at validation (400) and never starts the Claude CLI.
    const url = `${getClaudeProxyBaseUrl()}/chat/completions`;
    const body = JSON.stringify({ model: "sonnet", messages: [] });
    const refused = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer managed-by-claude-code-cli",
      },
      body,
    });
    assert.equal(refused.status, 401);
    const admitted = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer managed-by-claude-code-cli",
        ...event.headers,
      },
      body,
    });
    assert.equal(admitted.status, 400, "authorized request reaches validation");

    const { setClaudeQueryStarter } = await import("../src/proxy.ts");
    setClaudeQueryStarter(async () => ({
      stream: (async function* () {
        yield {
          type: "system", subtype: "model_refusal_fallback",
          original_model: "claude-fable-5-1", fallback_model: "claude-opus-5-5",
          api_refusal_category: "bio",
        };
        yield { type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "answer" } } };
        yield { type: "result", is_error: false, usage: {} };
      })(),
      close: () => {},
    }));
    try {
      const fallback = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", [PROXY_TOKEN_HEADER]: token,
          [SESSION_HEADER]: "sess-fallback" },
        body: JSON.stringify({ model: "sonnet", stream: true,
          messages: [{ role: "user", content: "question" }] }),
      });
      assert.equal(fallback.status, 200);
      const text = await fallback.text();
      assert.match(text, /reasoning_content/);
      assert.match(text, /claude-fable-5-1 declined this request \(bio\); claude-opus-5-5 answered/);
    } finally {
      setClaudeQueryStarter(null);
    }

    // Other providers are untouched.
    const foreign = {
      sessionID: "s",
      model: { providerID: "openai", id: "gpt-5" },
      headers: {} as Record<string, string>,
    };
    await onModelRequest!(foreign);
    assert.deepEqual(foreign.headers, {});
    const otherCleanup = await plugin.setup(ctx as never);
    await (cleanup as () => Promise<void>)();
    assert.ok(getProxyPort(), "another location still holds the proxy");
    await onModelRequest!(event);
    assert.equal(event.baseURL, getClaudeProxyBaseUrl());
    await (otherCleanup as () => Promise<void>)();
    assert.ok(subscriptions.every((signal) => signal.aborted), "cleanup aborts event streams");
  } finally {
    await (cleanup as (() => Promise<void>) | undefined)?.();
  }
  assert.equal(getProxyPort(), null, "cleanup stops the proxy");
  console.log("ok — plugin V2 regression passed");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
