import { isAbsolute, resolve } from "node:path";

/**
 * A reading of a shell command line that is good enough to say what it can write.
 * It is not a shell: it knows quotes, here-documents, redirects, `cd`, and assignments on the same line.
 * Where it cannot tell, it says nothing, and the caller treats that as "does not write".
 */

/** One simple command: what stands between `;`, `&&`, `||`, `|` and line ends. */
export interface Segment {
  /** The words, with quotes taken off and variables that the line defines filled in. */
  argv: string[];
  /** The same words, with every word that was written inside quotes replaced by `Q`. For matching a program by name. */
  plain: string;
  /** Files that the command's output is redirected into, as written, with variables filled in. */
  redirects: string[];
  /** Bodies of the here-documents that feed this command. */
  bodies: string[];
  /** The directory that the command runs in, or null when a `cd` before it cannot be followed. */
  dir: string | null;
}

interface Token {
  type: "word" | "op" | "redirect";
  text: string;
  /** Every character of the word was inside quotes. */
  quoted: boolean;
}

const MARK = `${String.fromCharCode(0)}H`;

/** Takes the bodies of here-documents out of a command line and leaves a mark where each one was fed in. */
function liftHeredocs(command: string): { line: string; bodies: string[] } {
  const bodies: string[] = [];
  const start = /(?<!<)<<(?!<)-?[ \t]*(["']?)([A-Za-z_][A-Za-z0-9_]*)\1/;
  let line = "";
  let rest = command;
  for (;;) {
    const m = start.exec(rest);
    if (!m) break;
    const lineEnd = rest.indexOf("\n", m.index);
    line += `${rest.slice(0, m.index)} ${MARK}${bodies.length} `;
    if (lineEnd < 0) {
      bodies.push("");
      rest = "";
      break;
    }
    // What follows the word on the same line still belongs to the command: `cat <<EOF > file`.
    line += rest.slice(m.index + m[0].length, lineEnd + 1);
    const after = rest.slice(lineEnd + 1);
    const end = new RegExp(`^[ \\t]*${m[2]}[ \\t]*$`, "m").exec(after);
    bodies.push(end ? after.slice(0, end.index) : after);
    rest = end ? after.slice(end.index + end[0].length) : "";
  }
  return { line: line + rest, bodies };
}

function tokenize(line: string): Token[] {
  const out: Token[] = [];
  let word: string | null = null;
  let quotedOnly = true;
  const flush = (): void => {
    if (word !== null) out.push({ type: "word", text: word, quoted: quotedOnly && word !== "" });
    word = null;
    quotedOnly = true;
  };
  const op = (text: string): void => {
    flush();
    out.push({ type: "op", text, quoted: false });
  };
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    const next = line[i + 1];
    if (c === "\n") op("\n");
    else if (c === " " || c === "\t" || c === "\r") flush();
    else if (c === "#" && word === null) {
      // A comment runs to the end of the line.
      while (i + 1 < line.length && line[i + 1] !== "\n") i++;
    } else if (c === "'") {
      const end = line.indexOf("'", i + 1);
      word = (word ?? "") + line.slice(i + 1, end < 0 ? line.length : end);
      i = end < 0 ? line.length : end;
    } else if (c === '"') {
      let text = "";
      for (i++; i < line.length && line[i] !== '"'; i++) {
        if (line[i] === "\\" && i + 1 < line.length && '"\\$`'.includes(line[i + 1]!)) i++;
        text += line[i];
      }
      word = (word ?? "") + text;
    } else if (c === "\\") {
      word = (word ?? "") + (next ?? "");
      quotedOnly = false;
      i++;
    } else if (c === "[" && next === "[" && word === null) {
      // A test. A `>` inside it compares.
      const end = line.indexOf("]]", i);
      i = end < 0 ? line.length : end + 1;
    } else if (c === "(" && next === "(") {
      // Arithmetic. A `>` inside it compares.
      const end = line.indexOf("))", i);
      if (word !== null) word += line.slice(i, end < 0 ? line.length : end + 2);
      i = end < 0 ? line.length : end + 1;
    } else if (c === ";" || c === "(" || c === ")" || c === "`") op(c);
    else if (c === "|" || c === "&") {
      if (c === "&" && next === ">") {
        flush();
        i++;
        if (line[i + 1] === ">") i++;
        out.push({ type: "redirect", text: "&>", quoted: false });
      } else {
        if (next === c) i++;
        op(c);
      }
    } else if (c === "<") {
      if (next === "(") op("<(");
      else if (next === "<" && line[i + 2] === "<") {
        op("<<<");
        i += 2;
      } else op("<");
    } else if (c === ">") {
      const before: string = word ?? "";
      if (before.endsWith("=") || before.endsWith("-") || next === "=") {
        // `=>`, `->` and `>=` are not redirects.
        word = before + c;
        quotedOnly = false;
        continue;
      }
      // A number before `>` is the descriptor that is redirected.
      if (/^\d+$/.test(before)) word = null;
      flush();
      if (next === "(") {
        op(">(");
        continue;
      }
      if (next === ">" || next === "|") i++;
      if (line[i + 1] === "&") {
        // `>&2` copies a descriptor. `>&file` writes a file.
        const m = /^&(\d+|-)(?![\w./])/.exec(line.slice(i + 1));
        if (m) {
          i += m[0].length;
          continue;
        }
        i++;
      }
      out.push({ type: "redirect", text: ">", quoted: false });
    } else {
      word = (word ?? "") + c;
      quotedOnly = false;
    }
  }
  flush();
  return out;
}

const ASSIGNMENT = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s;

/** No path is longer than this. A variable's value that grows past it is not followed. */
const MAX_EXPANDED = 4096;

/** What all the words of one command line may come to after their variables are filled in. */
const MAX_EXPANDED_TOTAL = 256 << 10;

/** The command lines that are remembered may hold this many characters together. */
const MAX_REMEMBERED = 8 << 20;

/** A command line is read once. `status` and `map` ask about the same commands for many files. */
const read = new Map<string, Map<string, Segment[]>>();
let remembered = 0;

/** Splits a command line into its simple commands, following `cd` and the variables that the line itself defines. */
export function readCommand(command: string, cwd: string): Segment[] {
  let byCwd = read.get(cwd);
  const known = byCwd?.get(command);
  if (known) return known;
  const segments = parseCommand(command, cwd);
  // What is kept is counted in characters: the line, its here-document bodies, and its words.
  const size = command.length * 2 + segments.reduce((n, s) => n + s.plain.length + s.argv.join("").length, 0);
  if (size > MAX_REMEMBERED / 16) return segments;
  if (remembered + size > MAX_REMEMBERED) {
    read.clear();
    remembered = 0;
    byCwd = undefined;
  }
  if (!byCwd) read.set(cwd, (byCwd = new Map()));
  byCwd.set(command, segments);
  remembered += size;
  return segments;
}

function parseCommand(command: string, cwd: string): Segment[] {
  const { line, bodies } = liftHeredocs(command);
  const vars = new Map<string, string>();
  // A line such as `A=$A$A; A=$A$A; …` doubles a value with every assignment. A value that grows past any path's
  // length is left as it was written, and then it is "unknown", like any other variable that cannot be followed.
  // The whole line also has a budget, so that many words of the allowed size cannot add up either.
  let budget = MAX_EXPANDED_TOTAL;
  const expand = (text: string): string => {
    if (budget <= 0 || text.length > MAX_EXPANDED) return text;
    let out = text;
    for (let depth = 0; depth < 4 && out.includes("$"); depth++) {
      // The length is counted while the text is put together, so a value that is too long is never built.
      let size = 0;
      let over = false;
      const next = out.replace(/\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/g, (all: string, name: string) => {
        const value = vars.get(name) ?? all;
        size += value.length;
        if (size > MAX_EXPANDED) over = true;
        return over ? "" : value;
      });
      if (over || next.length > MAX_EXPANDED) return text;
      out = next;
    }
    budget -= out.length;
    return out;
  };

  const segments: Segment[] = [];
  let dir: string | null = cwd === "" ? null : cwd;
  let current: Segment = { argv: [], plain: "", redirects: [], bodies: [], dir };
  let plain: string[] = [];
  let expectTarget = false;
  let skipWord = false;
  const close = (): void => {
    current.plain = plain.join(" ");
    if (current.argv.length > 0 || current.redirects.length > 0) {
      segments.push(current);
      const [program, target] = current.argv;
      if (program === "cd" && current.argv.length <= 2) {
        const to = target === undefined ? null : expand(target);
        dir = dir !== null && to !== null && !to.includes("$") && to !== "-" ? resolve(dir, to) : null;
      }
    }
    current = { argv: [], plain: "", redirects: [], bodies: [], dir };
    plain = [];
    expectTarget = false;
    skipWord = false;
  };

  for (const token of tokenize(line)) {
    if (token.type === "op") {
      // The word after `<` or `<<<` is input, not an argument.
      if (token.text === "<" || token.text === "<<<") skipWord = true;
      else close();
      continue;
    }
    if (token.type === "redirect") {
      expectTarget = true;
      continue;
    }
    if (token.text.startsWith(MARK)) {
      const body = bodies[Number(token.text.slice(MARK.length))];
      if (body !== undefined) current.bodies.push(body);
      continue;
    }
    if (skipWord) {
      skipWord = false;
      continue;
    }
    if (expectTarget) {
      expectTarget = false;
      const target = expand(token.text);
      if (!target.startsWith("/dev/")) current.redirects.push(target);
      continue;
    }
    const assignment = current.argv.length === 0 ? ASSIGNMENT.exec(token.text) : null;
    if (assignment) {
      vars.set(assignment[1]!, expand(assignment[2]!));
      continue;
    }
    current.argv.push(expand(token.text));
    plain.push(token.quoted ? "Q" : token.text);
  }
  close();
  return segments;
}

/** A path as a command wrote it, made absolute against the directory the command ran in. Null when it cannot be known. */
export function resolveIn(dir: string | null, word: string): string | null {
  if (word.includes("$") || word.includes("`")) return null;
  if (word.startsWith("~")) return null;
  if (isAbsolute(word)) return resolve(word);
  return dir === null ? null : resolve(dir, word);
}

/** The files that a command line writes through a redirect or through `tee`, as absolute paths where they can be known. */
export function writtenFiles(command: string, cwd: string): Array<{ word: string; path: string | null }> {
  const out: Array<{ word: string; path: string | null }> = [];
  for (const s of readCommand(command, cwd)) {
    for (const word of s.redirects) out.push({ word, path: resolveIn(s.dir, word) });
    if (s.argv[0] === "tee") {
      for (const word of s.argv.slice(1)) if (!word.startsWith("-")) out.push({ word, path: resolveIn(s.dir, word) });
    }
  }
  return out;
}
