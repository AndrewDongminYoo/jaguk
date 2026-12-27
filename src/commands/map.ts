import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { blameFile } from "../attribute.ts";
import { Authors, answers, modelName } from "../authors.ts";
import type { Context } from "../context.ts";
import { findRepo, git, repoName, status } from "../git.ts";
import { HISTORY, UNKNOWN, renderMapPage } from "../map-page.ts";
import type { MapData, MapFile } from "../map-page.ts";
import { buildSection, tone } from "../strata.ts";
import type { Evidence } from "../replay.ts";
import type { EditMeta } from "../store.ts";
import { bold, dim, oneLine, plural, print, printJson, safe, tilde } from "../term.ts";

/** Files whose lines nobody writes by hand, and files that are not text. */
const SKIP =
  /(^|\/)(bun\.lockb?|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|Podfile\.lock|pubspec\.lock|Cargo\.lock|Gemfile\.lock|composer\.lock|poetry\.lock|uv\.lock)$|\.(g|freezed|gr|mocks)\.dart$|\.min\.(js|css)$|\.pbxproj$|\.snap$|\.(png|jpe?g|gif|webp|avif|ico|icns|pdf|zip|gz|tgz|xz|7z|jar|aar|keystore|jks|ttf|otf|woff2?|mp[34]|mov|m4a|wav|ogg|bin|so|dylib|a|o|class|wasm|sqlite|db|riv|lottie|import|uid)$/i;

const MAX_FILES = 3000;
const MAX_BYTES = 512 << 10;

const EVIDENCE_CODE: Record<Evidence, number> = { exact: 0, shifted: 0, restyled: 1, elsewhere: 2, scripted: 3 };

export interface MapArgs {
  dir: string;
  out: string | null;
  open: boolean;
  json: boolean;
}

