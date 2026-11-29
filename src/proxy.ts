/**
 * Local OpenAI-compatible proxy → Claude Agent SDK.
 *
 * Accepts POST /v1/chat/completions, runs Claude Code via the Agent SDK
 * (OpenChamber harness approach), streams OpenAI-format SSE.
 *
 * Tool calls from OpenCode are exposed as an in-process MCP server. When Claude
 * invokes one, the stream parks (Cursor bridge-pool pattern) and returns
 * tool_calls; the follow-up request with tool results resumes the turn.
 */
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import {
  chmodSync,
  linkSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import {
  bridgeRuntime,
  clearAllBridges,
  findBridgeByConversation,
  findBridgeByPendingTool,
  putBridge,
  stopBridge,
  stopConversationBridges,
  type ParkedBridge,
  type ParkedToolCall,
} from "./bridge-pool.js";
import { buildClaudeCodeChildEnv } from "./auth-env.js";
import {
  classifyClaudeFailure,
  failureCodeFor,
  failureHintFor,
  failureStatusFor,
  failureTypeFor,
  metaFailureText,
  overloadedResultText,
  rateLimitResponse,
  resultErrorText,
  thrownErrorText,
} from "./failure.js";
import {
  decodeClaudeModelSelection,
  EFFORT_HEADER,
} from "./model-selection.js";
import { FAST_MODEL_SUFFIX, getClaudeModels, resolveClaudeModelId } from "./models.js";
import { collectSteeringText, withSteering } from "./steering.js";
import { turnSystemPrompt, type ClaudeCodePreset } from "./system-context.js";
import {
  bridgedToolAliases,
  bridgedToolName,
  buildOpenCodeMcpServer,
  openCodeToolNames,
  type OpenAITool,
} from "./tool-bridge.js";
import { TurnRunner } from "./turn-runner.js";
import {
  DIRECTORY_HEADER,
  PROXY_TOKEN_HEADER,
  REQUEST_KIND_HEADER,
  SESSION_HEADER,
  SYSTEM_PREPARED_HEADER,
  type ClaudeEffort,
} from "./constants.js";
import { forkClaudeSession, startClaudeQuery, withGracefulStop } from "./query.js";
import {
  clearForeignSessionId,
  conversationKeyFromMessages,
  findClaudeSessionFile,
  getForeignSessionId,
  getSessionBinding,
  getSessionTurns,
  historyFingerprint,
  lastChainEntryUuid,
  matchTurnHistory,
  nonSystemMessages,
  setForeignSessionId,
  setHistoryFingerprint,
  recordTurnStart,
  rewindSessionTurns,
  sessionChainAfterLeaf,
  sessionFileHasEntry,
  userHistoryBoundary,
} from "./session-store.js";
import { subscriptionRefusal } from "./detect.js";
import { log } from "./log.js";
import {
  getRateLimitSnapshot,
  maybeRateLimitNote,
  normalizeClaudeErrorText,
  rateLimitGate,
  recordRateLimitErrorText,
  recordRateLimitInfo,
  formatResetCountdown,
} from "./rate-limit.js";
import {
  buildConversationTranscript,
  extractTextContent,
  decodeToolMessageContent,
  isPromotedToolMedia,
  latestUserPrompt,
  openaiContentToAnthropicBlocks,
  openaiToolResultToMcpContent,
  priorMessagesOf,
  historyAfterUserCount,
  promptAsStream,
  createTurnInput,
  userHistoryFingerprints,
  withoutSystemReminders,
  SYNTHETIC_TOOL_MEDIA_PROMPT,
  withConversationContext,
  type AnthropicContentBlock,
  type McpToolResultContent,
  type SdkUserPrompt,
} from "./prompt.js";
import {
  detectMetaRequestKind,
  latestUserMessage,
  requestKeyNamespace,
  titlePrompt,
} from "./request-kind.js";
import {
  formatCompactNote,
  TurnUsage,
  usageFromAssistantEvent,
  usageFromSdkResult,
  usageFromSdkTurnResult,
  usageFromStreamEvent,
  type OpenAIUsage,
  type StreamUsageEvent,
} from "./usage.js";

const SHARED_PROXY_HEALTH_TIMEOUT_MS = 750;

const gateChecked = new Set<string>();

/** OPENCODE_CLAUDE_HOST_TRANSCRIPT=0 disables host-history divergence detection. */
function hostTranscriptWatchEnabled(): boolean {
  const raw = (process.env.OPENCODE_CLAUDE_HOST_TRANSCRIPT ?? "")
    .trim()
    .toLowerCase();
  return !["0", "false", "off", "no"].includes(raw);
}

/**
 * Bun.serve defaults to 10s and RSTs idle sockets. OpenCode maps that to a
 * retryable "Connection reset by server". This proxy holds the HTTP response
 * until the Claude turn proves alive, and SSE can pause during thinking —
 * both exceed 10s easily. 0 disables the timer (same as OpenCode's adapter).
 */
export const PROXY_IDLE_TIMEOUT_SECONDS = 0;
export const SSE_HEARTBEAT_MS = 5_000;

/**
 * Optional pinned port via OPENCODE_CLAUDE_PROXY_PORT.
 * Default is `0` — Bun binds an ephemeral free port; the live URL is then
 * published through the config hook so OpenCode always hits the
 * process that owns the listener (no static 8787 requirement).
 */
const REQUESTED_PROXY_PORT: number = (() => {
  const raw = process.env.OPENCODE_CLAUDE_PROXY_PORT;
  const parsed = raw ? Number(raw) : NaN;
  return Number.isInteger(parsed) && parsed >= 0 && parsed < 65536
    ? parsed
    : 0;
})();

const SSE_HEADERS = {
  "Content-Type": "text/event-stream",
  "Cache-Control": "no-cache",
  Connection: "keep-alive",
} as const;

type OpenAIMessage = {
  role?: string;
  content?: unknown;
  tool_calls?: Array<{
    id?: string;
    type?: string;
    function?: { name?: string; arguments?: string };
  }>;
  tool_call_id?: string;
  name?: string;
};

type ChatCompletionRequest = {
  model?: string;
  messages?: OpenAIMessage[];
  tools?: OpenAITool[];
  stream?: boolean;
  temperature?: number;
};

type ProxyListener = { port?: number; stop(closeActiveConnections?: boolean): void };

let server: ProxyListener | null = null;
let proxyPort: number | null = null;

/** Injectable for smoke tests — production path always uses startClaudeQuery. */
let queryStarter: typeof startClaudeQuery = startClaudeQuery;

export function setClaudeQueryStarter(
  starter: typeof startClaudeQuery | null,
): void {
  queryStarter = starter ?? startClaudeQuery;
}

/** Injectable for tests — production path always uses forkClaudeSession. */
let sessionForker: typeof forkClaudeSession = forkClaudeSession;

export function setClaudeSessionForker(forker: typeof forkClaudeSession | null): void {
  sessionForker = forker ?? forkClaudeSession;
}

export function getClaudeProxyBaseUrl(): string {
  const port = proxyPort ?? (REQUESTED_PROXY_PORT > 0 ? REQUESTED_PROXY_PORT : null);
  if (!port) {
    throw new Error(
      "Claude proxy is not listening yet — call startProxy() before getClaudeProxyBaseUrl()",
    );
  }
  return `http://127.0.0.1:${port}/v1`;
}

export function getProxyPort(): number | null {
  return proxyPort;
}

/**
 * Secret the plugin sends on every chat request (Bearer or PROXY_TOKEN_HEADER)
 * so no other local process or browser page can drive Claude Code through
 * this listener. A pinned port may be served by a sibling OpenCode process,
 * so pinned mode shares one token through a 0600 file in the data dir.
 */
let proxyAuthToken: string | null = null;

const PROXY_TOKEN_PATTERN = /^[0-9a-f]{64}$/;

function readSharedProxyToken(path: string): string | null {
  try {
    const token = readFileSync(path, "utf8").trim();
    if (!PROXY_TOKEN_PATTERN.test(token)) return null;
    if ((statSync(path).mode & 0o077) !== 0) chmodSync(path, 0o600);
    return token;
  } catch {
    return null;
  }
}

function sharedProxyToken(): string {
  const xdg = process.env.XDG_DATA_HOME;
  const base = xdg ? xdg : join(homedir(), ".local", "share");
  const path = join(base, "opencode-claude", "proxy-token");
  const existing = readSharedProxyToken(path);
  if (existing) return existing;
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const token = randomBytes(32).toString("hex");
  // Publish atomically: a sibling must never read a half-written token.
  const tmp = `${path}.${process.pid}.${randomUUID()}`;
  writeFileSync(tmp, token, { mode: 0o600 });
  try {
    linkSync(tmp, path);
    return token;
  } catch (err) {
    if ((err as { code?: unknown }).code !== "EEXIST") throw err;
    // A sibling published first; theirs wins unless it is unusable.
    const raced = readSharedProxyToken(path);
    if (raced) return raced;
    renameSync(tmp, path);
    return token;
  } finally {
    rmSync(tmp, { force: true });
  }
}

export function getProxyAuthToken(): string {
  proxyAuthToken ??=
    REQUESTED_PROXY_PORT > 0
      ? sharedProxyToken()
      : randomBytes(32).toString("hex");
  return proxyAuthToken;
}

function proxyTokenMatches(candidate: string | undefined): boolean {
  if (!candidate) return false;
  // Hash both sides so timingSafeEqual gets equal lengths.
  const given = createHash("sha256").update(candidate).digest();
  const expected = createHash("sha256").update(getProxyAuthToken()).digest();
  return timingSafeEqual(given, expected);
}

/** Either credential may carry the token; V2 hosts may overwrite the Bearer. */
function isAuthorizedChatRequest(req: Request): boolean {
  const bearer = /^Bearer\s+(\S+)\s*$/i.exec(
    req.headers.get("authorization") ?? "",
  )?.[1];
  return (
    proxyTokenMatches(bearer) ||
    proxyTokenMatches(req.headers.get(PROXY_TOKEN_HEADER)?.trim())
  );
}

function isAddrInUseError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const code = (err as { code?: unknown }).code;
  const message = (err as { message?: unknown }).message;
  return (
    code === "EADDRINUSE" ||
    (typeof message === "string" &&
      /eaddrinuse|address already in use|in use/i.test(message))
  );
}

