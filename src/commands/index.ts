import { existsSync, rmSync, statSync } from "node:fs";
import { openContext } from "../context.ts";
import { indexFile, resolveRoots } from "../paths.ts";
import { bold, dim, padStart, stamp } from "../term.ts";

const n = (value: number): string => value.toLocaleString("en-US");

export function indexCommand(args: { rebuild: boolean; json: boolean }): number {
  const file = indexFile(resolveRoots());
  if (args.rebuild) for (const suffix of ["", "-wal", "-shm"]) rmSync(file + suffix, { force: true });
  const ctx = openContext({ quiet: args.json });
  try {
    const counts = ctx.store.counts();
    const span = ctx.store.span();
    const size = existsSync(file) ? statSync(file).size : 0;
    const stats = ctx.stats;
    if (args.json) {
      process.stdout.write(
        `${JSON.stringify(
          {
            index: file,
            bytes: size,
            ...counts,
            first: span.first ? new Date(span.first).toISOString() : null,
            last: span.last ? new Date(span.last).toISOString() : null,
            run: stats,
          },
          null,
          2,
        )}\n`,
      );
      return 0;
    }
    const row = (label: string, value: string, note = ""): string =>
      `  ${padStart(value, 9)}  ${label}${note ? dim(`  ${note}`) : ""}`;
    const out = [
      "",
      `  ${bold("jaguk index")}  ${dim(file)}`,
      "",
      row("transcripts", n(counts.sources), `${ctx.roots.claude}/projects, ${ctx.roots.codex}/sessions`),
      row("sessions", n(counts.sessions)),
      row("prompts", n(counts.prompts)),
      row("edits", n(counts.edits), `of ${n(counts.files)} files`),
      row("commands", n(counts.cmds)),
      row(
        "on disk",
        `${(size / 1e6).toFixed(1)} MB`,
        span.first ? `edits from ${stamp(span.first)} to ${stamp(span.last)}` : "",
      ),
      "",
    ];
    if (stats) {
      out.push(
        `  ${dim(
          stats.scanned === 0
            ? `up to date (${stats.ms} ms)`
            : `read ${(stats.bytes / 1e6).toFixed(1)} MB from ${n(stats.scanned)} transcripts in ${(stats.ms / 1000).toFixed(1)} s: ` +
                `${n(stats.edits)} edits, ${n(stats.prompts)} prompts, ${n(stats.cmds)} commands`,
        )}`,
        "",
      );
    }
    process.stdout.write(`${out.join("\n")}\n`);
    return stats?.busy ? 1 : 0;
  } finally {
    ctx.store.close();
  }
}
