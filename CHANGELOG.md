# Changelog

## 0.18.0 - 2026-12-15

- **Titles run on Haiku 5.5**: OpenCode V2 picks the model for session
  titles by family, and no `claude-code` model had one, so titles ran on
  the chat's own model. Haiku 5 models now have the `claude-haiku` family,
  as in OpenCode's built-in Claude Agent provider. The other models keep
  none: in newer OpenCode a `claude-*` family caps the window at 432k,
  which would override `compactAt`.
- **Chats keep resuming after an account switch**: since Claude Code
  2.1.341 a headless CLI stops before resuming a session another account
  or API key started (rolling out), so a chat begun on another account
  could no longer continue. Claude Code now runs with
  `CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG=1`.

## 0.17.0 - 2026-12-09

- **Claude usage shows in OpenChamber again**: OpenChamber 2.9.1 shows
  Claude usage only while OpenCode has a saved Claude credential, and the
  `claude-code` provider works without one, so a CLI that was never
  connected through **Sign in with Claude Code CLI** left the usage card
  empty. On V2, a signed-in CLI with no saved connection now gets the same
  secret-free marker on startup. A lock file in the plugin's data
  directory lets only one copy save it when several locations or OpenCode
  servers load the plugin at once.

## 0.16.0 - 2026-12-01

- **Files Claude can't read no longer fail the turn**: an attachment or a
  tool result file that was neither a PDF nor a PNG, JPEG, GIF or WebP
  image went to Claude as a `document` or `image` block with its own media
  type (SVG, BMP, CSV…), and the API rejected the whole request. It now
  becomes a note, `[name (type) was left out: Claude Code cannot read this
  file type.]`, as in OpenCode's built-in Claude Agent provider.
- **Stale thinking dropped when the prompt or tools change**: OpenCode
  changes the system prompt and tools mid-session (switching agents,
  editing instructions), and Claude Code replayed thinking tied to the old
  ones, which the API rejects. Claude Code now runs with
  `CLAUDE_CODE_POLISHED_DEWDROP=drop`, as the built-in provider does.
- **Install from GitHub without building**: releases push the built plugin
  to the `release` branch. `"plugins": ["github:JosueGalRe/opencode-claude#release"]`
  installs it in V2, which checks the branch for a new release on startup
  and every 24 hours. Each GitHub release also attaches the single file
  `opencode-claude.js`. Releases no longer publish to npm.
- **Runs on OpenCode servers started by Node**: OpenChamber web starts
  `opencode serve` from Node, where the plugin failed to load with
  `ReferenceError: Bun is not defined` because the proxy listened with
  `Bun.serve`. Under Node it now listens with `node:http`, streams SSE the
  same way and stops the Claude turn when OpenCode disconnects. Under Bun
  nothing changes.
- **Background compaction no longer interrupts the turn**: with V2's
  `experimental.background_compaction`, OpenCode writes the summary while
  the turn goes on, starting 60k tokens before the ceiling (~340k with
  `compactAt: 400000`). The plugin treated every summary as a compaction
  that had already happened: it stopped the chat's running turn ("The
  Claude turn was interrupted.") and dropped its Claude session. A summary
  that leaves out the turn's parked step now leaves the turn running and
  reads the history as text. The request that later carries the swapped-in
  summary no longer matches the session, so that request stops the turn
  and rebuilds it from the compacted history, mid-turn included.
- **Interrupted turns no longer force an early compaction**: when a turn
  that had already made several API calls was interrupted, its last
  response carried no call of its own, and the plugin reported the usage of
  Claude Code's final result, which sums every call of the turn. OpenCode
  read that sum as the context size (1–12M on a 340k context) and compacted
  on the next message, well before `compactAt`. Such a response now reports
  no usage, and OpenCode measures from the last response that had a call.
- **V2 system prompt read by structure, OpenCode V2 ≥ 2.2.3 required**: the
  stock prompt, `# Your Model`, date and `<env>` used to be cut from the
  joined system prompt by their wording and order, which broke on every V2
  layout change (2.0.19 moved the env block, 2.2.1 renamed the Code Mode
  heading), and a wording change would have silently dropped AGENTS.md,
  skills and the Code Mode catalog. The V2 plugin now does it in OpenCode's
  `context`/`compaction`/`generate` hooks, before the parts are joined: the
  role comes from the agent's own prompt, and instruction sources are
  dropped by key (`core/date`, `core/environment`; `core/codemode` unless
  `execute` is offered), as OpenCode's Claude Agent provider does. A custom
  agent prompt that opens like the stock one is no longer dropped, one with
  its own `# Your Model` heading no longer lets the real model section
  through (400), and AGENTS.md lines quoting `Today's date:` or an `<env>`
  block are kept. Keyed sources arrived in OpenCode 2.2.3; on older V2 the
  plugin now fails the request with a message saying so. V1 is unchanged.
- **Fable 5.2 in the fallback model list**: Claude Code's model list
  already offers `claude-fable-5-2` (1M); it is now also listed before the
  list is read or when the CLI is missing.
- **Titles work with a login set in Claude Code's settings**: titles, other
  one-shot utility turns and the model list run Claude Code without its
  settings files, so a login configured only in the `env` of
  `~/.claude/settings.json` (a gateway's `ANTHROPIC_BASE_URL` and
  `ANTHROPIC_AUTH_TOKEN`) never reached them, and titles failed with "Not
  logged in" while chats worked. Those turns now get that file's `env` block
  (`$CLAUDE_CONFIG_DIR` is honored), as chats do, so Bedrock, Vertex, proxy
  and CA settings there reach them too; nothing else from the file.
  Credentials in OpenCode's own environment are still ignored. A login
  through `apiKeyHelper` or project settings still doesn't reach titles.
- **No silent non-streaming retry**: when a stream broke partway, Claude
  Code re-sent the request without streaming, and the plugin, which reads
  Claude's text only from the stream, never passed that answer on. Claude
  Code now runs with `CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK=1`, so the
  failure shows up as an error instead, as in OpenCode's built-in Claude
  Agent provider.
- **Long tool results reach Claude whole**: Claude Code caps an MCP tool
  result at 25000 tokens and at 50,000 characters, and past either it saved
  the result to a file and handed Claude only its path, which it can't read
  with the built-in tools off (seen twice with ~51k-character OpenCode
  results). Claude Code now runs with `MAX_MCP_OUTPUT_TOKENS=200000` unless
  you set it, and every bridged tool declares
  `_meta["anthropic/maxResultSizeChars"]: 500000`, so OpenCode's own
  truncation is the one that applies.