async function isProxyHealthyAt(baseUrl: string): Promise<boolean> {
  const controller = new AbortController();
  const timeout = setTimeout(
    () => controller.abort(),
    SHARED_PROXY_HEALTH_TIMEOUT_MS,
  );
  try {
    const res = await fetch(`${baseUrl}/models`, {
      signal: controller.signal,
    });
    if (!res.ok) return false;
    const body = (await res.json().catch(() => undefined)) as
      | { object?: unknown; data?: unknown }
      | undefined;
    return (
      !!body &&
      body.object === "list" &&
      Array.isArray(body.data)
    );
  } catch {
    return false;
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * OpenCode servers started by Node (OpenChamber web's serve.mjs) have no
 * Bun.serve. requestTimeout 0 is the Node twin of idleTimeout 0.
 */
function serveWithNode(): Promise<ProxyListener> {
  const listener = createServer({ requestTimeout: 0 }, async (incoming, outgoing) => {
    const disconnected = new AbortController();
    outgoing.on("close", () => {
      if (!outgoing.writableFinished) disconnected.abort();
    });
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of incoming) chunks.push(chunk as Buffer);
      const headers = new Headers();
      for (let i = 0; i < incoming.rawHeaders.length; i += 2) {
        headers.append(incoming.rawHeaders[i]!, incoming.rawHeaders[i + 1]!);
      }
      const res = await handleRequest(
        new Request(`http://127.0.0.1${incoming.url ?? "/"}`, {
          method: incoming.method,
          headers,
          body: chunks.length ? Buffer.concat(chunks) : undefined,
          signal: disconnected.signal,
        }),
      );
      outgoing.writeHead(res.status, Object.fromEntries(res.headers));
      outgoing.flushHeaders();
      if (!res.body) return void outgoing.end();
      // Destroying the source on disconnect cancels the stream, like Bun does.
      await pipeline(Readable.fromWeb(res.body as unknown as NodeReadableStream), outgoing);
    } catch (err) {
      if (disconnected.signal.aborted) return;
      log.warn("[opencode-claude] proxy request failed", err instanceof Error ? err.message : err);
      if (outgoing.headersSent) outgoing.destroy();
      else outgoing.writeHead(500).end();
    }
  });
  return new Promise((resolve, reject) => {
    listener.once("error", reject);
    listener.listen(REQUESTED_PROXY_PORT, "127.0.0.1", () => {
      listener.off("error", reject);
      const address = listener.address();
      resolve({
        port: typeof address === "object" ? address?.port : undefined,
        stop(closeActiveConnections = false) {
          listener.close();
          if (closeActiveConnections) listener.closeAllConnections();
        },
      });
    });
  });
}

async function bindProxy(): Promise<number> {
  const bound: ProxyListener = typeof Bun === "undefined"
    ? await serveWithNode()
    : Bun.serve({
        hostname: "127.0.0.1",
        port: REQUESTED_PROXY_PORT, // 0 → ephemeral
        idleTimeout: PROXY_IDLE_TIMEOUT_SECONDS,
        async fetch(req) {
          return handleRequest(req);
        },
      });
  if (!bound.port) {
    bound.stop(true);
    throw new Error("Failed to bind Claude proxy to a port");
  }
  stopSiblingWatch();
  server = bound;
  proxyPort = bound.port;
  log.info(`[opencode-claude] proxy listening on ${getClaudeProxyBaseUrl()}`);
  return proxyPort;
}

const SIBLING_WATCH_INTERVAL_MS = 5_000;
let siblingWatch: ReturnType<typeof setInterval> | null = null;

function stopSiblingWatch(): void {
  if (siblingWatch) clearInterval(siblingWatch);
  siblingWatch = null;
}

/**
 * This process forwards to a sibling's listener on the pinned port. When
 * that sibling exits, take the port over instead of pointing OpenCode at a
 * dead listener until restart.
 */
function reuseSiblingProxy(message: string): number {
  proxyPort = REQUESTED_PROXY_PORT;
  log.info(message);
  if (siblingWatch) return proxyPort;
  const pinnedUrl = `http://127.0.0.1:${REQUESTED_PROXY_PORT}/v1`;
  let checking = false;
  const timer = setInterval(async () => {
    if (checking) return;
    checking = true;
    try {
      if (await isProxyHealthyAt(pinnedUrl)) return;
      // stopProxy (or a local bind) may have run during the health check.
      if (siblingWatch !== timer || server) return;
      try {
        await bindProxy();
        log.info(
          `[opencode-claude] sibling proxy on port ${REQUESTED_PROXY_PORT} stopped; took over the listener`,
        );
      } catch (err) {
        // Another sibling won the race for the port; keep watching it.
        if (!isAddrInUseError(err)) {
          log.warn("[opencode-claude] failed to take over pinned proxy port", {
            port: REQUESTED_PROXY_PORT,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    } finally {
      checking = false;
    }
  }, SIBLING_WATCH_INTERVAL_MS);
  timer.unref?.();
  siblingWatch = timer;
  return proxyPort;
}

/** Instances start together; Node binds asynchronously, so share one bind. */
let starting: Promise<number> | null = null;

export async function startProxy(): Promise<number> {
  if (server && proxyPort) return proxyPort;
  starting ??= startProxyOnce().finally(() => {
    starting = null;
  });
  return starting;
}

async function startProxyOnce(): Promise<number> {
  // Create/load the shared token before a sibling can serve our requests.
  getProxyAuthToken();

  // Only reuse a sibling listener when the operator pinned a port.
  if (REQUESTED_PROXY_PORT > 0) {
    const pinnedUrl = `http://127.0.0.1:${REQUESTED_PROXY_PORT}/v1`;
    if (await isProxyHealthyAt(pinnedUrl)) {
      return reuseSiblingProxy(
        `[opencode-claude] reusing healthy proxy on ${pinnedUrl}`,
      );
    }
  }

  try {
    return await bindProxy();
  } catch (err) {
    if (
      REQUESTED_PROXY_PORT > 0 &&
      isAddrInUseError(err) &&
      (await isProxyHealthyAt(`http://127.0.0.1:${REQUESTED_PROXY_PORT}/v1`))
    ) {
      return reuseSiblingProxy(
        `[opencode-claude] port ${REQUESTED_PROXY_PORT} in use; reusing existing proxy`,
      );
    }
    throw err;
  }
}

/**
 * Every OpenCode location runs its own plugin instance; OpenCode tears idle
 * locations down every few minutes and reloads a plugin by unloading its
 * copy, then importing a fresh one. Instances hold a reference. A copy stops
 * its own listener once none of its instances is left. Parked turns live in
 * the process (see bridgeRuntime) and stop only a grace period after the
 * last instance of any copy released, so a reload, whose fresh copy arrives
 * right after the old one left, picks up a turn still waiting on a tool.
 */
let proxyHolders = 0;

function reloadGraceMs(): number {
  const raw = Number(process.env.OPENCODE_CLAUDE_RELOAD_GRACE_MS);
  return Number.isFinite(raw) && raw >= 0 ? raw : 10_000;
}

export async function acquireProxy(): Promise<number> {
  bridgeRuntime.holders++;
  if (bridgeRuntime.shutdownTimer) {
    clearTimeout(bridgeRuntime.shutdownTimer);
    bridgeRuntime.shutdownTimer = undefined;
  }
  try {
    const port = await startProxy();
    proxyHolders++;
    return port;
  } catch (err) {
    releaseTurns();
    throw err;
  }
}

export async function releaseProxy(): Promise<void> {
  if (proxyHolders === 0) return;
  // A response still streaming from this copy finishes first.
  if (--proxyHolders === 0) stopListener(false);
  releaseTurns();
}

function releaseTurns(): void {
  bridgeRuntime.holders = Math.max(0, bridgeRuntime.holders - 1);
  if (bridgeRuntime.holders > 0 || bridgeRuntime.shutdownTimer) return;
  const timer = setTimeout(() => {
    if (bridgeRuntime.shutdownTimer !== timer) return;
    bridgeRuntime.shutdownTimer = undefined;
    if (bridgeRuntime.holders === 0) void clearAllBridges();
  }, reloadGraceMs());
  // Never keeps a quitting OpenCode alive (bridge-pool closes the CLIs on exit).
  timer.unref?.();
  bridgeRuntime.shutdownTimer = timer;
}

function stopListener(closeActiveConnections = true): void {
  stopSiblingWatch();
  if (server) {
    server.stop(closeActiveConnections);
    server = null;
  }
  proxyPort = null;
}

export async function stopProxy(): Promise<void> {
  if (bridgeRuntime.shutdownTimer) {
    clearTimeout(bridgeRuntime.shutdownTimer);
    bridgeRuntime.shutdownTimer = undefined;
  }
  // Parked turns each hold a live claude CLI child; nothing resumes them now.
  await clearAllBridges();
  stopListener();
}

/** OpenCode's default keep-alive prompt (core/src/plugin/warming.ts). */
const WARMING_PROMPT =
  "This is a keep-alive request. Do not perform any work or use tools. Reply with exactly: OK";

function isWarmingRequest(messages: OpenAIMessage[]): boolean {
  const last = messages.at(-1);
  return last?.role === "user" && extractTextContent(last.content).trim() === WARMING_PROMPT;
}

/** A finished reply that never reached Claude, with no usage. */
function localTextResponse(text: string, model: string, stream: boolean): Response {
  const id = `chatcmpl_${randomUUID().replace(/-/g, "").slice(0, 24)}`;
  const created = Math.floor(Date.now() / 1000);
  const usage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
  if (!stream) {
    return Response.json({
      id,
      object: "chat.completion",
      created,
      model,
      choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
      usage,
    });
  }
  const chunk = (delta: Record<string, unknown>, finish: string | null, extra?: Record<string, unknown>) =>
    `data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta, finish_reason: finish }], ...extra })}\n\n`;
  const body = chunk({ role: "assistant", content: text }, null) + chunk({}, "stop", { usage }) + "data: [DONE]\n\n";
  return new Response(body, { headers: SSE_HEADERS });
}

function errorResponse(status: number, type: string, message: string): Response {
  return Response.json({ error: { message, type } }, { status });
}

async function handleRequest(req: Request): Promise<Response> {
  const url = new URL(req.url);

  if (req.method === "GET" && (url.pathname === "/health" || url.pathname === "/v1/health")) {
    const rateLimit = getRateLimitSnapshot();
    return Response.json({
      ok: true,
      provider: "claude-code",
      rateLimit: {
        limited: rateLimit.limited,
        ...(rateLimit.resetsAtISO ? { resetsAt: rateLimit.resetsAtISO } : {}),
        ...(rateLimit.resetInSeconds !== undefined
          ? { resetInSeconds: rateLimit.resetInSeconds }
          : {}),
        ...(rateLimit.utilization !== undefined
          ? { utilization: rateLimit.utilization }
          : {}),
      },
    });
  }

  // Live "when are limits back" counter for OpenChamber / OpenCode UIs.
  if (
    req.method === "GET" &&
    (url.pathname === "/rate-limit" || url.pathname === "/v1/rate-limit")
  ) {
    return Response.json(getRateLimitSnapshot());
  }

  if (req.method === "GET" && url.pathname === "/v1/models") {
    const { getClaudeModels } = await import("./models.js");
    return Response.json({
      object: "list",
      data: getClaudeModels().map((m) => ({
        id: m.id,
        object: "model",
        owned_by: "claude-code",
      })),
    });
  }

  if (req.method === "POST" && url.pathname === "/v1/chat/completions") {
    // Browsers always attach Origin to cross-origin POSTs; OpenCode's
    // server-side provider fetch never does.
    const origin = req.headers.get("origin");
    if (origin !== null) {
      log.warn("[opencode-claude] rejected browser-origin chat request", { origin });
      return errorResponse(
        403,
        "permission_error",
        "Browser-origin requests to the Claude proxy are not allowed",
      );
    }
    if (!isAuthorizedChatRequest(req)) {
      log.warn("[opencode-claude] rejected chat request without a valid proxy token");
      return errorResponse(
        401,
        "authentication_error",
        "Missing or invalid opencode-claude proxy token",
      );
    }

    let body: unknown;
    try {
      body = await req.json();
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      return errorResponse(
        400,
        "invalid_request_error",
        `Request body is not valid JSON: ${detail}`,
      );
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return errorResponse(
        400,
        "invalid_request_error",
        "Request body must be a JSON object",
      );
    }

    try {
      return await handleChatCompletions(req, body as ChatCompletionRequest);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      // Errors such as CLAUDE_SDK_UNAVAILABLE carry their own HTTP status.
      const carried =
        err && typeof err === "object"
          ? (err as { statusCode?: unknown }).statusCode
          : undefined;
      const status =
        typeof carried === "number" &&
        Number.isInteger(carried) &&
        carried >= 400 &&
        carried < 600
          ? carried
          : 500;
      log.error("[opencode-claude] chat completions error", { status, message });
      return errorResponse(
        status,
        status < 500 ? "invalid_request_error" : "server_error",
        message,
      );
    }
  }

  return new Response("Not Found", { status: 404 });
}

/**
 * The step OpenCode answers in this request: the last assistant message and
 * the tool results after it. Tool messages of earlier steps are history.
 */
type AnsweredToolStep = {
  assistantIndex: number;
  /** MCP result per tool_call_id, in message order. */
  results: Map<string, McpToolResultContent[]>;
  /**
   * OpenCode promotes tool-result media into a synthetic user message after
   * the step (V1: labelled "Attached media from tool result:"; V2: the media
   * alone) for providers that cannot carry media inside tool results — every
   * openai-compatible provider. Only this step's message counts: OpenCode
   * re-sends the ones of earlier steps on every request.
   */
  media: McpToolResultContent[];
};

function collectAnsweredToolStep(
  messages: OpenAIMessage[],
): AnsweredToolStep | null {
  let assistantIndex = messages.length - 1;
  while (assistantIndex >= 0 && messages[assistantIndex]?.role !== "assistant") {
    assistantIndex--;
  }
  if (assistantIndex < 0) return null;
  const results = new Map<string, McpToolResultContent[]>();
  const media: McpToolResultContent[] = [];
  const step = messages.slice(assistantIndex + 1);
  for (const [i, msg] of step.entries()) {
    if (msg.role === "tool" && msg.tool_call_id) {
      results.set(msg.tool_call_id, openaiToolResultToMcpContent(decodeToolMessageContent(msg.content)));
    } else if (isPromotedToolMedia(msg, step[i - 1])) {
      media.push(
        ...openaiToolResultToMcpContent(msg.content).filter(
          (b) => !(b.type === "text" && b.text.trim() === SYNTHETIC_TOOL_MEDIA_PROMPT),
        ),
      );
    }
  }
  return results.size > 0 ? { assistantIndex, results, media } : null;
}

/**
 * Prompt for tool results no parked turn waits for (proxy restart, cancelled
 * or reaped bridge, superseded turn). The Claude session that made the calls
 * cannot take their results any more, so the turn is rebuilt: the history
 * before the step is transferred as usual, and this prompt carries the step
 * itself — the calls, their full results with media, and any user messages
 * sent after them.
 */
function answeredToolStepPrompt(
  messages: OpenAIMessage[],
  step: AnsweredToolStep,
  options: { otherModel?: boolean } = {},
): SdkUserPrompt {
  const otherModel = options.otherModel === true;
  const { blocks, userBlocks } = toolStepBlocks(messages, step, otherModel);
  const content: AnthropicContentBlock[] = [
    {
      type: "text",
      text: otherModel
        ? "<tool_results>\nThe model that handled the turns above called the tools below as its last step. Their results are relayed here. Do not repeat a call unless its result requires it."
        : "<tool_results>\nYour previous step called the tools below, but the session that made those calls ended before OpenCode returned their results. They are relayed here. Do not repeat a call unless its result requires it.",
    },
    ...blocks,
  ];
  // The CLI records the calls of a stopped turn as rejected by the user;
  // another model's calls never were Claude's to stop.
  const notStopped = otherModel
    ? ""
    : "If your session shows these calls as rejected, or the request as interrupted by the user, that came from the plugin (a reload, or a wait that timed out), not from the user: nobody asked you to stop. ";
  content.push({
    type: "text",
    text:
      userBlocks.length > 0
        ? `</tool_results>\n\n${notStopped}The user sent the following after those calls. Respond to it with the results in mind:`
        : `</tool_results>\n\n${notStopped}Continue the task from these results.`,
  });
  content.push(...userBlocks);
  return {
    type: "user",
    message: { role: "user", content },
    parent_tool_use_id: null,
  };
}

/**
 * The summary of a chat whose parked turn the plugin stopped to compact it.
 * The CLI recorded the turn's pending calls as rejected and the request as
 * interrupted by the user; the summary must not pass that on as the user's
 * decision. Results OpenCode already has for that step are relayed.
 */
function withStoppedTurnNote(prompt: string | SdkUserPrompt, history: OpenAIMessage[]): SdkUserPrompt {
  const step = collectAnsweredToolStep(history);
  const { blocks } = step ? toolStepBlocks(history, step) : { blocks: [] };
  const note: AnthropicContentBlock[] = [
    {
      type: "text",
      text:
        "<host_note>\nYour turn was stopped by the plugin so OpenCode could compact this chat. If your session shows your last tool calls as rejected, or the request as interrupted by the user, that came from the plugin, not from the user: nobody rejected anything or asked you to stop. Do not record it as a user decision; treat those calls as unfinished unless a result is relayed below." +
        (blocks.length > 0 ? "\n\nResults OpenCode received for that step:" : ""),
    },
    ...blocks,
    { type: "text", text: "</host_note>" },
  ];
  const content =
    typeof prompt === "string"
      ? [{ type: "text" as const, text: prompt }]
      : Array.isArray(prompt.message.content)
        ? prompt.message.content
        : [{ type: "text" as const, text: prompt.message.content }];
  return {
    type: "user",
    message: { role: "user", content: [...note, ...content] },
    parent_tool_use_id: null,
  };
}

/**
 * A tool step as content blocks: the step's text, each call with its full
 * result and media. User messages sent after the calls come separately.
 */
function toolStepBlocks(
  messages: OpenAIMessage[],
  step: AnsweredToolStep,
  otherModel = false,
): { blocks: AnthropicContentBlock[]; userBlocks: AnthropicContentBlock[] } {
  const assistant = messages[step.assistantIndex];
  const content: AnthropicContentBlock[] = [];
  const stepText = extractTextContent(assistant.content).trim();
  if (stepText) {
    content.push({ type: "text", text: `${otherModel ? "Its" : "Your"} message in that step:\n${stepText}` });
  }
  const calls = new Map(
    (assistant.tool_calls ?? []).map((call) => [call.id, call.function]),
  );
  const userBlocks: AnthropicContentBlock[] = [];
  const stepMessages = messages.slice(step.assistantIndex + 1);
  for (const [i, msg] of stepMessages.entries()) {
    if (msg.role === "tool" && msg.tool_call_id) {
      const call = calls.get(msg.tool_call_id);
      const blocks = openaiContentToAnthropicBlocks(decodeToolMessageContent(msg.content));
      content.push(
        {
          type: "text",
          text: `Result of ${call?.name ?? msg.name ?? "tool"} ${call?.arguments ?? ""} (${msg.tool_call_id}):`,
        },
        ...(blocks.length > 0 ? blocks : [{ type: "text" as const, text: "(no output)" }]),
      );
    } else if (isPromotedToolMedia(msg, stepMessages[i - 1])) {
      content.push(
        { type: "text", text: "Media attached to these tool results:" },
        ...openaiContentToAnthropicBlocks(msg.content).filter(
          (b) => !(b.type === "text" && b.text.trim() === SYNTHETIC_TOOL_MEDIA_PROMPT),
        ),
      );
    } else if (msg.role === "user") {
      userBlocks.push(...openaiContentToAnthropicBlocks(msg.content));
    }
  }
  return { blocks: content, userBlocks };
}

/**
 * `delta`: host messages from the first user message of the latest turn the
 * bound Claude session was given (queued user messages travel together).
 * Claude's own output — assistant messages, tool results, promoted media —
 * and user messages still waiting for an answer are expected there. A user
 * message followed by an assistant answer means another provider answered a
 * turn this session never saw: the user switched the OpenCode session away
 * and back.
 */
function answeredElsewhere(delta: OpenAIMessage[]): boolean {
  let sawAssistant = false;
  let unansweredUser = false;
  for (const [i, msg] of delta.entries()) {
    if (msg.role === "assistant") {
      if (unansweredUser) return true;
      sawAssistant = true;
    } else if (msg.role === "user" && sawAssistant && !isPromotedToolMedia(msg, delta[i - 1])) {
      unansweredUser = true;
    }
  }
  return false;
}

/** Tear the turn down if the client disconnects before `work` settles. */
async function closeTurnOnAbort<T>(
  signal: AbortSignal,
  bridgeId: string,
  work: () => Promise<T>,
): Promise<T> {
  const abort = () => { void stopBridge(bridgeId); };
  if (signal.aborted) abort();
  else signal.addEventListener("abort", abort, { once: true });
  try {
    return await work();
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

function selectionFromRequest(
  req: Request,
  body: ChatCompletionRequest,
): { modelId: string; effort?: ClaudeEffort } {
  const header = req.headers.get(EFFORT_HEADER);
  const decoded = decodeClaudeModelSelection(header);
  const modelId =
    decoded?.modelId ||
    (typeof body.model === "string" ? body.model.replace(/^claude-code\//, "") : "sonnet");
  const effort = decoded?.effort;
  return { modelId, ...(effort ? { effort } : {}) };
}

/**
 * Answer the request with `events`: an SSE stream, or one buffered JSON
 * completion that tears the turn down if the client leaves first.
 */
function turnResponse(
  req: Request,
  events: AsyncIterable<unknown>,
  model: string,
  bridge: ParkedBridge,
  stream: boolean,
  options?: { suppressReasoning?: boolean },
): Response | Promise<Response> {
  return stream
    ? streamOpenAIResponse(events, model, bridge, options)
    : closeTurnOnAbort(req.signal, bridge.id, () =>
        collectTurnResponse(events, model, bridge, options),
      );
}

/**
 * A resumed Claude session only receives the latest user turn; the rest of
 * the host array must already be in its transcript. Two ways it is not:
 * - host-side history rewrites (context-pruning plugins like DCP, message
 *   transforms): the prefix the session saw no longer hashes the same;
 * - turns answered by another provider (the user switched the OpenCode
 *   session away and back): user turns answered after that prefix. Only a
 *   legacy binding without turn boundaries drops for that; otherwise the
 *   resumed session gets those turns with the prompt (see resumableSession).
 * Either way drop the binding so the turn transfers the host's history
 * instead of resuming.
 */
function dropDivergedSession(
  conversationKey: string,
  priorMessages: OpenAIMessage[],
): void {
  const binding = getSessionBinding(conversationKey);
  const seen = binding?.history;
  if (!binding?.foreignSessionId || !seen) return;
  const history = nonSystemMessages(withoutSystemReminders(priorMessages));
  // With turn boundaries, turns another provider answered reach Claude as
  // missed turns of the resumed session; a legacy binding without them can't
  // tell where they start.
  const divergence =
    history.length < seen.count ||
    historyFingerprint(history.slice(0, seen.count)).hash !== seen.hash
      ? "host rewrote conversation history"
      : !binding.turns?.length && answeredElsewhere(history.slice(seen.count))
        ? "another provider answered turns of this conversation"
        : null;
  if (!divergence) return;
  log.warn(
    `[opencode-claude] ${divergence}; transferring history instead of resuming`,
    {
      conversationKey,
      priorMessages: history.length,
      sentMessages: seen.count,
    },
  );
  clearForeignSessionId(conversationKey);
}

/**
 * The turn parked on tool calls this request belongs to. Matched by
 * conversation, else by tool_call_id when the session header is missing or
 * changed.
 */
function findParkedBridge(
  conversationKey: string,
  answeredStep: AnsweredToolStep | null,
  messages: OpenAIMessage[],
): ParkedBridge | null {
  const byConversation = findBridgeByConversation(conversationKey);
  for (const toolCallId of answeredStep?.results.keys() ?? []) {
    const byTool = findBridgeByPendingTool(toolCallId);
    if (!byTool) continue;
    // A summary swapped in mid-turn: the parked session still holds all it replaced.
    if (byTool.conversationKey === conversationKey &&
        matchTurnHistory(getSessionTurns(conversationKey), userHistoryFingerprints(messages)).kind === "diverged") {
      log.info("[opencode-claude] history replaced under a parked turn; rebuilding it", { conversationKey });
      return null;
    }
    return byTool;
  }
  if (byConversation && byConversation.pendingTools.size > 0) {
    const match = matchTurnHistory(getSessionTurns(conversationKey), userHistoryFingerprints(messages));
    if (match.kind === "latest" || match.kind === "untracked") return byConversation;
  }
  return null;
}

/**
 * Resolve the parked calls this request answers. Every call answered: the
 * turn continues. Some still open: OpenCode retried or sent a follow-up
 * before all results arrived — re-emit the open calls instead of starting a
 * parallel Claude turn.
 */
async function answerParkedTools(
  bridge: ParkedBridge,
  answeredStep: AnsweredToolStep | null,
  messages: OpenAIMessage[],
  priorMessages: OpenAIMessage[],
): Promise<AsyncIterable<unknown>> {
  const results = answeredStep?.results ?? new Map<string, McpToolResultContent[]>();
  const resolvable = [...bridge.pendingTools.keys()].filter((id) => results.has(id));
  const lastResolved = resolvable.at(-1);
  // Promoted media rides the last result resolved now: every result of the
  // step reaches Claude in the same tool-result message, and OpenCode does
  // not say which call produced which attachment.
  const media = answeredStep?.media ?? [];
  if (
    lastResolved &&
    media.length > 0 &&
    !resolvable.some((id) => results.get(id)!.some((b) => b.type !== "text"))
  ) {
    results.set(lastResolved, [...results.get(lastResolved)!, ...media]);
    log.info("[opencode-claude] attached promoted tool-result media", {
      toolCallId: lastResolved,
      count: media.length,
    });
  }
  // Deliver queued user messages with the last tool result resolved now,
  // so they reach Claude exactly once.
  const steering = lastResolved ? collectSteeringText(messages) : [];
  if (steering.length > 0 && !bridge.metaKind) {
    const prior = nonSystemMessages(withoutSystemReminders(priorMessages));
    const seen = getSessionBinding(bridge.conversationKey)?.history;
    // Continuations must not restart the turn, but must not bless a DCP
    // rewrite either: leave the old checkpoint for the next new turn.
    const rewritten = seen && (prior.length < seen.count ||
      historyFingerprint(prior.slice(0, seen.count)).hash !== seen.hash);
    const history = rewritten ? seen : historyFingerprint(prior);
    const boundary = userHistoryBoundary(userHistoryFingerprints(messages), history);
    if (boundary) recordTurnStart(bridge.conversationKey, boundary,
      userHistoryBoundary(userHistoryFingerprints(priorMessages), history));
    setHistoryFingerprint(bridge.conversationKey, history);
  }
  // An open turn input takes them as the user's own messages, ahead of the
  // results. Inside a tool result Claude reads them as tool output, which it
  // may rightly distrust as an injected instruction.
  const steerAsInput = steering.length > 0 && !!bridge.input && !bridge.input.ended();
  if (steerAsInput) {
    for (const text of steering) await bridge.input!.push(text);
  }
  for (const toolId of resolvable) {
    const result = results.get(toolId)!;
    bridge.pendingTools
      .get(toolId)!
      .resolve(toolId === lastResolved && steering.length > 0 && !steerAsInput ? withSteering(result, steering) : result);
    bridge.pendingTools.delete(toolId);
  }
  if (steering.length > 0) {
    log.info("[opencode-claude] forwarding mid-turn user steering", {
      conversationKey: bridge.conversationKey,
      steeringChars: steering.join("\n\n").length,
      asInput: steerAsInput,
    });
  }
  if (bridge.pendingTools.size === 0) {
    log.info("[opencode-claude] resuming parked bridge", {
      conversationKey: bridge.conversationKey,
      resolved: resolvable.length,
    });
    return bridge.resume();
  }
  log.info("[opencode-claude] re-emitting parked tool_calls", {
    conversationKey: bridge.conversationKey,
    pending: bridge.pendingTools.size,
    resolved: resolvable.length,
  });
  const open = [...bridge.pendingTools.values()];
  return (async function* () {
    yield { type: "__park__", tools: open };
  })();
}

function logPromptShape(
  prompt: string | SdkUserPrompt,
  messages: OpenAIMessage[],
): void {
  if (typeof prompt !== "string") {
    log.info("[opencode-claude] multimodal user prompt", {
      blockTypes: Array.isArray(prompt.message.content)
        ? prompt.message.content.map((b) => b.type)
        : ["text"],
    });
    return;
  }
  const content = latestUserMessage(messages)?.content;
  if (!Array.isArray(content)) return;
  log.info("[opencode-claude] user content parts", {
    partTypes: content.map((p) =>
      p && typeof p === "object" && "type" in p ? (p as { type?: unknown }).type : typeof p,
    ),
  });
}

/**
 * Stored Claude session to resume, if its transcript still exists. The
 * claude CLI resumes by looking the session up on disk; a missing transcript
 * (cleanup, different machine, pruned projects dir) would silently start a
 * context-free session, so the stale binding is dropped and the caller
 * transfers the conversation history instead.
 *
 * `forkAt` is set when a plain resume would bring back a history OpenCode no
 * longer has: OpenCode went back to an earlier turn (revert, edit, retry),
 * whose undone turns descend from that turn's leaf, or another claude
 * process left a side branch after the leaf. The CLI's resumeSessionAt
 * can't cut there: it only searches the chain it picked and fails with "No
 * message found". A fork cut at the leaf holds exactly our chain.
 *
 * `latestCount` is the size of the newest turn boundary when the history
 * still holds it: whatever OpenCode added after those users (turns another
 * model answered) the session never saw.
 */
function resumableSession(conversationKey: string, priorMessages: OpenAIMessage[]): {
  resume?: string;
  forkAt?: { sessionId: string; leafUuid: string };
  latestCount?: number;
} {
  const sessionId = getForeignSessionId(conversationKey);
  if (!sessionId) return {};
  const file = findClaudeSessionFile(sessionId);
  if (!file) {
    log.warn("[opencode-claude] stored Claude session file missing; transferring history", {
      conversationKey, foreignSessionId: sessionId,
    });
    clearForeignSessionId(conversationKey);
    return {};
  }
  let forkAt: { sessionId: string; leafUuid: string } | undefined;
  const match = matchTurnHistory(getSessionTurns(conversationKey), userHistoryFingerprints(priorMessages));
  switch (match.kind) {
    case "rewind": {
      // The boundary may sit in an earlier session of this chat (before a fork).
      const source = match.sessionId ?? sessionId;
      const sourceFile = source === sessionId ? file : findClaudeSessionFile(source);
      if (match.leafUuid && !(sourceFile && sessionFileHasEntry(sourceFile, match.leafUuid))) {
        clearForeignSessionId(conversationKey);
        return {};
      }
      // Restore the content checkpoint too, before the DCP check below.
      rewindSessionTurns(conversationKey, match.index);
      // Nothing written after the leaf (a retry of a turn that failed before
      // Claude wrote anything) resumes as is. No leaf (recorded before it was
      // known) has nothing to cut at: resume the whole session.
      if (match.leafUuid && sourceFile && !(source === sessionId &&
          lastChainEntryUuid(sourceFile) === match.leafUuid &&
          sessionChainAfterLeaf(sourceFile, match.leafUuid) === "clean")) {
        forkAt = { sessionId: source, leafUuid: match.leafUuid };
      }
      break;
    }
    case "diverged":
      clearForeignSessionId(conversationKey);
      return {};
    case "latest":
    case "untracked":
      break;
  }
  if (hostTranscriptWatchEnabled()) dropDivergedSession(conversationKey, priorMessages);
  const binding = getSessionBinding(conversationKey);
  if (!binding?.foreignSessionId) return {};
  if (forkAt) return { resume: sessionId, forkAt };
  const latestCount = match.kind === "latest" ? match.count : undefined;
  const leaf = binding.leafUuid;
  const state = leaf ? sessionChainAfterLeaf(file, leaf) : "missing";
  if (leaf && state === "branched") {
    log.info("[opencode-claude] Claude session branched after this chat's last turn; resuming through a fork", {
      conversationKey,
    });
    return { resume: sessionId, forkAt: { sessionId, leafUuid: leaf }, latestCount };
  }
  // A leaf the file no longer holds (compacted away) resumes the session as is.
  return { resume: sessionId, latestCount };
}

/**
 * Resume through a fork cut at `forkAt`, rebinding the chat to it. A failed
 * fork drops the binding, so the turn transfers the history instead.
 */
async function resumeThroughFork(
  conversationKey: string,
  forkAt: { sessionId: string; leafUuid: string },
  meta: { modelId: string; cwd: string },
): Promise<string | undefined> {
  try {
    const forked = await sessionForker(forkAt.sessionId, forkAt.leafUuid);
    // Fork uuids are fresh: the current boundary moves to the fork's copy of
    // the leaf; older ones keep pointing into their own sessions.
    const forkFile = findClaudeSessionFile(forked);
    setForeignSessionId(conversationKey, forked, {
      ...meta,
      history: getSessionBinding(conversationKey)?.history,
      leafUuid: forkFile ? lastChainEntryUuid(forkFile) : undefined,
    });
    log.info("[opencode-claude] resuming a fork of the Claude session", {
      conversationKey, from: forkAt.sessionId, fork: forked,
    });
    return forked;
  } catch (error) {
    log.warn("[opencode-claude] could not fork the Claude session; transferring history", {
      conversationKey,
      error: error instanceof Error ? error.message : String(error),
    });
    clearForeignSessionId(conversationKey);
    return undefined;
  }
}

const spawnLocks = new Map<string, Promise<void>>();

/** The lock covers binding selection through publication of the new writer. */
async function acquireSpawnLock(key: string): Promise<() => void> {
  const previous = spawnLocks.get(key) ?? Promise.resolve();
  const held = Promise.withResolvers<void>();
  const tail = previous.then(() => held.promise);
  spawnLocks.set(key, tail);
  await previous;
  return () => {
    held.resolve();
    if (spawnLocks.get(key) === tail) spawnLocks.delete(key);
  };
}

/** What a chat's last turn sent Claude, so its summary can hit the same cache. */
type ChatTurnProfile = {
  systemPrompt: ClaudeCodePreset | string;
  tools: OpenAITool[];
  effort?: ClaudeEffort;
};

// ponytail: per module copy, so a reload drops them; the summary then
// rebuilds the prompt from its own request, which usually matches anyway.
const chatTurnProfiles = new Map<string, ChatTurnProfile>();
const MAX_CHAT_TURN_PROFILES = 64;

function rememberChatTurn(conversationKey: string, profile: ChatTurnProfile): void {
  // Most recent last; long-idle chats fall off.
  chatTurnProfiles.delete(conversationKey);
  if (chatTurnProfiles.size >= MAX_CHAT_TURN_PROFILES) {
    chatTurnProfiles.delete(chatTurnProfiles.keys().next().value!);
  }
  chatTurnProfiles.set(conversationKey, profile);
}

/** Where in the chat's Claude session a compaction summary picks up. */
type SummaryResumePoint = {
  sessionId: string;
  /** The entry the summarized part ends at; undefined resumes the whole session. */
  leafUuid?: string;
  /** Index of OpenCode's summary prompt in the request. */
  promptIndex: number;
  profile?: ChatTurnProfile;
  /**
   * The plugin stopped the chat's parked turn for this compaction and the
   * summary resumes after it, where the CLI recorded the stop as the user's.
   */
  afterStoppedTurn?: boolean;
};

/** V2's reminder after a summary reply that missed the template. */
const SUMMARY_NUDGE_MARKER = "did not fill in the required summary template";

/**
 * OpenCode summarizes the older part of a chat: the request is that part,
 * then its summary prompt (plus a nudge after a reply that missed the
 * template). The chat's Claude session already holds that part with every
 * tool result in full, so the summary resumes it at the turn boundary where
 * the part ends. Null when the session can't be cut there (no binding, a
 * history that doesn't line up, a branched transcript): the summary then
 * reads the history as text.
 */
function summaryResumePoint(
  chatKey: string,
  messages: OpenAIMessage[],
  stoppedTurn: boolean,
): SummaryResumePoint | null {
  const binding = getSessionBinding(chatKey);
  if (!binding?.foreignSessionId) return null;
  const users = messages.flatMap((msg, i) => (msg?.role === "user" ? [i] : []));
  let promptIndex = users.at(-1);
  if (promptIndex === undefined) return null;
  if (users.length > 1 && extractTextContent(messages[promptIndex]!.content).includes(SUMMARY_NUDGE_MARKER)) {
    promptIndex = users.at(-2)!;
  }
  const turns = binding.turns ?? [];
  const prints = userHistoryFingerprints(messages.slice(0, promptIndex));
  const match = matchTurnHistory(turns, prints);
  let sessionId = binding.foreignSessionId;
  let leafUuid = binding.leafUuid;
  if (match.kind === "rewind" && match.leafUuid) {
    sessionId = match.sessionId ?? sessionId;
    leafUuid = match.leafUuid;
  } else if (!(match.kind === "latest" && match.count === prints.length)) {
    return null;
  }
  const file = findClaudeSessionFile(sessionId);
  if (!file) return null;
  // resumeSessionAt only finds the cut on the chain the CLI picks.
  if (leafUuid && sessionChainAfterLeaf(file, leafUuid) !== "clean") return null;
  return {
    sessionId,
    leafUuid,
    promptIndex,
    profile: chatTurnProfiles.get(chatKey),
    // A rewind cuts before the stopped step; only the latest point holds it.
    ...(stoppedTurn && match.kind === "latest" ? { afterStoppedTurn: true } : {}),
  };
}

/**
 * Text budget for a summary that reads the history as text: about three
 * characters per token of the chat model's window. OpenCode already sized
 * the request to that window, so this only guards against a runaway one.
 */
function summaryHistoryMaxChars(model: string): number {
  return (/\[1m\]$/i.test(model) ? 1_000_000 : 200_000) * 3;
}

async function handleChatCompletions(
  req: Request,
  body: ChatCompletionRequest,
): Promise<Response> {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  // V2 names the request kind; V1 leaves only the prompt wording to go by.
  const requestKind = req.headers.get(REQUEST_KIND_HEADER);
  const metaKind =
    requestKind === "compaction"
      ? "summary"
      : requestKind === "title" || requestKind === "generate"
        ? requestKind
        : detectMetaRequestKind(messages);
  const isMetaRequest = metaKind !== null;
  const sessionHeader = req.headers.get(SESSION_HEADER);
  // A title or generate call without a session belongs to no chat: keyed
  // by its prompt, concurrent calls sharing a preamble stopped each other.
  const standalone = !sessionHeader && (metaKind === "title" || metaKind === "generate");
  const baseConversationKey =
    sessionHeader || (standalone ? `req_${randomUUID()}` : conversationKeyFromMessages(messages));
  const conversationKey = requestKeyNamespace(metaKind) + baseConversationKey;
  // OpenCode's cache warming pings an idle chat every few minutes. Through
  // Claude Code it can't warm anything: it runs as a separate request whose
  // prompt the chat's own turns never share, and each ping re-reads the whole
  // history from the plan's limits. Answer it here instead.
  if (metaKind === "generate" && isWarmingRequest(messages)) {
    log.info("[opencode-claude] answered a cache warming ping without Claude", { conversationKey });
    return localTextResponse("OK", body.model || "claude-code", body.stream !== false);
  }
  const releaseSpawnLock = await acquireSpawnLock(metaKind === "summary" ? baseConversationKey : conversationKey);
  try {
  let summaryResume: SummaryResumePoint | null = null;
  const live = metaKind === "summary" ? findBridgeByConversation(baseConversationKey) : undefined;
  // A summary of the parked step itself (foreground) carries its calls.
  if (live && !messages.some((msg) => msg?.role === "assistant" && msg.tool_calls?.some((call) => !!call.id && live.pendingTools.has(call.id)))) {
    // V2 summarizes in the background what precedes the latest response,
    // while the turn goes on, and swaps the summary in only once compaction
    // is due. That request no longer matches the session (findParkedBridge,
    // resumableSession), so the turn keeps running until then. Forking at its
    // leaf would end on an open tool call: the summary reads the text.
    log.info("[opencode-claude] summarizing in the background from the history text; the chat's turn keeps running", {
      conversationKey: baseConversationKey,
    });
  } else if (metaKind === "summary") {
    // OpenCode has compacted its history; resuming the old Claude session
    // would restore the pre-compaction context, so the next normal turn must
    // rebuild from the (already compacted) host array instead. The summary
    // itself reads that session one last time, from an in-memory copy.
    // shortcut: a background summary after a turn's last step lands here too
    // and drops the binding, so the next turn reads the history uncached;
    // tell it apart by the binding's history count if that cost shows up.
    const stopped = await stopConversationBridges(baseConversationKey);
    summaryResume = summaryResumePoint(baseConversationKey, messages, stopped > 0);
    log.info(summaryResume
      ? "[opencode-claude] summarizing from the chat's Claude session"
      : "[opencode-claude] summarizing from the history text; the chat's Claude session can't be resumed at the summarized part", {
      conversationKey: baseConversationKey,
      cachedProfile: Boolean(summaryResume?.profile),
    });
    clearForeignSessionId(baseConversationKey);
    chatTurnProfiles.delete(baseConversationKey);
  }
  const selection = selectionFromRequest(req, body);
  const model = resolveClaudeModelId(selection.modelId);
  const responseModel = body.model || model;
  const stream = body.stream !== false;
  let priorMessages = priorMessagesOf(messages);

  // Tool results OpenCode returns in this request. Meta requests carry the
  // conversation only as material to transform; they never resume a turn.
  const answeredStep = isMetaRequest ? null : collectAnsweredToolStep(messages);
  const parkedBridge = findParkedBridge(conversationKey, answeredStep, messages);
  if (parkedBridge) {
    const events = await answerParkedTools(parkedBridge, answeredStep, messages, priorMessages);
    return turnResponse(req, events, responseModel, parkedBridge, stream);
  }
  // Includes stops already settling after a V2 stop event or park reaping.
  await stopConversationBridges(conversationKey, "Superseded by a newer turn");
  if (!isMetaRequest) {
    const turns = getSessionTurns(conversationKey);
    const latest = turns.at(-1);
    const prints = userHistoryFingerprints(messages);
    // A stopped turn may have no assistant output at all. Its prompt is
    // already delivered, not part of the queued messages of the new turn.
    if (latest && prints.length > latest.count &&
        userHistoryFingerprints(priorMessages).length < latest.count &&
        matchTurnHistory(turns, prints).kind === "latest") {
      let users = 0;
      const start = messages.findIndex((msg, i) => {
        if (!isPromotedToolMedia(msg, messages[i - 1])) users += userHistoryFingerprints([msg]).length;
        return users > latest.count;
      });
      priorMessages = messages.slice(0, start);
    }
  }
  if (answeredStep) {
    log.warn(
      "[opencode-claude] tool results arrived with no parked turn; rebuilding the turn with them",
      {
        conversationKey,
        toolResults: answeredStep.results.size,
      },
    );
  }

  const requestTools = Array.isArray(body.tools) ? body.tools : [];
  // A resumed summary repeats the tools of the chat turn it continues.
  const openCodeTools = summaryResume?.profile?.tools ?? requestTools;
  log.info("[opencode-claude] chat completions", {
    conversationKey,
    sessionHeader,
    metaKind,
    toolCount: openCodeTools.length,
    messageCount: messages.length,
    answeredToolResults: answeredStep?.results.size ?? 0,
  });

  const prompt = answeredStep
    ? answeredToolStepPrompt(messages, answeredStep)
    : summaryResume?.afterStoppedTurn
      ? withStoppedTurnNote(
          latestUserPrompt(messages.slice(summaryResume.promptIndex, summaryResume.promptIndex + 1)),
          messages.slice(0, summaryResume.promptIndex),
        )
      : summaryResume
        ? latestUserPrompt(messages.slice(summaryResume.promptIndex, summaryResume.promptIndex + 1))
        : latestUserPrompt(messages.slice(priorMessages.length));
  logPromptShape(prompt, messages);
  if (prompt === "" && requestTools.length === 0) {
    return errorResponse(400, "invalid_request_error", "No user message found");
  }

  // Confirmed hard subscription limit active? Fail fast with a proper 429 +
  // Retry-After instead of spawning a doomed Agent SDK turn (which would
  // surface as a fake "completed" assistant message and burn time).
  // Placed after input validation so malformed requests still get 400.
  // A stored limit may have reset early: try each new message once, but
  // refuse automatic retries of a message Claude already rejected.
  const gateKey = `${conversationKey}:${messages.length}`;
  const gate = rateLimitGate();
  const alreadyTried = gateChecked.has(gateKey);
  gateChecked.add(gateKey);
  if (gateChecked.size > 500) {
    const oldest = gateChecked.values().next().value;
    if (oldest !== undefined) gateChecked.delete(oldest);
  }
  if (gate.blocked && alreadyTried) {
    log.warn("[opencode-claude] rate-limit gate blocked a turn", {
      conversationKey,
      retryAfterSeconds: gate.retryAfterSeconds,
    });
    return rateLimitResponse(gate.message, gate.retryAfterSeconds, gate.resetsAt);
  }

  // Plan-only: a CLI on an API key or a cloud provider would bill that
  // account instead, so the turn is refused before it starts.
  const refusal = await subscriptionRefusal();
  if (refusal) return errorResponse(401, "authentication_error", refusal);

  const directoryHeader = req.headers.get(DIRECTORY_HEADER)?.trim();
  const cwd =
    process.env.OPENCODE_CLAUDE_CWD ||
    (directoryHeader ? decodeURIComponent(directoryHeader) : undefined) ||
    process.cwd();
  // Orphaned tool results rebuild the step, not the conversation: they can
  // still use the bound session and carry the results in their prompt.
  const stepBase = answeredStep ? messages.slice(0, answeredStep.assistantIndex) : priorMessages;
  const resumable = isMetaRequest ? {} : resumableSession(conversationKey, stepBase);
  const resume = summaryResume?.sessionId ?? (resumable.forkAt
    ? await resumeThroughFork(conversationKey, resumable.forkAt, { modelId: model, cwd })
    : resumable.resume);

  // No resumable Claude session (first claude-code turn of this chat, model
  // switch mid-conversation, lost store, meta request, orphaned tool
  // results): serialize the prior OpenCode messages into the prompt so Claude
  // sees the whole conversation. Orphaned tool results carry their own step
  // in the prompt, so the history stops before it.
  // A resumed session gets only the turns it missed, if any: another model
  // answered them. A rebuilt tool step is Claude's own only when no such turn
  // comes before it; after a model switch it is the other model's last step.
  const history = !resume
    ? stepBase
    : resumable.latestCount !== undefined
      ? historyAfterUserCount(stepBase, resumable.latestCount)
      : [];
  // A summary that can't resume gets the history sized to the chat model's
  // window: OpenCode already fit the request to it.
  const transcript = !resume && metaKind === "summary"
    ? buildConversationTranscript(history, summaryHistoryMaxChars(model))
    : buildConversationTranscript(history);
  if (transcript) {
    log.info(resume
      ? "[opencode-claude] injecting turns the resumed Claude session missed"
      : "[opencode-claude] injecting transferred conversation history", {
      conversationKey,
      transcriptChars: transcript.length,
      historyMessages: history.length,
    });
  }
  const turnPrompt = answeredStep && resume && history.length > 0
    ? answeredToolStepPrompt(messages, answeredStep, { otherModel: true })
    : prompt;
  const contextualPrompt = withConversationContext(turnPrompt, transcript, Boolean(resume));

  const bridgeId = randomUUID();
  // Bind the conversation to the Claude session this turn runs in, together
  // with the host history that session has now seen. SDK events all carry
  // the session id, so it is written once per change, not once per event.
  // Meta requests never resume, so they bind nothing.
  const seenHistory = isMetaRequest ? null : historyFingerprint(withoutSystemReminders(priorMessages));
  const turn = new TurnRunner({ bridgeId, conversationKey });

  // OpenCode's tools run only through the mcp__opencode__* bridge so every
  // call passes OpenCode's own permission rules. If the bridge cannot be
  // built, refuse the turn: falling back to Claude Code's native Bash/Edit
  // would bypass the permissions the user configured in OpenCode.
  const bridged = !isMetaRequest && openCodeTools.length > 0;
  // A resumed summary lists the chat's tools too, so its request matches the
  // chat's cached prefix; it is allowed none of them (dontAsk below).
  const toolsListed = (bridged || !!summaryResume) && openCodeTools.length > 0;
  const mcpServers = toolsListed
    ? await buildOpenCodeMcpServer(openCodeTools, turn.pendingTools, turn.notifyPark)
    : undefined;
  if (bridged && !mcpServers) {
    log.error("[opencode-claude] OpenCode tool bridge unavailable; refusing turn", {
      conversationKey,
      toolCount: openCodeTools.length,
    });
    throw Object.assign(
      new Error(
        "Could not expose OpenCode's tools to Claude Code (MCP bridge failed to build); the turn was not started. See the opencode-claude log for the cause.",
      ),
      { code: "OPENCODE_TOOL_BRIDGE_UNAVAILABLE", statusCode: 503 },
    );
  }
  const toolNames = mcpServers ? openCodeToolNames(openCodeTools) : [];
  const prepared = req.headers.get(SYSTEM_PREPARED_HEADER) === "1";
  const systemPrompt = summaryResume
    ? summaryResume.profile?.systemPrompt ??
      turnSystemPrompt(null, messages, toolNames.length ? toolNames : null, cwd, prepared)
    : turnSystemPrompt(metaKind, messages, bridged ? toolNames : null, cwd, prepared);
  if (!isMetaRequest) {
    rememberChatTurn(conversationKey, { systemPrompt, tools: openCodeTools, effort: selection.effort });
  }

  // Persist before spawning: a store failure must not leak an unpublished
  // Claude process. A failed spawn keeps the previous leaf for its retry.
  if (seenHistory) {
    const boundary = userHistoryBoundary(userHistoryFingerprints(messages), seenHistory);
    if (boundary) recordTurnStart(conversationKey, boundary,
      userHistoryBoundary(userHistoryFingerprints(priorMessages), seenHistory));
  }
  // A chat turn that can park on tools keeps its input open, so a message
  // the user sends while a tool runs reaches Claude as their own message.
  const turnInput = bridged
    ? createTurnInput(typeof contextualPrompt === "string" ? contextualPrompt || " " : contextualPrompt)
    : undefined;
  // Titles and summaries stay at normal speed.
  const fastMode = !isMetaRequest && selection.modelId.endsWith(FAST_MODEL_SUFFIX);
  // Told to skip thinking, Opus 5.5 reasons in the title itself ("Shoma is
  // the project name; omit it."); adaptive thinking at low effort doesn't.
  const titleEffort = metaKind === "title" &&
    getClaudeModels().find((entry) => entry.id === model)?.efforts.includes("low") ? "low" : undefined;
  const handle = withGracefulStop(await queryStarter({
    prompt:
      metaKind === "title"
        ? titlePrompt(messages)
        : turnInput
          ? turnInput.stream
          : typeof contextualPrompt === "string"
            ? contextualPrompt || " "
            : promptAsStream(contextualPrompt),
    cwd,
    model,
    resume,
    // A summary continues an in-memory fork of the chat's Claude session,
    // cut where OpenCode's summarized part ends. It repeats the chat turn's
    // system prompt, tools, thinking and setting sources, so it reads the
    // conversation from the prompt cache; nothing is written to the session.
    ...(summaryResume ? { resumeSessionAt: summaryResume.leafUuid, forkSession: true } : {}),
    // Other meta requests force thinking off; effort "max" is rejected by the
    // API when thinking is disabled, so effort must not be forwarded there.
    effort: summaryResume
      ? summaryResume.profile?.effort ?? selection.effort
      : isMetaRequest ? titleEffort : selection.effort,
    fastMode,
    env: {
      ...buildClaudeCodeChildEnv(),
      // Claude Code adds the user's auto-memory index to every turn, even with
      // no setting sources. In a utility turn it leaks into the output: a title
      // came back naming an unrelated project from a memory line. A summary
      // that resumes the chat keeps it, like the chat turn it continues.
      ...(isMetaRequest && !summaryResume ? { CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" } : {}),
    },
    mcpServers,
    autoCompactEnabled: !isMetaRequest,
    // A resumed summary's tool call is refused, so one more turn lets
    // Claude write the summary after it.
    maxTurns: summaryResume ? 2 : isMetaRequest ? 1 : undefined,
    // Meta requests never resume their own session; saving them would fill
    // `claude --resume` with one-shot title/summary sessions.
    persistSession: isMetaRequest ? false : undefined,
    thinking: isMetaRequest && !summaryResume && !titleEffort ? { type: "disabled" } : undefined,
    settingSources: isMetaRequest && !summaryResume ? [] : undefined,
    skills: isMetaRequest && !summaryResume ? [] : undefined,
    // Claude Code's built-in tools are never enabled: bridged turns use the
    // mcp__opencode__* tools, and meta or tool-less agent turns are text-only.
    tools: [],
    toolAliases: mcpServers ? bridgedToolAliases(toolNames) : undefined,
    allowedTools: bridged ? toolNames.map(bridgedToolName) : undefined,
    // Bridged calls are gated by OpenCode's permission prompts. dontAsk runs
    // exactly the allowed tools (aliases resolve first) and refuses the rest.
    // Not bypassPermissions: the CLI refuses to start with it as root.
    permissionMode: "dontAsk",
    systemPrompt,
  }));
  turn.attach(handle);
  // The turn is over: close its input so the CLI exits. Stop reads events
  // too, so this is not left to TurnRunner.
  if (turnInput) {
    handle.onEvent((event) => {
      if ((event as { type?: unknown } | null)?.type === "result") turnInput.end();
    });
  }
  if (fastMode) handle.onEvent((event) => logFastModeState(event, conversationKey));

  if (seenHistory) {
    let boundSessionId: string | null = null;
    // Stop drains parked streams too. Observe there, not only in TurnRunner.
    handle.onEvent((event) => {
      const sessionId = extractSessionId(event);
      if (!sessionId) return;
      const first = sessionId !== boundSessionId;
      boundSessionId = sessionId;
      setForeignSessionId(conversationKey, sessionId, {
        modelId: model, cwd, leafUuid: mainChainUuid(event),
        ...(first ? { history: seenHistory } : {}),
      });
    });
  }

  const bridge: ParkedBridge = {
    id: bridgeId,
    conversationKey,
    metaKind,
    handle,
    pendingTools: turn.pendingTools,
    seenAssistantUsageIds: new Set(),
    resume: () => turn.resume(),
    input: turnInput,
  };
  putBridge(bridge);
  releaseSpawnLock();

  const options = { suppressReasoning: isMetaRequest };
  if (!stream) {
    return turnResponse(req, turn.events(), responseModel, bridge, false, options);
  }
  // A turn that dies BEFORE producing any content (bad token, session limit,
  // spawn failure) must surface as a truthful HTTP error — never as a
  // fake-200 stream whose only "assistant text" is the error. Hosts retry
  // fake-200 turns in a loop and each retry re-sends the whole conversation
  // to Anthropic: that doom loop burned ~4% of a weekly quota on 2026-08-11.
  const probe = await closeTurnOnAbort(req.signal, bridgeId, () =>
    probeTurnEvents(turn.events()),
  );
  if (probe.status === "failed") {
    return failureResponse(probe.errorText, conversationKey, metaKind);
  }
  return streamOpenAIResponse(probe.replay, responseModel, bridge, options);
  } finally {
    releaseSpawnLock();
  }
}

/**
 * A fast-mode turn the CLI runs at standard speed (plan, account or model
 * not allowed) still answers; the log says why.
 */
function logFastModeState(event: unknown, conversationKey: string): void {
  const e = event as {
    type?: string;
    subtype?: string;
    fast_mode_state?: string;
    fast_mode_disabled_reason?: string;
  } | null;
  if (e?.type !== "system" || e.subtype !== "init" || e.fast_mode_state === undefined) return;
  if (e.fast_mode_state === "on") return;
  log.warn("[opencode-claude] fast mode requested but not active", {
    conversationKey,
    state: e.fast_mode_state,
    reason: e.fast_mode_disabled_reason,
  });
}

/** Compaction's synthetic user summary is a leaf; its boundary/replays are not. */
function mainChainUuid(event: unknown): string | undefined {
  if (!event || typeof event !== "object" || !("type" in event)) return undefined;
  if (event.type !== "assistant" && event.type !== "user") return undefined;
  if ("parent_tool_use_id" in event && event.parent_tool_use_id) return undefined;
  if ("isReplay" in event && event.isReplay === true) return undefined;
  return "uuid" in event && typeof event.uuid === "string" && event.uuid ? event.uuid : undefined;
}

function extractSessionId(event: unknown): string | null {
  if (!event || typeof event !== "object") return null;
  const e = event as Record<string, unknown>;
  if (typeof e.session_id === "string" && e.session_id) return e.session_id;
  if (e.type === "system" && e.subtype === "init") {
    const sid = (e as { session_id?: string }).session_id;
    if (typeof sid === "string") return sid;
  }
  return null;
}


/**
 * Buffer a whole turn and answer with one JSON completion. When the turn
 * died without producing any real content, answer with a truthful HTTP error
 * status instead of a fake-200 whose body is just the error text.
 */
async function collectTurnResponse(
  events: AsyncIterable<unknown>,
  model: string,
  bridge: ParkedBridge,
  options?: { suppressReasoning?: boolean },
): Promise<Response> {
  const suppressReasoning = options?.suppressReasoning === true;
  const completionId = `chatcmpl_${createHash("sha1")
    .update(bridge.id)
    .digest("hex")
    .slice(0, 24)}`;
  const created = Math.floor(Date.now() / 1000);

  let content = "";
  let reasoning = "";
  const turnUsage = new TurnUsage(bridge.seenAssistantUsageIds);
  let lastErrorNorm: string | null = null;
  let errorText: string | null = null;
  let sawContent = false;
  const toolCalls: ParkedToolCall[] = [];
  const mapState: MapState = { stopReason: null };

  const noteError = (text: string) => {
    const norm = normalizeClaudeErrorText(text);
    if (!norm || norm === lastErrorNorm) return;
    lastErrorNorm = norm;
    errorText = text;
    content += `\n\n[claude-code error] ${text}`;
  };

  try {
    for await (const event of events) {
      const mapped = mapSdkEvent(event, mapState);
      if (mapped.kind === "park") {
        toolCalls.push(...mapped.tools);
        sawContent = true;
      } else if (mapped.kind === "text") {
        if (mapped.text) sawContent = true;
        content += mapped.text;
      } else if (mapped.kind === "reasoning") {
        if (!suppressReasoning) reasoning += mapped.text;
      } else if (mapped.kind === "usage-delta") {
        turnUsage.assistant(mapped.usage, mapped.messageId);
      } else if (mapped.kind === "usage-stream") {
        turnUsage.stream(mapped.usage);
      } else if (mapped.kind === "usage") {
        turnUsage.result(mapped.usage);
      } else if (mapped.kind === "error") {
        // SDK emits the failure twice (result event + iterator throw) —
        // keep one copy, and keep any usage that came with it.
        if (mapped.usage) turnUsage.result(mapped.usage);
        forgetDeadSession(bridge.conversationKey, mapped.text);
        noteError(mapped.text);
      }
    }
  } catch (err) {
    const message = thrownErrorText(err) ?? (errorText ? null : "Claude turn failed");
    if (message) {
      recordRateLimitErrorText(message);
      forgetDeadSession(bridge.conversationKey, message);
      noteError(message);
    }
  }

  const usage = turnUsage.resolve();

  // Buffered responses have not committed HTTP headers yet. Even if an agent
  // produced partial work first, preserve the real 429 so OpenCode starts its
  // retry countdown instead of treating the run as a successful answer.
  const failureKind = errorText ? classifyClaudeFailure(errorText) : null;
  if (errorText && (!sawContent || failureKind === "rate_limit" || failureKind === "context_overflow")) {
    return failureResponse(mapState.refusalText ?? errorText, bridge.conversationKey, bridge.metaKind);
  }

  const finishReason = toolCalls.length ? "tool_calls" : errorText ? "stop" : finishReasonFor(mapState.stopReason);
  if (finishReason === "content_filter" && !suppressReasoning) reasoning += refusalNote(mapState) ?? "";

  return Response.json({
    id: completionId,
    object: "chat.completion",
    created,
    model,
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content,
          ...(reasoning ? { reasoning_content: reasoning } : {}),
          ...(toolCalls.length
            ? {
                tool_calls: toolCalls.map((t) => ({
                  id: t.id,
                  type: "function",
                  function: { name: t.name, arguments: t.arguments },
                })),
              }
            : {}),
        },
        finish_reason: finishReason,
      },
    ],
    ...(usage ? { usage } : {}),
  });
}

/**
 * Hold the response head until the turn proves it is alive (first real
 * content / tool call / successful result). If it dies first, close the
 * generator (killing the CLI process via TurnRunner.events()'s finally) and report
 * the failure so the caller can answer with a proper HTTP status.
 */
type TurnProbe =
  | { status: "alive"; replay: AsyncIterable<unknown> }
  | { status: "failed"; errorText: string };

function rawProbeKind(event: unknown): "content" | "error" | "neutral" {
  if (!event || typeof event !== "object") return "neutral";
  const e = event as Record<string, unknown>;
  if (e.type === "__park__") return "content";
  if (e.type === "assistant") {
    return assistantErrorText(e) ? "error" : "content";
  }
  if (e.type === "result") return e.is_error || overloadedResultText(e) ? "error" : "content";
  if (e.type === "stream_event" && e.event && typeof e.event === "object") {
    const ev = e.event as Record<string, unknown>;
    if (
      ev.type === "content_block_delta" &&
      ev.delta &&
      typeof ev.delta === "object"
    ) {
      const delta = ev.delta as Record<string, unknown>;
      if (
        delta.type === "text_delta" &&
        typeof delta.text === "string" &&
        delta.text
      ) {
        return "content";
      }
      if (
        (delta.type === "thinking_delta" ||
          delta.type === "reasoning_delta") &&
        typeof (delta.thinking ?? delta.text) === "string" &&
        String(delta.thinking ?? delta.text)
      ) {
        return "content";
      }
    }
    return "neutral";
  }
  if (e.type === "text_delta" && typeof e.text === "string" && e.text) {
    return "content";
  }
  return "neutral";
}

function rawErrorText(event: unknown): string {
  const e = (event ?? {}) as Record<string, unknown>;
  const assistantText = assistantErrorText(e);
  if (assistantText) return assistantText;
  return overloadedResultText(e) ?? resultErrorText(e);
}

async function* chainBuffered(
  buffered: unknown[],
  iterator: AsyncIterator<unknown>,
): AsyncGenerator<unknown, void, unknown> {
  for (const event of buffered) yield event;
  try {
    while (true) {
      const next = await iterator.next();
      if (next.done) break;
      yield next.value;
    }
  } finally {
    try {
      await iterator.return?.(undefined as never);
    } catch {
      // ignore
    }
  }
}

async function probeTurnEvents(
  events: AsyncIterable<unknown>,
): Promise<TurnProbe> {
  const iterator = events[Symbol.asyncIterator]();
  const buffered: unknown[] = [];
  let refusal: string | null = null;
  const fail = async (errorText: string): Promise<TurnProbe> => {
    try {
      await iterator.return?.(undefined as never);
    } catch {
      // ignore
    }
    return { status: "failed", errorText: refusal ?? errorText };
  };
  try {
    while (true) {
      const next = await iterator.next();
      if (next.done) break;
      const raw = next.value as Record<string, unknown> | null;
      if (raw?.type === "system" && raw.subtype === "model_refusal_no_fallback") {
        refusal = refusalText(raw);
      }
      const kind = rawProbeKind(next.value);
      if (kind === "error") {
        return fail(rawErrorText(next.value));
      }
      buffered.push(next.value);
      if (kind === "content") {
        return { status: "alive", replay: chainBuffered(buffered, iterator) };
      }
    }
  } catch (err) {
    return fail(thrownErrorText(err) ?? "Claude turn failed");
  }
  return fail("Claude Code ended the turn without any output");
}

/**
 * Truthful HTTP error for a turn that died before producing content.
 * Also records hard subscription limits so the fast-fail gate activates and
 * follow-up requests get a cheap 429 without spawning a doomed CLI turn.
 */
function failureResponse(
  rawErrorText: string,
  conversationKey: string,
  metaKind?: string | null,
): Response {
  const errorText = metaFailureText(rawErrorText, metaKind);
  recordRateLimitErrorText(errorText);
  forgetDeadSession(conversationKey, errorText);
  const kind = classifyClaudeFailure(errorText);
  log.warn("[opencode-claude] turn failed fast", {
    kind,
    conversationKey,
    message: errorText.slice(0, 300),
  });

  if (kind === "rate_limit") {
    const snap = getRateLimitSnapshot();
    const until = snap.limitedUntil ?? snap.resetsAt;
    const retryAfterSeconds =
      until !== undefined
        ? Math.max(1, Math.round((until - Date.now()) / 1000))
        : 600;
    const countdown = formatResetCountdown(retryAfterSeconds * 1000);
    const message = /\blimit resets in\b/i.test(errorText)
      ? errorText
      : `${errorText} · limit resets in ${countdown}${
          snap.resetsAtISO ? ` (${snap.resetsAtISO})` : ""
        }`;
    return rateLimitResponse(message, retryAfterSeconds, snap.resetsAt);
  }

  // Other Anthropic 4xx responses retain their status; known billing,
  // refusal and image errors have already been classified above.
  const apiStatus = Number(/\bAPI Error: (4\d\d)\b/.exec(errorText)?.[1]);
  const refused =
    kind === "unknown" && apiStatus !== 429 ? apiStatus || null : null;
  const hint = failureHintFor(kind);
  return Response.json(
    {
      error: {
        message: hint ? `${errorText} ${hint}` : errorText,
        type: refused ? "invalid_request_error" : failureTypeFor(kind),
        code: failureCodeFor(kind),
      },
    },
    { status: refused ?? failureStatusFor(kind) },
  );
}

function streamOpenAIResponse(
  events: AsyncIterable<unknown>,
  model: string,
  bridge: ParkedBridge,
  options?: { suppressReasoning?: boolean },
): Response {
  const suppressReasoning = options?.suppressReasoning === true;
  const completionId = `chatcmpl_${createHash("sha1")
    .update(bridge.id)
    .digest("hex")
    .slice(0, 24)}`;
  const created = Math.floor(Date.now() / 1000);

  const encoder = new TextEncoder();
  // Hoisted so cancel() can stop a turn whose client went away: without it
  // an aborted fetch leaves the CLI running and the bridge parked forever.
  let streamClosed = false;
  let heartbeat: ReturnType<typeof setInterval> | null = null;
  let controllerRef: ReadableStreamDefaultController<Uint8Array> | null = null;
  const send = (payload: unknown) => {
    if (streamClosed || !controllerRef) return;
    controllerRef.enqueue(
      encoder.encode(`data: ${JSON.stringify(payload)}\n\n`),
    );
  };
  const readable = new ReadableStream({
    async start(controller) {
      controllerRef = controller;

      // Keep the socket busy during thinking pauses. Complements idleTimeout: 0
      // for any hop that still kills silent SSE connections.
      heartbeat = setInterval(() => {
        if (streamClosed) return;
        try {
          controller.enqueue(encoder.encode(": ping\n\n"));
        } catch {
          streamClosed = true;
          if (heartbeat) clearInterval(heartbeat);
        }
      }, SSE_HEARTBEAT_MS);
      heartbeat.unref?.();

      try {
      send({
        id: completionId,
        object: "chat.completion.chunk",
        created,
        model,
        choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }],
      });

      let finishReason: string | null = "stop";
      const mapState: MapState = { stopReason: null };
      const turnUsage = new TurnUsage(bridge.seenAssistantUsageIds);
      let lastErrorNorm: string | null = null;
      const sendError = (text: string) => {
        const norm = normalizeClaudeErrorText(text);
        if (!norm || norm === lastErrorNorm) return;
        lastErrorNorm = norm;
        if (classifyClaudeFailure(text) === "rate_limit") {
          // The HTTP head is already committed after earlier agent output, so
          // a late 429 is impossible. Send an OpenAI-compatible stream error.
          // Its JSON-string message is understood by OpenCode's stream-error
          // parser as retryable; the first retry then hits our 429 gate with
          // the real Retry-After and switches the UI to the reset countdown.
          send({
            error: {
              message: JSON.stringify({
                type: "error",
                error: {
                  type: "server_error",
                  code: "server_error",
                  message: text,
                },
              }),
              type: "error",
              code: "claude_session_limit",
            },
          });
          return;
        }
        send({
          id: completionId,
          object: "chat.completion.chunk",
          created,
          model,
          choices: [
            {
              index: 0,
              delta: { content: `\n\n[claude-code error] ${text}` },
              finish_reason: null,
            },
          ],
        });
      };

      try {
        for await (const event of events) {
          const mapped = mapSdkEvent(event, mapState);
          if (mapped.kind === "park") {
            finishReason = "tool_calls";
            for (let i = 0; i < mapped.tools.length; i++) {
              const tool = mapped.tools[i];
              send({
                id: completionId,
                object: "chat.completion.chunk",
                created,
                model,
                choices: [
                  {
                    index: 0,
                    delta: {
                      tool_calls: [
                        {
                          index: i,
                          id: tool.id,
                          type: "function",
                          function: {
                            name: tool.name,
                            arguments: tool.arguments,
                          },
                        },
                      ],
                    },
                    finish_reason: null,
                  },
                ],
              });
            }
            break;
          }

          if (mapped.kind === "text" && mapped.text) {
            send({
              id: completionId,
              object: "chat.completion.chunk",
              created,
              model,
              choices: [
                {
                  index: 0,
                  delta: { content: mapped.text },
                  finish_reason: null,
                },
              ],
            });
          }

          if (mapped.kind === "reasoning" && mapped.text) {
            if (suppressReasoning) continue;
            send({
              id: completionId,
              object: "chat.completion.chunk",
              created,
              model,
              choices: [
                {
                  index: 0,
                  delta: { reasoning_content: mapped.text },
                  finish_reason: null,
                },
              ],
            });
          }

          if (mapped.kind === "usage-delta") {
            turnUsage.assistant(mapped.usage, mapped.messageId);
          }

          if (mapped.kind === "usage-stream") {
            turnUsage.stream(mapped.usage);
          }

          if (mapped.kind === "usage") {
            turnUsage.result(mapped.usage);
          }

          if (mapped.kind === "error") {
            finishReason = "stop";
            if (mapped.usage) turnUsage.result(mapped.usage);
            forgetDeadSession(bridge.conversationKey, mapped.text);
            log.warn("[opencode-claude] mid-stream turn error", {
              conversationKey: bridge.conversationKey,
              kind: classifyClaudeFailure(mapped.text),
              message: mapped.text.slice(0, 300),
            });
            sendError(mapped.text);
          }
        }
      } catch (err) {
        // A limit/result failure typically arrives here right after the SDK
        // emitted the same text as a result event — dedupe via sendError.
        const message = thrownErrorText(err) ?? (lastErrorNorm ? null : "Claude turn failed");
        if (message) {
          recordRateLimitErrorText(message);
          forgetDeadSession(bridge.conversationKey, message);
          log.warn("[opencode-claude] stream iterator failed", {
            conversationKey: bridge.conversationKey,
            kind: classifyClaudeFailure(message),
            message: message.slice(0, 300),
          });
          sendError(message);
        }
        finishReason = "stop";
      }

      if (finishReason === "stop" && !lastErrorNorm) {
        finishReason = finishReasonFor(mapState.stopReason);
        const note = finishReason === "content_filter" ? refusalNote(mapState) : null;
        if (note && !suppressReasoning) {
          send({
            id: completionId,
            object: "chat.completion.chunk",
            created,
            model,
            choices: [{ index: 0, delta: { reasoning_content: note }, finish_reason: null }],
          });
        }
      }
      const usage = turnUsage.resolve();
      if (!streamClosed) {
        send({
          id: completionId,
          object: "chat.completion.chunk",
          created,
          model,
          choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
          ...(usage ? { usage } : {}),
        });
        try {
          controller.enqueue(encoder.encode("data: [DONE]\n\n"));
          controller.close();
        } catch {
          // client already gone
        }
      }
      } finally {
        streamClosed = true;
        if (heartbeat) clearInterval(heartbeat);
      }
    },
    cancel() {
      // The client (OpenCode) aborted the fetch mid-turn. Nothing will
      // consume the rest and nobody can resume a parked tool call, so tear
      // the turn down instead of leaking the CLI process and the bridge.
      streamClosed = true;
      if (heartbeat) clearInterval(heartbeat);
      void stopBridge(bridge.id);
    },
  });

  return new Response(readable, { headers: SSE_HEADERS });
}

type MappedEvent =
  | { kind: "text"; text: string }
  | { kind: "reasoning"; text: string }
  | { kind: "park"; tools: ParkedToolCall[] }
  | { kind: "usage"; usage: OpenAIUsage }
  | { kind: "usage-delta"; usage: OpenAIUsage; messageId: string | null }
  | { kind: "usage-stream"; usage: StreamUsageEvent }
  | { kind: "error"; text: string; usage?: OpenAIUsage | null }
  | { kind: "ignore" };

/** Text carried by Claude's synthetic assistant API-error message. */
function assistantErrorText(event: Record<string, unknown>): string | null {
  // Every SDKAssistantMessageError is a failed API call except
  // `max_output_tokens`, which follows a truncated answer.
  if (typeof event.error !== "string" || event.error === "max_output_tokens") {
    return null;
  }
  const message = event.message;
  if (!message || typeof message !== "object") return null;
  const content = (message as { content?: unknown }).content;
  if (!Array.isArray(content)) return null;
  const text = content
    .filter(
      (block): block is { type: "text"; text: string } =>
        !!block &&
        typeof block === "object" &&
        (block as { type?: unknown }).type === "text" &&
        typeof (block as { text?: unknown }).text === "string",
    )
    .map((block) => block.text)
    .join("\n")
    .trim();
  if (text) return text;
  return event.error === "rate_limit"
    ? "Claude session/usage limit reached"
    : `Claude API request failed (${event.error})`;
}

/** claude CLI text when `resume` points at a session it cannot load. */
const LOST_SESSION_PATTERN =
  /no conversation found|no message found with message\.uuid|session\b.*\bnot found|could not (?:find|load|resume).*(?:session|conversation)/i;

/**
 * A resume-target-missing error means the stored foreign session id is dead.
 * Clear it so the next turn transfers history instead of failing forever.
 */
function forgetDeadSession(conversationKey: string, errorText: string): void {
  if (!LOST_SESSION_PATTERN.test(errorText)) return;
  log.warn("[opencode-claude] Claude session lost; clearing stored binding", {
    conversationKey,
  });
  clearForeignSessionId(conversationKey);
}

type MapState = {
  stopReason: string | null;
  refusalNoted?: boolean;
  refusalText?: string;
  shownNotices?: Set<string>;
  producedContent?: boolean;
  heldThinking?: { index: number; text: string; narration: boolean; first: boolean };
};

/**
 * Opus 5.5 sends its pre-tool-call update as a thinking block whose opaque
 * signature is tagged "narration". If that tag ever changes it stays reasoning.
 */
function isNarrationSignature(signature: unknown): boolean {
  return typeof signature === "string" && Buffer.from(signature, "base64").subarray(0, 64).includes("narration");
}

export function finishReasonFor(stopReason: string | null | undefined): string {
  if (stopReason === "max_tokens") return "length";
  if (stopReason === "refusal") return "content_filter";
  return "stop";
}

function refusalNote(state: MapState): string | null {
  if (state.stopReason !== "refusal" || state.refusalNoted) return null;
  state.refusalNoted = true;
  return "\n[refusal] Claude declined to answer this request.\n";
}

export function refusalText(event: Record<string, unknown>): string {
  const explanation = typeof event.api_refusal_explanation === "string" ? event.api_refusal_explanation.trim() : "";
  const content = typeof event.content === "string" ? event.content.trim() : "";
  const category = typeof event.api_refusal_category === "string" ? ` (${event.api_refusal_category})` : "";
  const why = explanation || content;
  return `Claude declined this request${category}${why ? `: ${why}` : "."}`;
}

function cliNotice(event: Record<string, unknown>, state?: MapState): string | null {
  let key: string | null = null;
  let text: string | null = null;
  if (event.subtype === "notification" && (event.priority === "high" || event.priority === "immediate") && typeof event.text === "string" && event.text.trim()) {
    text = event.text.trim();
    key = `notification:${typeof event.key === "string" ? event.key : text}`;
  } else if (event.subtype === "informational" && event.level === "warning" && typeof event.content === "string" && event.content.trim()) {
    text = event.content.trim();
    key = `informational:${text}`;
  }
  if (!key || !text) return null;
  if (state) {
    state.shownNotices ??= new Set();
    if (state.shownNotices.has(key)) return null;
    state.shownNotices.add(key);
  }
  return `\n[claude-code] ${text}\n`;
}

export function apiRetryNote(event: Record<string, unknown>): string {
  const status = typeof event.error_status === "number" ? event.error_status : null;
  const what = status ? `Anthropic returned ${status}` : "Connection to Anthropic failed";
  const delay = Number(event.retry_delay_ms);
  const wait = Number.isFinite(delay) && delay >= 1000 ? ` in ${Math.round(delay / 1000)}s` : "";
  const attempt = Number(event.attempt);
  const max = Number(event.max_retries);
  const count = Number.isFinite(attempt) && Number.isFinite(max) && max > 0 ? ` (attempt ${attempt}/${max})` : "";
  return `\n[api] ${what}, retrying${wait}${count}\n`;
}

/**
 * Map Claude Agent SDK events to OpenAI-style deltas.
 *
 * Prefer `stream_event` content_block_delta for text/reasoning. Full
 * `assistant` message payloads repeat the same content after partials and
 * would double-print if both were forwarded.
 */
function mapSdkEvent(event: unknown, state?: MapState): MappedEvent {
  if (!event || typeof event !== "object") return { kind: "ignore" };
  const e = event as Record<string, unknown>;

  if (e.type === "__park__" && Array.isArray(e.tools)) {
    if (state) state.producedContent = true;
    return { kind: "park", tools: e.tools as ParkedToolCall[] };
  }

  // Structured subscription limit telemetry from the Agent SDK — record for
  // the /v1/rate-limit counter; surface a note only on meaningful changes.
  // The note decision must use THIS event's own payload (fresh), never
  // merged store history — see maybeRateLimitNote.
  if (e.type === "rate_limit_event") {
    const rawInfo =
      e.rate_limit_info && typeof e.rate_limit_info === "object"
        ? (e.rate_limit_info as Record<string, unknown>)
        : undefined;
    const state = recordRateLimitInfo(rawInfo);
    const note = maybeRateLimitNote(state, rawInfo);
    return note ? { kind: "reasoning", text: note } : { kind: "ignore" };
  }

  if (e.type === "system" && e.subtype === "api_retry") {
    return { kind: "reasoning", text: apiRetryNote(e) };
  }

  if (e.type === "system" && e.subtype === "model_refusal_no_fallback") {
    const text = refusalText(e);
    if (state) {
      state.refusalNoted = true;
      state.refusalText = text;
    }
    return { kind: "reasoning", text: `\n[refusal] ${text}\n` };
  }

  if (e.type === "system") {
    const notice = cliNotice(e, state);
    if (notice) return { kind: "reasoning", text: notice };
  }

  if (e.type === "system" && e.subtype === "model_refusal_fallback") {
    const from = typeof e.original_model === "string" ? e.original_model : "selected model";
    const to = typeof e.fallback_model === "string" ? e.fallback_model : "another model";
    const category =
      typeof e.api_refusal_category === "string"
        ? ` (${e.api_refusal_category})`
        : "";
    return {
      kind: "reasoning",
      text: `[model] ${from} declined this request${category}; ${to} answered.\n`,
    };
  }

  // Auto-compact boundary — surface as a short reasoning note for the UI.
  if (e.type === "system" && e.subtype === "compact_boundary") {
    return {
      kind: "reasoning",
      text: formatCompactNote(e.compact_metadata),
    };
  }

  if (e.type === "system" && e.status === "compacting") {
    return { kind: "reasoning", text: "[compact] Compacting context…\n" };
  }

  // stream_event / partial message deltas (authoritative while streaming)
  if (e.type === "stream_event" && e.event && typeof e.event === "object") {
    const ev = e.event as Record<string, unknown>;
    if (ev.type === "message_delta" && state && !e.parent_tool_use_id) {
      const delta = ev.delta;
      if (delta && typeof delta === "object") {
        const stopReason = (delta as Record<string, unknown>).stop_reason;
        if (typeof stopReason === "string") state.stopReason = stopReason;
      }
    }
    // message_start / message_delta carry each API call's usage; the delta
    // holds the final output_tokens the assistant event does not have yet.
    const streamUsage = usageFromStreamEvent(event);
    if (streamUsage) return { kind: "usage-stream", usage: streamUsage };
    // The narration comes in one burst, so a thinking block is held until its
    // signature arrives. Block 0 is narration when Claude goes straight to a
    // tool; it is released as reasoning on its second delta, so real thinking
    // still streams live.
    const held = state && !e.parent_tool_use_id && state.heldThinking?.index === ev.index ? state.heldThinking : undefined;
    if (
      ev.type === "content_block_start" &&
      state &&
      !e.parent_tool_use_id &&
      typeof ev.index === "number" &&
      (ev.content_block as { type?: unknown } | undefined)?.type === "thinking"
    ) {
      state.heldThinking = { index: ev.index, text: "", narration: false, first: ev.index === 0 };
      return { kind: "ignore" };
    }
    if (ev.type === "content_block_stop" && held && state) {
      state.heldThinking = undefined;
      if (!held.text) return { kind: "ignore" };
      if (!held.narration) return { kind: "reasoning", text: held.text };
      state.producedContent = true;
      return { kind: "text", text: held.text };
    }
    if (ev.type === "content_block_delta" && ev.delta && typeof ev.delta === "object") {
      const delta = ev.delta as Record<string, unknown>;
      if (delta.type === "text_delta" && typeof delta.text === "string") {
        if (state && delta.text) state.producedContent = true;
        return { kind: "text", text: delta.text };
      }
      if (
        (delta.type === "thinking_delta" || delta.type === "reasoning_delta") &&
        typeof (delta.thinking ?? delta.text) === "string"
      ) {
        const text = String(delta.thinking ?? delta.text);
        if (held && held.first && held.text) {
          state!.heldThinking = undefined;
          return { kind: "reasoning", text: held.text + text };
        }
        if (held) {
          held.text += text;
          return { kind: "ignore" };
        }
        return { kind: "reasoning", text };
      }
      if (delta.type === "signature_delta" && held) {
        held.narration = isNarrationSignature(delta.signature);
      }
    }
    return { kind: "ignore" };
  }

  // Assistant messages: skip text/thinking replay (already streamed via
  // stream_event). Tool-use blocks are handled by the MCP park path. Usage
  // IS forwarded: each assistant event carries one API call's usage, which
  // is the only usage signal available for parked (tool-call) turns — their
  // `result` event only arrives after the final continuation.
  if (e.type === "assistant") {
    const message =
      e.message && typeof e.message === "object"
        ? (e.message as Record<string, unknown>)
        : null;
    const usage = usageFromAssistantEvent(event);
    // During a multi-step Agent SDK run, Claude can exhaust the subscription
    // on the API call after a tool result. The CLI emits that as a synthetic
    // assistant message (`error: "rate_limit"`) before the terminal result.
    // Record it immediately: the HTTP response is already streaming, so only
    // this event can activate the shared countdown/gate in time.
    const errorText = assistantErrorText(e);
    if (errorText) {
      const limited = recordRateLimitErrorText(errorText);
      let note = errorText;
      const until = limited?.limitedUntil ?? limited?.resetsAt;
      if (until !== undefined) {
        const wait = formatResetCountdown(Math.max(0, until - Date.now()));
        note = `${errorText} · limit resets in ${wait}${
          limited?.resetsAt
            ? ` (${new Date(limited.resetsAt).toISOString()})`
            : ""
        }`;
      }
      return { kind: "error", text: note, usage };
    }
    if (usage) {
      return {
        kind: "usage-delta",
        usage,
        messageId: typeof message?.id === "string" ? message.id : null,
      };
    }
    return { kind: "ignore" };
  }

  if (e.type === "result") {
    // result.usage is the per-turn snapshot; modelUsage is cumulative for
    // the whole query and only donates the per-model breakdown.
    const turnUsage = usageFromSdkTurnResult(event);
    const accountingUsage = usageFromSdkResult(event);
    const usage = turnUsage
      ? {
          ...turnUsage,
          ...(accountingUsage?.model_usage !== undefined
            ? { model_usage: accountingUsage.model_usage }
            : {}),
        }
      : accountingUsage;
    if (state && typeof e.stop_reason === "string") state.stopReason = e.stop_reason;
    const overloaded = overloadedResultText(e);
    if (overloaded && !state?.producedContent) return { kind: "error", text: overloaded, usage };
    if (e.is_error) {
      const text = resultErrorText(e);
      // Hard subscription limit? Record it so the gate + counter activate.
      const limited = recordRateLimitErrorText(text);
      let note = text;
      if (limited?.limited) {
        const until = limited.limitedUntil ?? limited.resetsAt;
        if (until !== undefined) {
          const wait = formatResetCountdown(Math.max(0, until - Date.now()));
          note = `${text} · limit resets in ${wait}${
            limited.resetsAt
              ? ` (${new Date(limited.resetsAt).toISOString()})`
              : ""
          }`;
        }
      }
      return { kind: "error", text: note, usage };
    }
    if (usage) return { kind: "usage", usage };
    return { kind: "ignore" };
  }

  // Fallback for SDK builds that emit bare text deltas without stream_event
  if (typeof e.text === "string" && e.type === "text_delta") {
    if (state && e.text) state.producedContent = true;
    return { kind: "text", text: e.text };
  }

  return { kind: "ignore" };
}
