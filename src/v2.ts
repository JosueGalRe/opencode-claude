/**
 * OpenCode V2 plugin: registers the claude-code provider against the local
 * proxy and relays Claude CLI sign-in as an OAuth-shaped integration method.
 * The V1 implementation stays on the default export's `server` (see
 * index.ts); the two APIs share nothing but the proxy and the auth relay.
 */
import { closeSync, mkdirSync, openSync, statSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  Credential,
  Integration,
  Model,
  Plugin,
  Provider,
} from "@opencode/plugin";
import {
  DIRECTORY_HEADER,
  EFFORT_HEADER,
  PROVIDER_ID,
  PROXY_TOKEN_HEADER,
  REQUEST_KIND_HEADER,
  SESSION_HEADER,
  SYSTEM_PREPARED_HEADER,
} from "./constants.js";
import { hasInstructionSources, systemContextFromParts } from "./system-context.js";
import { detectClaudeCode } from "./detect.js";
import { deleteBridgesByConversation } from "./bridge-pool.js";
import { resolveClaudeCli } from "./executable-path.js";
import { log } from "./log.js";
import {
  encodeClaudeModelSelection,
  resolveClaudeModelSelection,
} from "./model-selection.js";
import { getClaudeModels, refreshClaudeModels, type ClaudeModel } from "./models.js";
import { listClaudeSupportedModels } from "./query.js";
import {
  acquireProxy,
  getClaudeProxyBaseUrl,
  getProxyAuthToken,
  releaseProxy,
  startProxy,
} from "./proxy.js";

const AUTH_METHOD_ID = "claude-cli";
const PROVIDER_PACKAGE = "@opencode/ai/providers/openai-compatible";
const CONNECTION_MARKER = "managed-by-claude-code-cli";
const CONNECTION_TTL_MS = 365 * 24 * 60 * 60 * 1_000;

function connectionMarker(): Credential.OAuth {
  return Credential.OAuth.make({
    type: "oauth",
    methodID: Integration.MethodID.make(AUTH_METHOD_ID),
    access: CONNECTION_MARKER,
    refresh: CONNECTION_MARKER,
    expires: Date.now() + CONNECTION_TTL_MS,
  });
}

async function requireLoginSuccess(result: { type: string }) {
  if (result.type !== "success") {
    throw new Error("Claude Code CLI sign-in failed");
  }
  return connectionMarker();
}

const CLI_CONNECTION_CLAIM_MS = 10 * 60 * 1_000;

/**
 * V2 counts the provider as connected only with a saved credential, and
 * hosts go by that: OpenChamber shows Claude usage only for a connected
 * Claude provider. The CLI owns the sign-in, so a signed-in CLI with nothing
 * saved gets the same marker the sign-in method saves. Every location loads
 * its own copy of the plugin, often several at once and in more than one
 * process, so a lock file lets only one of them connect.
 */
export function claimCliConnection(): boolean {
  const base = process.env.XDG_DATA_HOME || join(homedir(), ".local", "share");
  const path = join(base, "opencode-claude", "cli-connection.lock");
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  try {
    if (Date.now() - statSync(path).mtimeMs < CLI_CONNECTION_CLAIM_MS) return false;
    unlinkSync(path);
  } catch (err) {
    if ((err as { code?: unknown }).code !== "ENOENT") throw err;
  }
  try {
    closeSync(openSync(path, "wx"));
    return true;
  } catch (err) {
    if ((err as { code?: unknown }).code === "EEXIST") return false;
    throw err;
  }
}

async function authorizeWithClaudeCli() {
  const { buildAuthMethods } = await import("./index.js");
  // Presence only: the chosen method's authorize runs the full detection.
  const authorization = await buildAuthMethods(
    (await resolveClaudeCli()) !== null,
    process.cwd(),
  )[0]!.authorize();
  if (authorization.method === "code") {
    return {
      url: authorization.url,
      instructions: authorization.instructions,
      mode: "code" as const,
      callback: async (code: string) =>
        requireLoginSuccess(await authorization.callback(code)),
    };
  }
  return {
    url: authorization.url,
    instructions: authorization.instructions,
    mode: "auto" as const,
    callback: authorization.callback().then(requireLoginSuccess),
  };
}

/** OpenCode keeps this share of the window free before it compacts. */
const COMPACTION_RESERVE_SHARE = 0.15;

/**
 * The `compactAt` plugin option: compact a chat at about this many tokens
 * instead of near a 1M window. OpenCode compacts when the prompt reaches its
 * input limit minus a reserve, so the input limit is set to put that point
 * here. The context window stays the model's own; smaller models are left
 * alone.
 */
export function compactionInputLimit(model: ClaudeModel, compactAt: unknown): number | undefined {
  if (typeof compactAt !== "number" || !Number.isFinite(compactAt) || compactAt <= 0) return undefined;
  const input = Math.round(compactAt / (1 - COMPACTION_RESERVE_SHARE));
  return input < model.contextWindow ? input : undefined;
}

export function toModelInfo(definition: ClaudeModel, compactAt?: unknown): Model.Info {
  const input = compactionInputLimit(definition, compactAt);
  return {
    id: Model.ID.make(definition.id),
    modelID: Model.ID.make(definition.id),
    providerID: Provider.ID.make(PROVIDER_ID),
    name: definition.name,
    // OpenCode picks the title model by family (Model.small). Only Haiku 5
    // gets one: 4.5 would be picked first, and a claude-* family on the others
    // caps their window at 432k in newer OpenCode, overriding `compactAt`.
    ...(definition.id.startsWith("claude-haiku-5") ? { family: Model.Family.make("claude-haiku") } : {}),
    capabilities: {
      tools: true,
      input: ["text", "image", "pdf"],
      output: ["text"],
    },
    variants: definition.efforts.map((effort) => ({
      id: Model.VariantID.make(effort),
    })),
    time: { released: 0 },
    cost: [],
    status: "active",
    enabled: true,
    // No input limit by default: V2 compacts at (input || context) minus its
    // own reserve, so a 900k input compacted 1M chats at 81%, not 90%.
    // `compactAt` sets one on purpose.
    limit: {
      context: definition.contextWindow,
      output: definition.maxTokens,
      ...(input ? { input } : {}),
    },
  };
}

