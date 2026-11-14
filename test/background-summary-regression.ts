/**
 * Regression: V2 summarizes a chat in the background once its context nears
 * the compaction ceiling, from everything before the latest response, while
 * the turn goes on. The summary stopped the turn parked on a tool call, and
 * OpenCode showed "The Claude turn was interrupted." The summary now leaves
 * that turn alone; V2 swaps the summary in only once compaction is due, and
 * the request that brings it no longer matches the parked session, so that
 * one stops the turn and rebuilds it from the compacted history.
 *
 * Run: bun test/background-summary-regression.ts
 */
import { REQUEST_KIND_HEADER } from "../src/constants.ts";
import type { StartClaudeQueryParams } from "../src/query.ts";
import { assert, bashTool, callTool, interruptibleTurn, mockHandle, promptText, startMockedProxy, textDelta, user } from "./helpers.ts";

const SUMMARY_PROMPT = "Summarize the conversation above using the template.";

async function main() {
  const h = await startMockedProxy("background-summary");
  const log: string[] = [];
  const chats: StartClaudeQueryParams[] = [];
  let summary: StartClaudeQueryParams | null = null;
  h.append("bg-sess", "A1", "A2", "A3");
  h.proxy.setClaudeQueryStarter(async (params) => {
    if (params.persistSession === false) {
      summary = params;
      return mockHandle((async function* () {
        yield { type: "system", subtype: "init", session_id: "in-memory" };
        yield textDelta("## Objective\n- the summary");
        yield { type: "result", is_error: false, usage: {}, session_id: "in-memory" };
      })());
    }
    chats.push(params);
    return interruptibleTurn({
      log,
      name: `turn-${chats.length}`,
      sessionId: "bg-sess",
      body: async function* () {
        yield { type: "system", subtype: "init", session_id: "bg-sess" };
        for (const uuid of ["A1", "A2", "A3"]) {
          yield { type: "assistant", uuid, session_id: "bg-sess", parent_tool_use_id: null, message: { content: [] } };
          await callTool(params);
        }
      },
    });
  });

  const step = async (messages: unknown[]) => {
    const res = (await (await h.post("chat", { tools: [bashTool], messages })).json()) as any;
    assert.equal(res.choices[0].finish_reason, "tool_calls");
    return res.choices[0].message.tool_calls[0];
  };
  const answered = (call: { id: string }, output: string) => [
    { role: "assistant", content: null, tool_calls: [call] },
    { role: "tool", tool_call_id: call.id, content: output },
  ];

  try {
    const history: unknown[] = [user("find the needle")];
    const call1 = await step(history);
    history.push(...answered(call1, "src/"));
    const call2 = await step(history);

    // Everything before the latest response: call2 is still parked.
    const res = await h.post("chat", {
      tools: [bashTool],
      messages: [...history, user(SUMMARY_PROMPT)],
    }, { [REQUEST_KIND_HEADER]: "compaction" });
    assert.equal(res.status, 200);
    assert.match(((await res.json()) as any).choices[0].message.content, /the summary/);
    assert.ok(!log.includes("turn-1:interrupt"), "the background summary left the turn running");
    const params = summary as StartClaudeQueryParams | null;
    assert.ok(params, "summary ran");
    assert.equal(params!.resume, undefined, "the summary reads the history as text");

    // Until V2 swaps the summary in, the turn resumes as before.
    history.push(...answered(call2, "src/needle.ts"));
    const call3 = await step(history);
    assert.equal(chats.length, 1, "the parked turn resumed");

    // Compaction due: the summary replaces the history, mid-turn.
    const checkpoint = "<conversation-checkpoint><summary>the checkpoint summary</summary></conversation-checkpoint>";
    await step([user(checkpoint), ...answered(call3, "1: needle")]);
    assert.ok(log.includes("turn-1:interrupt"), "the swapped-in summary stopped the old turn");
    assert.equal(chats.length, 2, "the turn was rebuilt");
    assert.equal(chats[1]!.resume, undefined, "the rebuilt turn doesn't resume the pre-compaction session");
    assert.ok((await promptText(chats[1]!.prompt)).includes("the checkpoint summary"), "it reads the compacted history");
  } finally {
    await h.cleanup();
  }
  console.log("ok — background summary regression passed");
}

main().catch((err) => { console.error(err); process.exitCode = 1; });
