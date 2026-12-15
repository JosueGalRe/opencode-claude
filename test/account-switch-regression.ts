/**
 * Since Claude Code 2.1.341 a headless CLI stops before resuming a session
 * that another account or API key started. The child env turns that check
 * off so a chat keeps resuming its stored session after an account switch.
 *
 * Run: bun test/account-switch-regression.ts
 */
import assert from "node:assert/strict";
import { buildClaudeCodeChildEnv } from "../src/auth-env.ts";

assert.equal(buildClaudeCodeChildEnv({ PATH: "/bin" }).CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG, "1");
assert.equal(
  buildClaudeCodeChildEnv({ CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG: "0" }).CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG,
  "1",
  "an inherited value can't turn the check back on",
);

console.log("ok — account switch regression passed");