- **`compactAt` option to compact 1M chats earlier** (ported from upstream
  1.6.1, OpenCode V2): OpenCode compacts a 1M chat near 850K tokens, and
  every step of a long chat re-reads all of it. With `compactAt` in the
  plugin options, the plugin reports an input limit that puts OpenCode's
  compaction point at about that size. The context window stays 1M, and
  smaller models are left alone.
- **Opus 5.x and Fable 5.x are listed under their plain ids** (ported from
  upstream 1.6.1): they were offered only as `[1m]` variants, but the CLI's
  model registry marks them native 1M and lists them without the suffix. The
  ids are now `claude-opus-5-5`, `claude-fable-5-1` and so on (Fast entries
  `claude-opus-5-5:fast`), still at 1M. Configs, agents and saved sessions on
  `claude-opus-5-5[1m]` or `claude-fable-5-1[1m]` must pick the model again.
- **Tool results sent as JSON-encoded parts reach Claude as images and
  text** (ported from upstream 1.6.1): OpenCode 2.x can carry a tool's
  output parts JSON-encoded in the message string, and relayed as text an
  image became base64 Claude couldn't see. That exact shape is decoded for
  parked results, rebuilt tool steps and transferred history; file parts
  with a `uri` are read too.
- **Switching back to Claude after another model's tool step keeps its
  work** (ported from upstream 1.6.1): when the other model's last step was
  an answered tool call, the plugin took that step for Claude's own. Claude
  resumed without the other model's turns and was told the relayed calls
  were its own. The turns it missed are handed over for a rebuilt tool step
  too, and the step is relayed as the other model's.
- **Cache warming no longer runs Claude turns** (ported from upstream
  1.6.1): with OpenCode's `"warming": true`, an idle chat gets a generate
  ping every 4 minutes for 30 minutes after each turn. Through the plugin
  each ping was a fresh Claude turn with the whole history copied in, and it
  warmed nothing the chat's own turns reuse. The plugin now answers
  OpenCode's keep-alive prompt with `OK` itself; other generate requests
  still run.
- **OpenCode 2.2.1's Code Mode catalog is recognized again**: 2.2.1 heads
  the tool listing `## Code Mode tools (call only inside \`execute\`)`
  instead of `## Available tools`. The plugin no longer found the catalog,
  so it stayed in the forwarded OpenCode context: without the note that
  `execute` is `mcp__opencode__execute`, and even on turns where `execute`
  isn't bridged. Both headings are accepted.
- **Turns report the plugin's own name, not `sdk-ts`**: left unset,
  Claude Code's entrypoint is `sdk-ts`, and several controlled A/B tests in
  anthropics/claude-code#97074 measure `sdk-*` turns using the 5-hour window
  about twice as fast per token as other clients. Every `claude` process the
  plugin starts now runs with `CLAUDE_CODE_ENTRYPOINT=josuegalre-opencode-claude`,
  replacing an inherited value; `OPENCODE_CLAUDE_ENTRYPOINT` picks another
  (`sdk-ts` restores the SDK's). The name is the plugin's own, never another
  client's (`cli`, `claude-vscode`). Whether Anthropic intends the `sdk-*`
  weighting is not stated, so this may change.
- **The update before a tool call shows as text when it opens the reply**
  (ported from upstream 1.6.0): the narration fix only held thinking blocks
  after the first, so when Opus 5.5 went straight to a tool (a question to
  you, for example) its update landed in the collapsed Thinking block and
  the tool call appeared with no explanation. The first thinking block is
  held too and released as reasoning on its second delta, so real thinking
  still streams live.
- **Session titles follow the host's title prompt** (ported from upstream
  5d65720, after 1.5.0): OpenCode sends its title agent's system prompt with every title
  request, and OpenChamber replaces it with its own title style. The plugin
  dropped it and used a fixed 3-7 word template, so Claude sessions got long,
  summary-like titles and `agents.title.system` had no effect. The host's
  prompt now leads the title turn; the fixed template is the fallback for
  requests without one.
- **Fast mode** (ported from upstream 1.5.0): models the CLI marks
  `supportsFastMode` (today Opus 5.5, Opus 5 and Opus 4.8) get a separate
  "Fast" entry in the model picker, `<id>:fast`. It runs chat turns on the
  same model with the SDK's `fastMode` opt-in; titles and summaries stay at
  normal speed. Fast turns draw your plan limits faster, not extra usage; if
  fast mode isn't available on your account, the turn runs at normal speed
  and the log says why.
- **Messages sent mid-turn arrive as yours, not as tool output** (ported
  from upstream 1.5.0): a message you sent while Claude ran a tool was
  appended to that tool's result as a `<system-reminder>`, and Claude may
  read tool output as an injected instruction. A chat turn with tools now
  keeps its input open until its result, and the message goes in as a user
  message with priority `next`; Claude Code queues it and shows it to Claude
  the way it does natively for a message typed while a tool runs. The tool
  result is the fallback when the turn's input is already closed.
- **Tool calls with string-encoded arguments work** (ported from upstream
  1.5.0): Claude sometimes sends a typed argument as its string encoding
  (`"true"`, `"300000"`, a JSON array), and the bridge rejected the call with
  -32602 before OpenCode saw it. Such strings are decoded to the declared
  type before validation; values that don't decode are still rejected.
- **Session titles in your language** (ported from upstream 1.5.0): titles
  are written in the language of the request.
- **Project folders with non-ASCII names work** (ported from upstream
  1.5.0): the project directory travels to the proxy in a header, and
  `fetch` rejects header values outside Latin-1, so a folder named in
  Cyrillic, Chinese or with an accent like `canción` broke every request.
  The header is now URI-encoded.
