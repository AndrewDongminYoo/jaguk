import assert from "node:assert/strict";
import { test } from "node:test";
import { isAnswer, lastQuestion } from "../src/answers.ts";
import { quotePrompt } from "../src/authors.ts";
import type { PromptRow } from "../src/store.ts";

test("a prompt is an answer when it is very short, or begins like one and stays short", () => {
  for (const text of [
    "yes",
    "2",
    "Yes, do that.",
    "OK, but keep the old name.",
    "go ahead",
    "네, 좋습니다. 시작해주세요.",
    "계속해주세요.",
    "좋습니다. 그 방식으로 진행합니다.",
    "はい、お願いします",
  ])
    assert.equal(isAnswer(text), true, text);
  for (const text of [
    "Add a pause button. Pausing must not lose the remaining time.",
    "Good morning screen: show the weather, the calendar and the first three tasks of the day.",
    "Okta login fails on staging",
    "Go through all files and rename the helper",
    "README를 다시 쓰고 예제 이미지를 넣어 주세요.",
    "/goal",
    "",
  ])
    assert.equal(isAnswer(text), false, text);
  // A little longer, and it is an answer only when there was a question.
  assert.equal(isAnswer("Let us take the first one", "Which one do you want?"), true);
  assert.equal(isAnswer("Let us take the first one", "Both are ready."), false);
});

test("the last question is found in what the agent said, and else its first sentence", () => {
  assert.equal(lastQuestion("Done. Shall I push the branch? I can also wait."), "Shall I push the branch?");
  // A bare question says nothing without the sentence before it.
  assert.equal(lastQuestion("Next is the chime. Shall I go on?"), "Next is the chime. Shall I go on?");
  assert.equal(lastQuestion("Shall I go on?"), "Shall I go on?");
  const long = lastQuestion(`${"word ".repeat(80)}end. Shall I commit?`)!;
  assert.ok(long.endsWith("… Shall I commit?") && [...long].length <= 300, long);
  assert.equal(lastQuestion("## Plan\n\n- one\n- **Two** is `a.ts`"), "Plan");
  assert.equal(
    lastQuestion("고쳤습니다.\n\n커밋하고 push까지 할까요?\n\n참고: [문서](https://example.com)"),
    "고쳤습니다. 커밋하고 push까지 할까요?",
  );
  assert.equal(lastQuestion("Shall I run it?\n\n```bash\nls a?\n```\n\n| a? | b? |\n| -- | -- |\n"), "Shall I run it?");
  assert.equal(lastQuestion("```\nonly code?\n```"), null);
  assert.equal(lastQuestion("Why?".repeat(200))!.length, 300);
  assert.equal(lastQuestion(" \n---\n"), null);
});

test("an answer is shown with its question where there is room, and another prompt alone", () => {
  const row = (text: string, said: string | null): PromptRow => ({
    sourceId: 1,
    seq: 1,
    sessionId: "s",
    ts: 0,
    text,
    said,
    sub: null,
  });
  assert.equal(quotePrompt(row("yes", "Shall I push?"), 80), "“yes” ← “Shall I push?”");
  assert.equal(quotePrompt(row("yes", "Shall I push the branch now?"), 30), "“yes” ← “Shall I push the br…”");
  assert.equal(quotePrompt(row("yes", "Shall I push?"), 20), "“yes”");
  assert.equal(quotePrompt(row("yes", null), 80), "“yes”");
  assert.equal(
    quotePrompt(row("Rename the helper in every file", "Shall I push?"), 80),
    "“Rename the helper in every file”",
  );
});
