import { existsSync, readFileSync, statSync } from "node:fs";
import { openContext } from "./context.ts";
import { NewerIndexError } from "./store.ts";
import { bold, dim, setColour } from "./term.ts";

const HELP = `
  ${bold("jaguk")} ${dim("자국 · the mark a hand leaves")}

  git blame stops at the commit. jaguk goes on to the agent session and the prompt.

  ${bold("Usage")}
    jaguk [status] [dir]        who wrote the uncommitted changes in a repository
    jaguk blame <file>          who wrote each line: session, prompt, commit
    jaguk who <file>            every recorded edit of a file, and how much of each is left
    jaguk why [rev]             which sessions and prompts a commit came from
    jaguk log [rev]             the same, one line per commit
    jaguk live                  sessions running now, and where they collide
    jaguk map [dir]             one page that shows every file, coloured by the session that wrote each line
    jaguk session <id>          what one session was asked, and what it changed
    jaguk index                 update the index and print what it holds
    jaguk demo                  build an invented repository and sessions to try the commands on

  ${bold("Options")}
    -L <from>,<to>              blame: only these lines
    -n <count>                  log: number of commits (default 12)
    --hours <n>                 live: how far back to look for edits (default 6)
    --watch                     live: refresh every two seconds
    --rebuild                   index: read every transcript again
    --out <file>                map: where to write the page (default: next to the index)
    --open                      map: open the page in the browser
    --json                      machine-readable output, for scripts and agents
    --no-index                  answer from the index as it is
    --no-color                  plain text

  ${bold("Reads")}
    Claude Code transcripts     $JAGUK_CLAUDE_DIR, $CLAUDE_CONFIG_DIR or ~/.claude
    Codex rollouts              $JAGUK_CODEX_DIR, $CODEX_HOME or ~/.codex
  ${bold("Writes")}
    one index file              $JAGUK_CACHE_DIR or ~/.cache/jaguk  ${dim("(nothing leaves this machine)")}
`;

interface Args {
  command: string;
  positional: string[];
  json: boolean;
  watch: boolean;
  rebuild: boolean;
  out: string | null;
  open: boolean;
  update: boolean;
  range: [number, number] | null;
  count: number;
  hours: number;
}

const COMMANDS = new Set(["status", "blame", "who", "why", "log", "live", "map", "session", "index", "demo", "help"]);

function parse(argv: string[]): Args {
  const args: Args = {
    command: "",
    positional: [],
    json: false,
    watch: false,
    rebuild: false,
    out: null,
    open: false,
    update: true,
    range: null,
    count: 12,
    hours: 6,
  };
  const need = (flag: string, value: string | undefined): string => {
    if (value === undefined) throw new Error(`${flag} needs a value`);
    return value;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--json") args.json = true;
    else if (a === "--watch" || a === "-w") args.watch = true;
    else if (a === "--rebuild") args.rebuild = true;
    else if (a === "--open") args.open = true;
    else if (a === "--out") args.out = need("--out", argv[++i]);
    else if (a === "--no-index") args.update = false;
    else if (a === "--no-color" || a === "--no-colour") setColour(false);
    else if (a === "--color" || a === "--colour") setColour(true);
    else if (a === "-h" || a === "--help") args.command = "help";
    else if (a === "-v" || a === "--version") args.command = "version";
    else if (a === "-L" || a.startsWith("-L")) {
      const value = a === "-L" ? need("-L", argv[++i]) : a.slice(2);
      const m = /^(\d+)(?:,(\+?)(\d+))?$/.exec(value);
      if (!m) throw new Error(`-L wants <from>,<to>, got ${value}`);
      const from = Number(m[1]);
      const to = m[3] === undefined ? from : m[2] === "+" ? from + Number(m[3]) - 1 : Number(m[3]);
      args.range = [from, Math.max(from, to)];
    } else if (a === "-n" || /^-n\d+$/.test(a)) {
      args.count = Number(a === "-n" ? need("-n", argv[++i]) : a.slice(2));
      if (!Number.isInteger(args.count) || args.count < 1) throw new Error("-n wants a positive number");
    } else if (a === "--hours") {
      args.hours = Number(need("--hours", argv[++i]));
      if (!(args.hours > 0)) throw new Error("--hours wants a positive number");
    } else if (a.startsWith("-") && a !== "-") throw new Error(`unknown option ${a}`);
    else if (args.command === "" && args.positional.length === 0 && COMMANDS.has(a)) args.command = a;
    else args.positional.push(a);
  }
  if (args.command === "") {
    // `jaguk <file>` blames the file; `jaguk <dir>` and plain `jaguk` report the repository.
    const first = args.positional[0];
    if (first !== undefined && !existsSync(first)) throw new Error(`${first} is not a command, a file or a directory`);
    args.command = first !== undefined && statSync(first).isFile() ? "blame" : "status";
  }
  return args;
}