- **Session context updates during a tool call are no longer passed off as
  your message** (ported from upstream 1.4.2): OpenCode sends a changed
  session context entry (OpenChamber's guidance, notes, memory, checkout) as
  `<system-update>` user text. While a tool ran, it was forwarded inside the
  "the user sent the following message(s)" reminder; where the tool result
  still carries mid-turn messages (see above), it now goes there as is. The
  context itself already reached Claude here: it sits
  among the V2 instruction sources the plugin forwards.
- **Full tool instructions** (ported from upstream 1.4.2): Claude Code cuts
  MCP tool descriptions at 4096 characters (2048 before 2.1.296), so long
  OpenCode and OpenChamber tools lost their last rules. Claude Code now runs
  with `CLAUDE_CODE_MAX_MCP_DESCRIPTION_LENGTH=8192` unless you set it, and
  the subagent list is moved to the front only past that limit.
- **Sonnet 5 and 5.5 have their full 1M window** (ported from upstream
  1.4.2): the plain ids were listed at 200K next to a "(1M)" entry, so a
  chat on plain Sonnet compacted around 180K. The CLI's model registry marks
  both native 1M, like Haiku 5.5. The "(1M)" entries are gone: sessions on
  `claude-sonnet-5[1m]` or `claude-sonnet-5-5[1m]` must pick the model again.
- **Compaction no longer tells Claude you rejected its tool calls** (ported
  from upstream 1.4.1): compacting a chat stops its parked turn, and the CLI
  records the pending calls as rejected and the request as interrupted by
  the user. The summary resumed after those entries and could pass that on
  as your decision. Its prompt now says the plugin stopped the turn and
  relays the results OpenCode already has for that step.
- **Works as root** (ported from upstream 1.4.1): turns with OpenCode tools
  ran Claude Code with `bypassPermissions`, which the CLI refuses as root.
  They now use `dontAsk` with the bridged tools allowed; anything else is
  refused, as before.
- **Parallel generate calls no longer cancel each other** (ported from
  upstream 1.4.1): a title or generate call without a session was keyed by
  the first 200 characters of its prompt, so plugins running several
  `generate.text` calls with the same instructions got "ended the turn
  without any output" on all but one. Each such call now gets its own key,
  and the V2 hook no longer sends a session header when there is no session.
- **Haiku 5.5 has its full 1M window** (ported from upstream 1.4.1): it was
  listed at 200K and compacted early. The CLI's model registry marks it
  native 1M (no `[1m]` variant), like Opus 4.8.
- **Opus 5.5's update before a tool call shows as a message, not thinking**:
  Opus 5.5 sends it as a second thinking block whose signature is tagged
  `narration`, so it landed in the Thinking panel. Thinking blocks after the
  first are now held until their signature arrives and narration goes out
  as text; the first block still streams live as reasoning.
- **1M chats compact at 90% on V2, not 81%** (ported from upstream 1.4.0):
  the V2 provider set a 900k input limit on 1M models, and OpenCode 2.0.19+
  keeps 10% of that free on its own, so 1M chats compacted around 810k. The
  V2 models no longer set an input limit; V1 keeps it.
- Tool results in a history sent as text name their tool instead of an
  opaque call id (ported from upstream 1.4.0).
- Sonnet 5.5 and Haiku 5.5 are listed before the CLI reports its models, so
  a session on them doesn't ask to pick a model again on a cold start
  (ported from upstream 1.4.0).
- A signed-out Claude Code says to run `claude auth login` and send the
  message again; restarting OpenCode isn't needed (ported from upstream
  1.3.9).

- Long-context entitlement errors return 402 instead of a retryable error;
  even when wrapped in a 429, they no longer block other models through the
  global rate-limit gate.
- Sonnet 4.6 is now offered only at 200K: its `[1m]` variant bills extra
  usage beyond 200K. Sessions using `claude-sonnet-4-6[1m]` must re-pick a
  model; Sonnet 5/5.5 `[1m]` offer 1M without extra usage. Opus 4.6 now has
  both 200K and `[1m]` choices, so Pro users can select the 200K option.