export const setupV2: Plugin.Plugin["setup"] = async (ctx) => {
  await acquireProxy();
  const eventController = new AbortController();
  try {
    await ctx.provider.transform((editor) => {
      editor.add({
        info: {
          id: Provider.ID.make(PROVIDER_ID),
          name: "Claude Code",
          activation: "enabled",
          package: PROVIDER_PACKAGE,
          integrationID: Integration.ID.make(PROVIDER_ID),
          // The proxy secret travels both as the API key and as a header
          // (model.request below): the saved connection-marker credential can
          // take over the Authorization header, the dedicated header cannot.
          settings: {
            apiKey: getProxyAuthToken(),
            baseURL: getClaudeProxyBaseUrl(),
          },
        },
        models: getClaudeModels().map((model) =>
          toModelInfo(model, (ctx.options as { compactAt?: unknown } | undefined)?.compactAt),
        ),
      });
    });
    void refreshClaudeModels(listClaudeSupportedModels)
      .then(async (changed) => { if (changed) await ctx.provider.reload(); })
      .catch((error: unknown) =>
        log.warn("[opencode-claude] could not read the model list from Claude Code", error),
      );

    await ctx.integration.transform((editor) => {
      editor.update(PROVIDER_ID, (integration) => {
        integration.name = "Claude Code";
      });
      editor.method.update({
        integrationID: PROVIDER_ID,
        method: {
          id: AUTH_METHOD_ID,
          type: "oauth",
          label: "Sign in with Claude Code CLI",
        },
        authorize: authorizeWithClaudeCli,
        refresh: async (credential) => {
          if (!(await detectClaudeCode()).loggedIn) {
            throw new Error(
              "Claude Code CLI is not signed in. Run `claude auth login --claudeai`.",
            );
          }
          return { ...credential, expires: Date.now() + CONNECTION_TTL_MS };
        },
        label: () => "Claude Code CLI",
      });
    });
    void (async () => {
      if (await ctx.integration.connection.active(Integration.ID.make(PROVIDER_ID))) return;
      if (!claimCliConnection()) return;
      if (!(await detectClaudeCode()).loggedIn) return;
      // An "auto" attempt settles on its own: V2 saves the marker once the callback resolves.
      await ctx.integration.oauth.connect({ integrationID: PROVIDER_ID, methodID: AUTH_METHOD_ID });
    })().catch((error: unknown) =>
      log.warn("[opencode-claude] could not connect the Claude Code provider", error),
    );

    // Read the system prompt by structure before OpenCode joins it into one
    // string; the proxy forwards the result as is. Titles carry only the
    // title agent's prompt and keep the proxy's handling.
    const prepareSystem = async (event: {
      agent: string;
      system: Array<{ type: "text"; text: string; metadata?: Record<string, unknown> }>;
      tools: Record<string, unknown>;
    }) => {
      // Before 2.2.3 the sources carry no keys, and guessing them by wording
      // risks forwarding the <env> block that gets the request rejected.
      if (!hasInstructionSources(event.system)) {
        throw new Error("opencode-claude needs OpenCode 2.2.3 or later.");
      }
      const agent = await ctx.agent.get({ agentID: event.agent });
      const text = systemContextFromParts(
        event.system,
        agent.data.system ?? "",
        Object.keys(event.tools),
        ctx.location.directory,
      );
      event.system = text ? [{ type: "text", text }] : [];
    };
    for (const name of ["context", "compaction", "generate"] as const) {
      await ctx.session.hook(name, prepareSystem, { providerID: PROVIDER_ID });
    }

    await ctx.session.hook("model.request", async (event) => {
      if (event.model.providerID !== PROVIDER_ID) return;
      await startProxy();
      event.baseURL = getClaudeProxyBaseUrl();
      event.headers[EFFORT_HEADER] = encodeClaudeModelSelection(
        resolveClaudeModelSelection(event.model.id, event.model.variant),
      );
      event.headers[PROXY_TOKEN_HEADER] = getProxyAuthToken();
      if (event.kind !== "title") event.headers[SYSTEM_PREPARED_HEADER] = "1";
      // A stateless generate.text call has no session; never send "undefined".
      if (event.sessionID) event.headers[SESSION_HEADER] = event.sessionID;
      event.headers[DIRECTORY_HEADER] = encodeURIComponent(ctx.location.directory);
      event.headers[REQUEST_KIND_HEADER] = event.kind;
    });
    // A parked turn has no HTTP request to cancel when its session stops.
    void (async () => {
      try {
        for await (const event of ctx.event.subscribe({ signal: eventController.signal })) {
          if (
            event.type === "session.execution.interrupted" ||
            event.type === "session.execution.failed"
          ) {
            deleteBridgesByConversation(event.data.sessionID);
          }
        }
      } catch (error) {
        if (!eventController.signal.aborted) {
          log.warn("[opencode-claude] session event stream failed", error);
        }
      }
    })();
  } catch (error) {
    eventController.abort();
    await releaseProxy();
    throw error;
  }
  return async () => {
    eventController.abort();
    await releaseProxy();
    log.info("[opencode-claude] V2 plugin unloaded");
  };
};

export const claudeCodePluginV2 = Plugin.define({
  id: "opencode-claude",
  setup: setupV2,
});