async function main(): Promise<number> {
  let args: Args;
  try {
    args = parse(process.argv.slice(2));
  } catch (e) {
    process.stderr.write(`jaguk: ${(e as Error).message}\n`);
    return 2;
  }
  if (args.command === "help") {
    process.stdout.write(HELP);
    return 0;
  }
  if (args.command === "version") {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
    process.stdout.write(`${pkg.version}\n`);
    return 0;
  }
  if (args.command === "demo") {
    const { demoCommand } = await import("./commands/demo.ts");
    return demoCommand(args.positional[0]);
  }
  if (args.command === "index") {
    const { indexCommand } = await import("./commands/index.ts");
    return indexCommand({ rebuild: args.rebuild, json: args.json });
  }

  const missing = (what: string): number => {
    process.stderr.write(`jaguk: ${args.command} needs ${what}\n`);
    return 2;
  };
  const ctx = openContext({ update: args.update, quiet: args.json });
  try {
    switch (args.command) {
      case "blame": {
        if (!args.positional[0]) return missing("a file");
        const { blameCommand } = await import("./commands/blame.ts");
        return await blameCommand(ctx, { file: args.positional[0], range: args.range, json: args.json });
      }
      case "who": {
        if (!args.positional[0]) return missing("a file");
        const { whoCommand } = await import("./commands/blame.ts");
        return await whoCommand(ctx, { file: args.positional[0], json: args.json });
      }
      case "status": {
        const { statusCommand } = await import("./commands/status.ts");
        return await statusCommand(ctx, { dir: args.positional[0] ?? ".", json: args.json });
      }
      case "why": {
        const { whyCommand } = await import("./commands/why.ts");
        return await whyCommand(ctx, {
          rev: args.positional[0] ?? "HEAD",
          dir: args.positional[1] ?? ".",
          json: args.json,
        });
      }
      case "log": {
        const { logCommand } = await import("./commands/why.ts");
        return await logCommand(ctx, {
          rev: args.positional[0] ?? "HEAD",
          dir: ".",
          count: args.count,
          json: args.json,
        });
      }
      case "live": {
        const { liveCommand } = await import("./commands/live.ts");
        return await liveCommand(ctx, { hours: args.hours, watch: args.watch, json: args.json });
      }
      case "map": {
        const { mapCommand } = await import("./commands/map.ts");
        return await mapCommand(ctx, {
          dir: args.positional[0] ?? ".",
          out: args.out,
          open: args.open,
          json: args.json,
        });
      }
      case "session": {
        if (!args.positional[0]) return missing("a session id, or the start of one");
        const { sessionCommand } = await import("./commands/session.ts");
        return await sessionCommand(ctx, { id: args.positional[0], json: args.json });
      }
      default:
        process.stderr.write(`jaguk: unknown command ${args.command}\n`);
        return 2;
    }
  } finally {
    ctx.store.close();
  }
}

process.stdout.on("error", (e: NodeJS.ErrnoException) => {
  // The reader closed the pipe, as `jaguk blame file | head` does.
  if (e.code === "EPIPE") process.exit(0);
});

main().then(
  (code) => {
    process.exitCode = code;
  },
  (e: unknown) => {
    process.stderr.write(
      `jaguk: ${e instanceof NewerIndexError ? e.message : e instanceof Error ? (e.stack ?? e.message) : String(e)}\n`,
    );
    process.exitCode = 1;
  },
);