- OpenCode V2 2.0.19+ context forwarding: V2 now renders the Code Mode
  catalog, MCP notes, skills and `Instructions from:` blocks before the date
  and `<env>`, so all of them were dropped and only plugin additions reached
  Claude. The stock model/date/env sections are now stripped wherever they
  sit, including the "is now" updates V2 sends as later system messages.
  The Code Mode catalog ends with its tool listing, whatever follows it
  (upstream #35).
- Instruction files Claude Code loads itself are no longer forwarded twice:
  `~/.claude/CLAUDE.md` and, in the working directory and its parents,
  `CLAUDE.md`, `CLAUDE.local.md`, `.claude/CLAUDE.md` and `AGENTS.md`, also
  through a symlink or as an identical copy. The global
  `~/.config/opencode/AGENTS.md` and files in `instructions` still go
  (ported from upstream 1.3.4), unless one of those files `@path`-imports
  them, which Claude Code expands itself (ported from upstream 1.3.8).
- **Branched or rewound Claude sessions resume through a fork** (ported from
  upstream 1.3.2): resume no longer uses `resumeSessionAt`, which only
  searches the chain the CLI picked and failed every message with "No
  message found with message.uuid" once another process left a side branch
  in the session file. When a branch follows the chat's last entry, or a
  revert, edit or retry goes back to an earlier turn, the session is forked
  at that entry and the fork resumed; turn boundaries keep the session they
  were recorded in, so rewinds work across forks. A failed fork, a missing
  entry, or a remaining "No message found" error transfers the history as
  text.
- Titles and other utility turns run without Claude Code's auto-memory
  notes, which it adds to every request even without setting sources: a
  title could name an unrelated project from them. Chat turns keep them
  (ported from upstream 1.3.6).
- **Turns survive a plugin reload** (ported from upstream 1.3.5): OpenCode
  reloads the plugin by unloading its copy and importing a fresh one (a
  rebuilt `dist`, a `package.json` write, an idle location closing). The
  unload stopped every turn waiting on a tool, which the CLI recorded as
  rejected by the user, and Claude stopped mid-command. Waiting turns now
  live in the process and stop only `OPENCODE_CLAUDE_RELOAD_GRACE_MS`
  (10 s) after the last plugin instance left, so the fresh copy resumes
  them; quitting OpenCode still closes their CLIs. A rebuilt tool step
  tells Claude an interruption came from the plugin, not the user.
- **Switching a chat to another model and back keeps the Claude session**
  (ported from upstream 1.3.7): the turns the other model answered used to
  drop the session and send the whole history as text. Now the session
  resumes and gets only the turns it missed, with the new message.
- **Compaction summaries cover the whole chat** (ported from upstream
  1.3.5): a summary read a text copy of the chat cut to 400k characters,
  with every tool result cut to 1000, so on long 1M chats it missed most of
  the conversation, uncached. It now resumes an in-memory fork of the chat's
  Claude session, cut where OpenCode's summarized part ends, with the chat
  turn's model, system prompt and tools, so it reads full tool results
  mostly from the prompt cache; nothing is written to the session. Without
  a session it can cut, or on a branched transcript, it reads the history
  as text sized to the model's window.
- **New sessions start from the prompt cache** (ported from upstream
  1.3.8): Claude Code's system prompt carried the working directory, memory
  path and git status, so every new chat and every subagent wrote all of it
  to the cache again. Chat turns now pass `excludeDynamicSections`, which
  moves those details to the first message. Open chats rewrite their cache
  once after the update. `OPENCODE_CLAUDE_DYNAMIC_SECTIONS=keep` restores
  the old layout.

## 0.15.0 - 2026-09-29

### Added

- **Native OpenCode V2 plugin** — one entrypoint serves both loaders: the
  default export carries the V2 `Plugin.define` definition and keeps the V1
  implementation as `server()`. On V2 the plugin registers the provider, the
  model catalog (input windows and effort variants) and the CLI sign-in
  itself, and its `model.request` hook stamps each request with the session,
  effort and directory. V1 needs OpenCode >= 1.18.29 (supersedes the
  beta-based approach of upstream #3).
- **Agent prompts and instructions reach Claude** — OpenCode's custom agent
  prompts, `Instructions from:` files, MCP notes and the skills list are
  appended to the Claude Code system prompt. On by default;
  `OPENCODE_CLAUDE_FORWARD_SYSTEM_CONTEXT=0` opts out. What is dropped on V2
  is under Fixes, "OpenCode V2 third-party rejection" (upstream #25, fixes
  #6).
- **Rebuild from host history** — a resumed Claude session replays its own
  transcript, so host-side rewrites (context-pruning plugins like DCP,
  message transforms) had no effect from turn 2 on, and turns after a
  compaction resumed the pre-compaction context. Each turn now fingerprints
  the prior messages; when they diverge, the Claude session is dropped and
  the host's history is transferred instead. Summary requests clear the
  binding outright. `OPENCODE_CLAUDE_HOST_TRANSCRIPT=0` turns the divergence
  check off; see Changed (upstream #5; compaction reset ported from the #11
  batch).
- **Parallel tool calls** — read-only tools are annotated `readOnlyHint` so
  the CLI starts them together, and all calls of one message reach OpenCode
  in a single `tool_calls` response, so subagents launched together run in
  parallel (upstream #26).
- **Mid-turn user messages** — a message sent while a turn is waiting on
  tools is delivered to Claude with the next tool result (upstream #23).
- **Full tool parameter schemas** — tools are bridged with their complete
  JSON Schema (descriptions, enums, nested item shapes, required fields)
  instead of a primitive type per field. Each converted schema is checked
  against the SDK first; one it cannot serialise falls back to the primitive
  mapping (upstream #24).
- **Input window for 1M models** — they declare a 900k input limit, so
  OpenCode auto-compacts before reaching the edge of the context (upstream
  #18).
- **Code-mode guidance for V2's `execute` tool** — when the host offers
  `execute`, bridged turns now tell Claude how to use it:
  `mcp__opencode__execute({ code })` runs JS in OpenCode's confined runtime,
  tools inside are called as `tools.<path>(input)` and discovered with the
  synchronous `search({ query })`; `fetch` works, imports/fs/timers don't.
  Verified live: Claude discovers the runtime catalog via `search` and
  composes calls through the bridge.
- **Single-file install on V2** — `dist/index.js` bundles its npm
  dependencies, so copied alone into `~/.config/opencode/plugins/` it loads
  without the checkout or `node_modules` (verified on V2 2.0.15, down to a
  live turn; V1 untested).
- **Models discovered from Claude Code** — the list comes from the CLI's
  `supportedModels()`, read through an idle SDK query that sends no prompt.
  It is cached in `~/.local/share/opencode-claude/models.json` and refreshed
  in the background at most every 10 minutes; V2 reloads the provider when
  it changes. A built-in list covers the time before the first answer and a
  missing CLI (ported from upstream 1.0–1.2).
- **`OPENCODE_CLAUDE_STOP_GRACE_MS`** — time an interrupted turn gets to
  record its interruption before its process is closed (default `2000`, `0`
  closes immediately) (ported from upstream 1.3.0).

### Changed

- **Model ids changed: pick your model again** — the aliases (`sonnet`,
  `opus`, `fable`, `haiku`) and the pinned ids without a suffix
  (`claude-opus-5-5`, `claude-fable-5-1`) are gone. Models are now concrete
  ids, with `[1m]` where Claude Code needs it for the 1M window
  (`claude-opus-5-5[1m]`, `claude-fable-5-1[1m]`). Configs, agents and saved
  sessions that name an old id must be re-pointed once. Names are derived
  from the id, and each model offers only the effort variants the CLI
  reports for it (ported from upstream 1.0–1.2).
- **`OPENCODE_CLAUDE_HOST_TRANSCRIPT=0` disables only content-divergence
  detection** — it used to mean "always resume". Reverts, edits and pinned
  resume stay active with it off (ported from upstream 1.3.0).

- **`dist/` is a single self-contained `index.js`** — `bun build` replaces
  tsc's per-module output and inlines the npm dependencies (~3 MB); `tsc`
  only typechecks (`--noEmit`), so the package ships no `.d.ts` files and
  no longer declares `types`.
- **`bun run build` no longer deletes `dist/` first** — V2 reloads the
  plugin as soon as `dist/index.js` disappears, so each build logged
  `failed to load plugin … ENOENT` until the new bundle was written, and a
  failed build would have left V2 without the plugin. The bundle is now
  overwritten in place.
- **Package renamed to `@josuegalre/opencode-claude`** — the fork's own npm
  name; `repository`, `homepage` and `bugs` point at
  `JosueGalRe/opencode-claude`, and `scripts/update-plugin.sh` checks the new
  name. `@openchamber/opencode-claude` on npm stays upstream's package.
- **Meta turns use a one-line system prompt** — titles, summaries and
  generate ran on the full Claude Code preset, kept to match the fingerprint
  Anthropic once required of subscription requests (anomalyco/opencode#7456).
  A one-line prompt is accepted today (checked live on Haiku 4.5 and Opus
  5.5) and cuts ~2-6k input tokens per meta turn (ported from upstream
  1.1.0).

### Security

- **Proxy requires a secret** — `POST /v1/chat/completions` now needs a
  per-process token (`Authorization: Bearer` or `x-opencode-claude-token`),
  injected by the plugin in both OpenCode V1 and V2; any local process or web
  page could previously drive Claude on the user's subscription. Requests with
  an `Origin` header get 403. A pinned port shares the token through a 0600
  file.
- **No auto-approved native tools** — a turn with no OpenCode tools ran
  Claude Code's built-in Bash/Edit/Write with every call allowed, bypassing
  OpenCode permissions. Native tools are now always disabled; tool-less turns
  run tool-less, and a tool bridge that fails to build returns 503.
- **Only OpenCode's tools reach Claude** — the user's Claude Code MCP
  servers (`.mcp.json`, user settings, plugins) and claude.ai connectors rode
  along on every turn, outside OpenCode's permission rules. Queries now run
  with `strictMcpConfig` and `disableClaudeAiConnectors` (ported from
  upstream 1.0.0).
- **Plan-only** — turns are refused with a 401 when the CLI is signed in
  with an API key or set to Bedrock/Vertex/Foundry (`apiProvider` other than
  `firstParty`), which would bill that account instead of the Claude plan.
  `claude auth status` runs asynchronously, at most once a minute, and an
  unknown status fails open (ported from upstream 1.0.0, whose check blocks
  the server on `spawnSync`).
- **Installer no longer pipes `curl` into `bash`** — the fallback install
  script is downloaded to a temp file, checked, then run; download failures
  and npm's error are reported instead of a false success.

### Fixes

- **Tool-result images** — tool results were reduced to text before the
  parked turn resumed, so images from `read` never reached the model.
  Attachments are now relayed as MCP image blocks, including the
  "Attached media from tool result:" message OpenCode emits for
  openai-compatible providers (upstream #8, media part of #11).
- **Subagent list in the task tool** — OpenCode appends the list of
  subagents to the end of a description longer than the 2048 characters
  Claude sees, so Claude never learned which `subagent_type` values exist.
  The list now goes first (upstream #21).
- **Turns parked only on `StructuredOutput`** — OpenCode never sends a tool
  result for it, so each structured request leaked a Claude Code process.
  Such a park is closed after
  `OPENCODE_CLAUDE_STRUCTURED_OUTPUT_REAP_MS` (default `60000`) (upstream
  #22).
- **Tool bridge with a newer zod** — with a plugin-side zod newer than the
  SDK's bundled one, a `z.record` field broke `tools/list` for every tool.
  Object parameters are now bridged as open objects, which serialise the
  same across versions (upstream #20, fixes #12).
- **Update-summary envelopes** — OpenCode 1.18.25+'s update-summary request
  (`<conversation>` + `<prior-summary>`) ran as a normal turn instead of a
  summary. Meta requests also forwarded the selected effort with thinking
  off, which the API rejects with a 400 for effort `max`; they now send no
  effort (upstream #14, #4).
- **Per-turn usage** — OpenCode reads usage as the current context size to
  schedule compaction, but got the query's cumulative totals. The latest API
  call's totals are now reported, the turn's sum rides along as
  `aggregate_usage`, and replayed assistant messages are counted once
  (upstream #10).
- **Sonnet context window** — `claude-sonnet-5-5` and `claude-sonnet-4-6`
  were declared 1M but run at 200k, so OpenCode compacted too late. The
  plain ids now declare 200k, and `claude-sonnet-5-5[1m]` /
  `claude-sonnet-4-6[1m]` are separate choices (ported from upstream
  1.0–1.2).
- **Real turn errors** — a failed turn reported "Claude turn failed"; it now
  carries Claude Code's own error text. Context overflow returns 400
  (`context_length_exceeded`) so OpenCode compacts instead of retrying, and
  image errors are not retried either (ported from upstream 1.3.0).
- **Finish reasons** — Claude's `max_tokens` and `refusal` stop reasons map
  to `finish_reason` `length` and `content_filter`. A refusal's explanation
  and the CLI's warnings appear in the reasoning (ported from upstream
  1.3.0).
- **Overload reported as success** — when Claude Code exhausts its retries
  on an overloaded API, the turn returns 503 instead of a successful reply
  (ported from upstream 1.3.0).
- **API retries** — the CLI's retries and their delays are shown in the
  reasoning, and a long retry pause no longer trips the stall watchdog
  (ported from upstream 1.3.0).
- **Extra-usage and credit errors** — "Third-party apps now draw from extra
  usage" and low-credit errors return 402 and are not retried (ported from
  upstream 1.3.0).
- **Resume pinned to the main chain** — a session resumes at its last
  main-chain leaf (`resumeSessionAt`), and an earlier turn still running for
  the same chat is stopped before the new one starts (ported from upstream
  1.3.0).
- **Graceful stop** — superseded, stopped and reaped turns are interrupted,
  left to settle, then closed, so the interruption is recorded in the
  session; the next turn waits for that stop (ported from upstream 1.3.0).
- **Reverts and edits** — they resume natively at the earlier leaf instead
  of resending the history as text (ported from upstream 1.3.0).
- **Session store writes** — `sessions.json` is written only when a binding
  changes (ported from upstream 1.3.0).
- **Code Mode catalog on V2** — dropping the stock system prompt also hid
  the `execute` tool's MCP and OpenChamber namespaces, leaving Claude unable
  to discover them. Forward only its catalog when `execute` is bridged, not
  the model and environment fingerprint (ported from upstream 1.2.3).
- **Stopped sessions and model fallbacks** — interrupting a session with
  parked tools left its Claude process running until the one-hour TTL, and
  refusal fallback was invisible while another model answered. Stop events
  now close that session's parked turns, and the fallback appears in the
  reasoning stream (ported from upstream 1.2.2).
- **Stale rate-limit block** — an early reset left the gate answering 429
  until the old deadline, and no turn could reach Claude to clear it. An
  allowed event now lifts the block; each new message may check once while
  automatic retries of the same message remain gated (ported from upstream
  1.2.2).
- **Thinking summaries** — the CLI emitted thinking blocks without text,
  leaving the UI blank while Claude reasoned before the answer appeared.
  Request summarized thinking with the SDK's typed `thinking.display` option;
  disabled-thinking meta turns remain unchanged (ported from upstream 1.2.0).
- **Parallel tool handoff** — the CLI starts a message's tool calls just
  after `message_stop`, so handing off the first registered call split a
  read-only group across OpenCode steps. The runner now waits for the
  announced group to start, bounded by 300 ms (ported from upstream 1.2.1).
- **Shared proxy lifetime** — disposing an idle V2 location stopped the
  process-wide proxy, killing parked and in-flight turns in other projects;
  their provider settings could still point at its dead ephemeral port.
  Locations now hold references to the shared proxy, and each request
  refreshes its baseURL (ported from upstream 1.2.0).
- **Tool media on V2** — V2 sends the images and PDFs a tool returns as a
  text-less user message right after the tool results, not V1's labelled
  "Attached media from tool result:" one. Only the V1 form was recognized,
  so a parked turn dropped the media (Claude never saw a screenshot or a
  `read` PNG) and a rebuilt turn relayed it as a message from the user. The
  V2 form is now tool media too (ported from upstream 1.1.1).
- **Meta turns stay out of `claude --resume`** — title, summary and
  generate turns run with `persistSession: false` (ported from upstream
  1.0.0).
- **V2 `generate` requests run one-shot** — a request with V2's `generate`
  kind ran as a full agent turn that resumed the chat's Claude session; it
  now runs single-shot, tool-less and unbound, like titles and summaries.
- **OpenCode V2 third-party rejection (400 "Third-party apps now draw from
  your extra usage")**: V2's stock system prompt was forwarded into the
  Claude Code preset append, and its "# Your Model"/`Provider ID`/`<env>`
  section makes Anthropic classify the request as a third-party app and
  reject the subscription credential. `openCodeSystemContext` now recognizes
  the V2 layout and drops the stock base prompt, the Your Model/env/date
  sections; custom agent prompts, `Instructions from:` blocks and the skills
  list are still forwarded. The Code Mode catalog is forwarded separately
  only when `execute` is bridged. Unrecognized V2 layouts forward nothing
  rather than risk the rejection.
- **Rate-limit gate**: a transient 429 or unparseable limit message could
  reuse an unrelated window's reset (e.g. weekly) and block every turn for
  days. Only a recent rejection's reset is reused, otherwise the 10-minute
  fallback. A bare `429` no longer counts as a subscription limit.
  `resets 5pm (TZ)`, midnight, and dated long-window resets
  (`resets Oct 6, 1pm (TZ)`, `resets Jan 2, 2027, 1pm (TZ)`) now parse, so
  weekly/Opus limits block until their real reset instead of 10 minutes.
- **Compaction**: a second compaction in the same session sent no
  conversation to summarize. Meta requests no longer bind Claude sessions.
- **Session store**: the session id was rewritten to disk on every streamed
  token; now once per change. Writes are atomic, a corrupt file is moved
  aside instead of wiping every binding, and entries older than 30 days are
  evicted.
- **Resume correctness**: system-prompt changes (model, agent, date) no
  longer drop the Claude session; turns answered by another provider now force
  a history rebuild instead of resuming a stale session; tool results that
  arrive after their parked turn is gone reach Claude instead of the task
  being re-run blind.
- **Tool media**: images promoted from tool results are attached to the right
  call after the first tool step; PDFs from tools are relayed instead of
  dropped.
- **Prompts**: the prompt is the whole latest user turn — every message
  queued after the last assistant reply, in order — instead of only the
  newest (earlier queued messages never reached a resumed session). No
  fallback to an older turn; an oversized newest history entry is truncated
  rather than dropping the whole transcript; title/summary detection only
  reads the newest user message and the system prompt's first line.
- **Usage**: `completion_tokens` came from the `message_start` snapshot
  (a handful of tokens); each API call now takes its final count from
  `message_delta`.
- **Lifecycle**: `stopProxy` closes parked Claude CLIs; aborted non-streaming
  requests tear the turn down; a reused pinned-port sibling that exits is
  replaced by a local bind; malformed JSON is 400 and SDK errors keep their
  status code.
- **Sign-in**: a superseded `claude auth login` child can no longer tear down
  the current one; CLI detection and the auth poll use async probes instead of
  blocking the event loop.
- `autoCompactEnabled: false` now reaches the SDK (`settings`); dead
  `getPid`/`interrupt`/tree-kill code replaced by `Query.close()`.
- **Parked turns expire** — a turn parked on tool calls kept its Claude CLI
  child alive until another turn of that conversation or proxy shutdown, so
  abandoned conversations leaked processes. Parks now close after
  `OPENCODE_CLAUDE_PARKED_TURN_TTL_MS` (default 1 h, `0` disables); late
  results rebuild the turn with the history transferred.
- **V2 compaction mid-turn** — a compaction (manual or automatic) sent while
  a turn was parked on a tool call was matched to that park and answered with
  its re-emitted tool call, so V2 failed with "Compaction produced no
  summary"; V2's summary prompt wasn't recognized either. The V2 plugin now
  forwards the request kind (`x-opencode-claude-request-kind`): compaction and
  title requests take the single-turn meta path and close any parked turn,
  whatever their wording. V2 summary requests also stop forwarding the
  agent's system prompt (V2 puts the instructions in the user turn), whose
  "# Your Model"/`<env>` sections got them rejected as third-party usage.
- **API refusals before any output are real HTTP errors** — the CLI reports a
  refused API call as a synthetic assistant message, but only `rate_limit`
  ones were recognized; any other (e.g. `error: "unknown"` for 400
  "Third-party apps now draw from your extra usage") opened a 200 stream whose
  only text was `[claude-code error] …`, which V2 compaction reported as a
  summary that "did not match the required template". They now fail before
  the stream starts, and Anthropic's 4xx is kept instead of a retryable 500.

### Internal

- `bun run test` runs the smoke suite plus every `test/*-regression.ts`
  (before, only `smoke.ts` ran — locally and in the release workflow); a new
  CI workflow builds and tests on push to `main` and on pull requests.
- `handleChatCompletions` split up: the park/resume state machine is
  `TurnRunner` (`src/turn-runner.ts`), the MCP tool bridge and aliases live
  in `src/tool-bridge.ts`, the system prompt is composed by
  `claudeCodePreset` (`system-context.ts`) and the title/summary prompts by
  `request-kind.ts`. The 429 body is built once (`rateLimitResponse`).

## 0.13.1 - 2026-08-18

- **Fix: turn stall watchdog** — a Claude turn that went totally silent (dead
  CLI, wedged SDK, stuck compact) held the SSE response open forever, leaving
  the OpenCode session "busy" until the host supervisor force-restarted the
  whole server mid-turn (the 2026-08-18 session hang). Any event gap longer
  than `OPENCODE_CLAUDE_TURN_STALL_MS` (default 10m) now kills the turn and
  answers with a truthful error instead.
- **Fix: client disconnect tears the turn down** — the SSE stream now has a
  `cancel()` handler: when OpenCode aborts the fetch mid-turn, the CLI handle
  is closed and the parked bridge dropped instead of leaking a live CLI
  process nobody can resume.
- **Fix: CLI resolution is memoized** — `resolveClaudeCli` ran synchronous
  process probes (`npm prefix -g`, `claude --version`) on every Agent SDK
  query, hard-blocking the host's event loop for ~1s per turn (worse on the
  managed server, whose PATH lacks `claude`). Resolution is now cached per
  PATH+HOME; only the first query pays.

## 0.13.0 - 2026-08-16

- **Sign in without leaving the host**: the provider sign-in action now relays
  the official CLI flow instead of only launching it. `claude auth login
  --claudeai` runs with piped stdio, its authorize URL is handed to
  OpenCode/OpenChamber to open, and the code Claude shows is pasted in the host
  and written to the CLI's stdin. Success is still the CLI's own exit status,
  and no OAuth, token, or credential handling moves into the plugin.
- **No documentation link in the sign-in flow**: the only URL the provider
  hands out is the CLI's own sign-in page. The Claude authentication docs link
  that previously opened alongside — or instead of — the real page is gone, so
  sign-in is either the link plus its code, or `claude auth login --claudeai`
  in a terminal. The terminal fallback is still offered on its own when the CLI
  is missing or its prompt cannot be read.
- **One-click CLI install**: a new provider action, **Install Claude Code CLI
  and sign in**, runs the official installer (`npm install -g
  @anthropic-ai/claude-code`, with Anthropic's install script as fallback) when
  the CLI is missing and then continues straight into the sign-in relay. The
  regular sign-in method now also prints both install and auth commands in its
  terminal fallback instead of only the auth command.
- **CLI resolution beyond PATH**: the CLI is looked up on PATH first, then in
  the official installer's `~/.local/bin` and the npm global bin, so an
  install that the managed OpenChamber server PATH cannot see is still found.
- **Methods match what the host needs**: the provider lists only **Sign in
  with Claude Code CLI** when `claude` is present, and only **Install Claude
  Code CLI and sign in** when it is missing — the install action is never
  shown to a host that already has a working CLI. The terminal alternative
  (`claude auth login --claudeai`) is always called out in the instructions
  on every path.

## 0.12.0 - 2026-08-15

- **Claude CLI-owned authentication**: removed the plugin's browser OAuth,
  credential-file parsing, token copying, token refresh, and OAuth environment
  injection. The plugin no longer writes an OpenCode connection marker; the
  official Claude Code CLI exclusively owns and reads its credentials. The
  provider sign-in action launches `claude auth login --claudeai`, so users can
  still complete the official browser flow from OpenCode/OpenChamber.
- **Agent SDK-only inference**: title and summary generation now follows the
  same Agent SDK / Claude Code path as normal chats. The plugin no longer sends
  direct requests to Anthropic inference or OAuth endpoints.
- **Reliable utility turns**: title and summary requests run as constrained,
  tool-free Agent SDK turns, preventing repository inspection and agent-style
  responses from leaking into generated session titles.
- **Stable model catalog**: Claude models are available independently of the
  CLI login snapshot, so signing in no longer requires an OpenCode restart to
  replace placeholder models.

## 0.11.1

- **Accurate usage for parallel tools**: Claude Agent SDK replays the same
  assistant message while parallel MCP tool results arrive. The plugin now
  counts each SDK assistant message ID once per parked turn, preventing token
  usage from alternating between the real value and an inflated multiple.

## 0.11.0

- **Retry on mid-run limits (both directions)**: the subscription-limit retry
  now fires not only when a new user request is captured (429 + `Retry-After`
  from the gate) but also when the limit lands mid-turn while the agent is
  already responding. A mid-run `error: "rate_limit"` synthetic assistant
  event, error result, or iterator throw records the reset into the shared
  store and surfaces a retryable OpenAI stream error (or a truthful 429 for
  buffered turns), so OpenCode's session retry policy re-runs the turn, reads
  the stored `Retry-After`, and resumes after the countdown — previously the
  run just died with the error as its last message.
- **Connection reset retries**: OpenCode's "Connection reset by server" on
  Claude turns was Bun.serve's default 10s `idleTimeout` killing the socket
  while the proxy probed for first content (no HTTP bytes yet) or while the
  model thought. The listener now disables idle timeout (same as OpenCode's
  own server) and SSE streams emit comment heartbeats during long pauses.
- **Mid-run limit countdown**: when an Agent SDK run exhausted the Claude
  subscription after earlier text or tool work, the synthetic assistant
  `error: "rate_limit"` event was treated as ordinary assistant content. The
  limit store was eventually updated, but OpenCode saw a successful stream and
  never entered its retry/countdown state. Synthetic rate-limit events now
  activate the shared gate immediately and emit a retryable OpenAI stream
  error; OpenCode's retry receives the stored 429 + `Retry-After`, so the reset
  timer starts even when no new user request is made.
- **Test isolation**: the proxy history-injection tests read the host's real
  `rate-limit.json`, so a live confirmed limit on the dev machine gated the
  mocked healthy turns into spurious 429s. The block now uses its own temp
  rate-limit store.

## 0.9.1

- **Fail-fast on dead turns**: a Claude turn that dies before producing any
  content (bad/revoked token, session limit, spawn failure) used to be
  streamed back as a fake-200 response whose only "assistant text" was the
  error message. Hosts retried those turns in a loop, and each retry
  re-sent the entire conversation context to Anthropic — burning quota for
  zero output (observed: ~4% of a weekly usage cap in one incident). The
  proxy now probes the turn before committing the response head and answers
  with a truthful HTTP status: 401 for auth failures, 429 + Retry-After for
  subscription limits (also activating the fast-fail gate), 500 otherwise.
  Errors after content is already streaming stay inline as before.
- **Pre-flight auth check**: with no credentials at all, the proxy returns
  401 immediately instead of spawning a doomed CLI turn.
- **Single-flight token refresh**: OpenCode fires the main turn and the
  title/summary request in parallel; both used to refresh the same OAuth
  token concurrently. Anthropic rotates the refresh token on every use, so
  the loser replayed a stale token — treated as token theft and the whole
  grant got revoked (invalid_grant → revoked chain). Refreshes are now
  deduped per refresh token, run with a 2-minute margin before expiry, and
  re-read the auth store after a rejection (a sibling process may already
  have rotated).
- **Chain ownership**: CLI-synced credentials are tagged (`cli-shared-` /
  `cli-sync-`) and never rotated through the token endpoint by the plugin —
  the CLI stays the sole owner of its chain. Expired CLI credentials are no
  longer synced (they shadowed healthy creds and blocked the CLI's own
  auto-refresh), and a newer `auth.json` entry is never clobbered by older
  CLI creds. The stock `anthropic` provider is no longer seeded with the
  plugin's tokens (two owners of one chain = revoked grant).
- **Model visibility decoupled from the CLI**: the model catalog collapsed
  to `login + sonnet` whenever the CLI was logged out, even with a valid
  plugin-owned OAuth token in `auth.json`. The plugin now reads its own
  `auth.json` entry directly (fallback when the host's auth store lags the
  file) and uses it for both model visibility and token resolution.
- **Wire-identical meta requests**: title/summary requests to the Messages
  API now mirror the real Claude CLI — Claude Code system-prompt preamble as
  the first system block (required for OAuth-gated inference), `claude-cli`
  user-agent, `x-app: cli`, and `anthropic-dangerous-direct-browser-access`
  — so they can never be flagged as non-CLI traffic.

## 0.9.0

- **Stale rate-limit fix**: a fresh `rate_limit_event` with status `allowed`
  but no `utilization` field used to resurrect the previous window's stale
  utilization from `rate-limit.json` — after a limit window reset, normal
  chats could print a bogus "[rate-limit] Claude · five hour · 99% of window
  used · resets in …" note. Utilization is now window-scoped: only what the
  current event reports is stored, and warning notes are driven by the
  triggering event's own status/utilization (never merged history), so a
  healthy `allowed` event is always quiet
- **Conversation-history transfer**: when no Claude session can be resumed
  (first claude-code turn of a chat, switching from another provider/model
  mid-conversation, lost session store), the proxy serialized nothing and
  Claude started blind — answering "no prior context" on long-running chats.
  The prior OpenCode messages are now serialized into the prompt
  (`<conversation_history>` block, newest-first within a 400k char budget,
  tool calls/results condensed, system prompts excluded). Configurable via
  `OPENCODE_CLAUDE_HISTORY_MAX_CHARS` (`0` disables)
- **Dead resume detection**: a stored foreign session id whose Claude
  transcript file is missing (`~/.claude/projects/*/<id>.jsonl`) is dropped
  before the turn instead of producing a context-free fresh session; SDK
  "no conversation found" errors clear the stored binding so the next turn
  self-heals via history transfer
- **Stable fallback conversation key**: `conversationKeyFromMessages` hashed
  the message count into the key, so it changed on every turn and resume
  never matched when the session header was absent; the key is now stable
  across turns of the same conversation

## 0.7.1

- **Rate-limit counter + gate**: structured SDK `rate_limit_event`s and hard
  session-limit errors are recorded to `~/.local/share/opencode-claude/rate-limit.json`
  with the parsed reset time (e.g. "resets 1:10am (Europe/Kyiv)"); new
  `GET /v1/rate-limit` endpoint (plus `/health.rateLimit`) exposes
  `limited / status / utilization / resetsAt / resetInSeconds` so UIs can show
  a live "limits are back" countdown; while a confirmed hard limit is active,
  new turns fail fast with HTTP 429 + `Retry-After` (+ `x-claude-rate-limit-reset`)
  instead of spawning a doomed Agent SDK turn — meta/title requests are never
  gated, and the block self-heals at reset time
  (`OPENCODE_CLAUDE_RATE_LIMIT_FAST_FAIL=0` disables the gate)
- **Single error emission**: limit/turn failures were streamed twice (SDK
  `result` error event + iterator throw); duplicates are now normalized away,
  the streamed note includes the reset countdown, and token `usage` is
  forwarded even on error results
- **Plan persistence**: `TodoWrite`/`TodoRead` now alias to OpenCode's
  `todowrite`/`todoread` bridge tools, and the OpenCode system-prompt append
  requires writing multi-step plans via `mcp__opencode__todowrite` (text-only
  plans died with the turn) plus batching independent tool calls per turn
- Repo dev config `.opencode/opencode.json` pins the npm package again
  (was a sandbox-only `file:///workspace` path), so `scripts/update-plugin.sh`
  works
- Haiku live matrix: `/v1/rate-limit` shape + recorded-telemetry cases

## 0.7.0

- Proxy port is dynamic by default (ephemeral bind); live `baseURL` is published via config + auth loader. Optional pin: `OPENCODE_CLAUDE_PROXY_PORT`
- Fix file/PDF attachments: accept OpenAI `file.file_data` and seed `modalities.input` with `pdf` so OpenCode does not strip documents
- Fix image attachments: convert AI SDK `{ type: "image" }` parts (previously detected then dropped); tolerate data-URL name params
- Surface OpenAI-compatible `usage` (tokens + cost_usd + model_usage) from Agent SDK result events; richer compact notes with token counts
- Live Haiku matrix (`bun run test:haiku`): attachments, tools/MCP park-resume, session resume, context/usage, OpenCode CLI `--file`
- Logging: warn/error always on stderr; info gated by `OPENCODE_CLAUDE_DEBUG`; durable mirror at `~/.local/share/opencode-claude/debug.log`; config hook no longer dies on proxy bind errors
- README + package description aligned with opencode-cursor style (header, badges, effort docs)
- Effort variants `low`→`max` exposed as OpenCode model variants (disable generic `none`/`minimal`)
- Multimodal prompts: OpenAI `image_url` / file parts → Claude image & document blocks
- Auto-compact enabled; compact boundary events surfaced in the stream
- Static provider config seeds modalities + variants so attachments and effort survive OpenCode's config path

## 0.5.0

- See GitHub releases

## 0.1.0

- Initial `@openchamber/opencode-claude` plugin
- Claude Agent SDK proxy (OpenChamber harness approach)
- Claude CLI credential sync + Pro/Max browser OAuth
- Model catalog with effort variants (`low` → `max`)
- OpenCode tool parking via in-process MCP bridge
- Sticky Claude session resume
