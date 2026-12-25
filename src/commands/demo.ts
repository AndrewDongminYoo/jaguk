import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { buildDemo } from "../demo.ts";
import { bold, dim } from "../term.ts";

export function demoCommand(dir: string | undefined): number {
  // Without a directory, the demo gets a new private one whose name nobody can guess.
  const root = dir ? resolve(dir) : mkdtempSync(join(tmpdir(), "jaguk-demo-"));
  let demo;
  try {
    demo = buildDemo(root);
  } catch (e) {
    process.stderr.write(`jaguk: ${(e as Error).message}\n`);
    return 2;
  }
  const exports = Object.entries(demo.env)
    .map(([k, v]) => `${k}='${v}'`)
    .join(" \\\n         ");
  process.stdout.write(`
  ${bold("An invented project is ready.")} ${dim("It reads no real transcript, and it has an index of its own.")}

  Three sessions worked on a small tea timer:
    a Claude Code session added a pause button, then came back and edited through a shell script;
    a Codex session changed the time format, and a formatter re-wrapped its line;
    a Claude Code session added a chime in a worktree that has since been removed;
    and two lines were changed by nobody on record.

  ${bold("Try it")}

  export ${exports}
  cd '${demo.repo}'

  jaguk status              ${dim("# who wrote what is not committed yet")}
  jaguk blame src/timer.ts  ${dim("# line by line")}
  jaguk who src/timer.ts    ${dim("# every recorded edit, and how much of each is left")}
  jaguk log                 ${dim("# which sessions each commit came from")}
  jaguk why HEAD            ${dim("# one commit, with the prompts")}
  jaguk live                ${dim("# sessions running now, and where they collide")}
  jaguk session a11ce       ${dim("# what one session was asked, and what it changed")}

  ${dim(`Remove ${demo.root} when you are done.`)}

`);
  return 0;
}