export async function mapCommand(ctx: Context, args: MapArgs): Promise<number> {
  const dir = resolve(args.dir);
  const repo = existsSync(dir) ? findRepo(statSync(dir).isDirectory() ? dir : dirname(dir)) : null;
  if (!repo) {
    process.stderr.write(`jaguk: ${args.dir} is not inside a git repository\n`);
    return 1;
  }
  const tracked = (git(repo.top, ["ls-files", "-z"]) ?? "").split("\0").filter((p) => p !== "");
  const changed = status(repo);
  const dirty = new Set(changed.map((s) => s.path));
  // A tracked file that `git status` does not list has every line committed, whether or not git was asked about it.
  const committed = new Set(tracked.filter((p) => !dirty.has(p)));
  const paths = [...new Set([...tracked, ...changed.filter((s) => s.code === "??").map((s) => s.path)])].sort();

  const authors = new Authors(ctx.store, ctx.liveIds);
  const prompts: string[] = [];
  const promptIndex = new Map<string, number>();
  const promptOfEdit = new Map<number, number>();
  const promptFor = (edit: EditMeta): number => {
    const known = promptOfEdit.get(edit.id);
    if (known !== undefined) return known;
    // A subagent works from a brief. What the person asked is the prompt behind its lines.
    const p = edit.sub
      ? (ctx.store.askedBefore(edit.sessionId, edit.ts) ?? ctx.store.prompt(edit.sourceId, edit.promptSeq))
      : ctx.store.prompt(edit.sourceId, edit.promptSeq);
    let index = -1;
    if (p) {
      const key = `${p.sourceId}:${p.seq}`;
      index = promptIndex.get(key) ?? -1;
      if (index < 0) {
        index = prompts.length;
        // The page puts quotes around a prompt, so an answer and its question read `“yes” ← “Shall I …?”`.
        const said = answers(p);
        prompts.push((said === null ? oneLine(p.text) : `${oneLine(p.text)}” ← “${oneLine(said)}`).slice(0, 400));
        promptIndex.set(key, index);
      }
    }
    promptOfEdit.set(edit.id, index);
    return index;
  };

  // A line's session is known by id while files are read. Labels and colours are given at the end, by lines written.
  interface Draft {
    path: string;
    lines: number;
    dirty: boolean;
    runs: Array<[number, string | number, number, number, number]>;
  }
  const drafts: Draft[] = [];
  let skipped = 0;
  // Edit times are kept as whole minutes, then counted from the oldest one.
  let oldest = Infinity;
  const tty = Boolean(process.stderr.isTTY) && !args.json;
  let last = 0;
  let done = 0;
  for (const rel of paths) {
    done++;
    if (tty && Date.now() - last > 100) {
      last = Date.now();
      process.stderr.write(`\r\x1b[2K  reading ${done} of ${paths.length} files…`);
    }
    if (SKIP.test(rel) || drafts.length >= MAX_FILES) {
      skipped++;
      continue;
    }
    const path = join(repo.top, rel);
    try {
      const st = statSync(path);
      if (!st.isFile() || st.size > MAX_BYTES || st.size === 0) {
        skipped++;
        continue;
      }
    } catch {
      continue;
    }
    // git is asked only about a file with uncommitted changes, where it tells an unknown line from a committed one.
    const isDirty = dirty.has(rel);
    let fb = blameFile(ctx.store, path, { noGit: !isDirty, noScripted: !isDirty });
    // Evidence from scripts needs the time each line was committed. Where a script names the file and a line is
    // still open, the file is read again with git, so that the page says what `jaguk blame` says.
    if (!isDirty && fb.lines.some((l) => l.edit === null) && ctx.store.mentioned(rel.slice(rel.lastIndexOf("/") + 1))) {
      fb = blameFile(ctx.store, path);
    }
    if (fb.binary || fb.lines.length === 0) {
      skipped++;
      continue;
    }
    const draft: Draft = { path: rel, lines: fb.lines.length, dirty: isDirty, runs: [] };
    for (const l of fb.lines) {
      let who: string | number;
      let prompt = -1;
      let evidence = 0;
      let minute = -1;
      if (l.edit) {
        minute = Math.floor(l.edit.ts / 60_000);
        if (minute < oldest) oldest = minute;
        authors.add(l.edit, l.evidence);
        who = l.edit.sessionId;
        prompt = promptFor(l.edit);
        evidence = EVIDENCE_CODE[l.evidence ?? "exact"];
      } else {
        who = l.sha === null && !committed.has(rel) ? UNKNOWN : HISTORY;
      }
      const run = draft.runs.at(-1);
      if (run && run[1] === who && run[2] === prompt && run[3] === evidence && run[4] === minute) run[0]++;
      else draft.runs.push([1, who, prompt, evidence, minute]);
    }
    drafts.push(draft);
  }
  if (tty) process.stderr.write("\r\x1b[2K");

  const list = authors.list();
  const indexOf = new Map(list.map((a, i) => [a.sessionId, i]));
  const files: MapFile[] = drafts.map((d) => ({
    path: d.path,
    lines: d.lines,
    dirty: d.dirty,
    runs: d.runs.map(([n, who, prompt, evidence, minute]) => [
      n,
      typeof who === "string" ? indexOf.get(who)! : who,
      prompt,
      evidence,
      minute < 0 ? -1 : minute - oldest,
    ]),
  }));
  const data: MapData = {
    repository: repoName(repo),
    branch: repo.branch,
    generated: Date.now(),
    epoch: Number.isFinite(oldest) ? oldest * 60_000 : Date.now(),
    skipped,
    sessions: list.map((a, i) => ({
      id: a.sessionId,
      label: a.label,
      colour: "",
      agent: a.session?.agent ?? "claude",
      model: modelName([...a.models][0] ?? a.session?.model),
      first: a.session?.firstTs || a.firstTs,
      last: a.session?.lastTs || a.lastTs,
      lines: a.lines,
      live: a.live,
      prompts: [...a.prompts.entries()]
        .sort((x, y) => y[1].lines - x[1].lines)
        .slice(0, 5)
        .map(([key]) => promptIndex.get(key) ?? -1)
        .filter((i) => i >= 0),
    })),
    prompts,
    files,
    section: {
      bins: 0,
      cut: 0,
      stoneLines: 0,
      stone: [],
      layers: [],
      seams: [],
      traces: [],
      labels: [],
      lead: null,
      pegs: [],
    },
  };
  data.section = buildSection(data.files, data.sessions);
  // A session has the colour of its layer. A seam has the colour of the layer that it lies on.
  const layers = data.section.layers;
  layers.forEach((l, k) => (data.sessions[l.session]!.colour = tone(k, layers.length)));
  for (const seam of data.section.seams) {
    data.sessions[seam.session]!.colour = tone(Math.max(seam.over - 1, 0), Math.max(layers.length, 1));
  }

  if (args.json) {
    printJson(data);
    return 0;
  }

  // The page holds prompts, so it goes where the index is and gets the same mode.
  const out = args.out
    ? resolve(args.out)
    : join(ctx.roots.cache, "maps", `${repoName(repo).replace(/[^\w.-]+/g, "_")}.html`);
  mkdirSync(dirname(out), { recursive: true, mode: 0o700 });
  writeFileSync(out, renderMapPage(data), { mode: 0o600 });
  chmodSync(out, 0o600);

  const total = files.reduce((n, f) => n + f.lines, 0);
  const written = list.reduce((n, a) => n + a.lines, 0);
  print(
    [
      "",
      `  ${bold(safe(`${repoName(repo)} (${repo.branch})`))}  ${dim(`${plural(files.length, "file")} · ${total.toLocaleString("en-US")} lines`)}`,
      `  ${plural(list.length, "session")} wrote ${written.toLocaleString("en-US")} of them ${dim(`(${total ? Math.round((written / total) * 100) : 0}%)`)}` +
        (skipped > 0 ? dim(` · ${plural(skipped, "file")} left out: generated, binary or large`) : ""),
      "",
      `  ${tilde(out)}`,
      `  ${dim(args.open ? "opening it in the browser" : "open it in a browser, or run again with --open")}`,
      "",
    ].join("\n"),
  );
  if (args.open) {
    const opener = process.platform === "darwin" ? "open" : process.platform === "win32" ? "explorer" : "xdg-open";
    spawn(opener, [out], { detached: true, stdio: "ignore" }).unref();
  }
  return 0;
}
