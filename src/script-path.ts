/**
 * Reads the path that a Python or JavaScript text builds around a file's name, without running the text:
 * `f"{root}/src/a.ts"`, `root + "/src/a.ts"`, `os.path.join(root, "src/a.ts")`, `Path(root) / "src/a.ts"`.
 * A variable stands for what the text last gave it where it can be seen: by an assignment, by a loop over a list that
 * is written out, or by the calls of the function whose parameter it is. No I/O.
 */
import { homedir } from "node:os";
import { basename, dirname } from "node:path";

/** One thing that an expression can be. */
interface Reading {
  /** The path, or the part of it after the last piece that the text does not show. */
  path: string;
  /** A piece before `path` is not shown in the text, such as `sys.argv[1]`. */
  open: boolean;
  /** The directory, written out, that the piece which is not shown lies in. */
  under: string | null;
}

/** Everything that an expression can be. A loop variable has one reading for each item of its list. */
type Value = readonly Reading[];

/** One reading of a path in a script. */
export interface ScriptPath {
  /** From the root, or relative to a directory that the text does not show. */
  path: string;
  /** The path lies somewhere in this directory, and `path` is only its end. */
  under: string | null;
}

const UNSHOWN: Value = [{ path: "", open: true, under: null }];
const known = (path: string): Value => [{ path, open: false, under: null }];

/** How two pieces are put together. `under` drops what stands before a path from the root, as Python does. */
type Join = "text" | "after" | "under";

/** Calls that give a path made of their arguments. */
const JOINS =
  /(?:^|\.)(?:join|resolve|normalize|normpath|abspath|realpath|expanduser|fspath|str|String|Path|PurePath|PosixPath|PurePosixPath)$/;
/** Methods that give the path they are called on. */
const KEEPS = /^(?:resolve|absolute|expanduser|as_posix|toString|__str__)$/;
const HOME =
  /(?:(?:pathlib\.)?Path\.home\(\)|(?:os\.)?homedir\(\)|process\.env\.HOME\b|os\.environ\[(["'])HOME\1\]|os\.getenv\((["'])HOME\2\))/y;

/** How many variables may stand for one another before the reading stops. */
const DEPTH = 8;
/** How far before a name its expression may begin. */
const SPAN = 2000;
/** How many readings of one path are kept. */
const READINGS = 200;

/** A text is Python when it has an import or a function in Python's form. */
const PYTHON = /^\s*(?:import\s+[\w., ]+(?:;|$)|from\s+[\w.]+\s+import\b|def\s+\w+\()/m;

function appendOne(a: Reading, b: Reading, join: Join): Reading {
  if (join === "under" && (b.under !== null || (!b.open && /^[/~]/.test(b.path)))) return b;
  if (b.open) return { ...b, under: b.under ?? a.under ?? (!a.open && /^[/~]/.test(a.path) ? a.path : null) };
  return { ...a, path: join === "text" || (a.path === "" && !a.open) ? a.path + b.path : `${a.path}/${b.path}` };
}

const append = (a: Value, b: Value, join: Join): Value =>
  a.flatMap((x) => b.map((y) => appendOne(x, y, join))).slice(0, READINGS);

/** The directory of a path, where the path is known to its end. */
const parentOf = (value: Value): Value =>
  value.flatMap((r) => (r.open ? UNSHOWN : known(r.path === "" ? "" : dirname(r.path))));

/** The value of a quoted text, with `{x}` or `${x}` in it read as expressions. `given` fills `{}` and `{0}`. */
function template(
  script: ScriptText,
  body: string,
  dollar: boolean,
  at: number,
  depth: number,
  given?: { placed: readonly Value[]; named: ReadonlyMap<string, Value> },
): Value {
  const hole = dollar ? /\$\{([^{}]*)\}/g : /\{([^{}]*)\}/g;
  let value = known("");
  let from = 0;
  let next = 0;
  for (const m of body.matchAll(hole)) {
    value = append(value, known(body.slice(from, m.index)), "text");
    const inner = m[1]!.replace(/![rsa]$/, "").trim();
    // `"{root}/a.ts".format(root=x)` is filled by the call, and never by a variable of the same name.
    const piece = given
      ? ((/^\d*$/.test(inner) ? given.placed[inner === "" ? next++ : Number(inner)] : given.named.get(inner)) ??
        UNSHOWN)
      : script.evaluate(inner, at, depth);
    value = append(value, piece, "text");
    from = m.index + m[0].length;
  }
  return append(value, known(body.slice(from)), "text");
}

/** A place where a name gets its value. */
interface Binding {
  at: number;
  /** The function that the name belongs to, or null for the whole text. */
  scope: Scope | null;
  value: (depth: number) => Value;
}

/** A function, from the end of its parameters to the end of its body. */
interface Scope {
  name: string;
  /** Where the function is written, and where its parameters begin. */
  at: number;
  params: number;
  from: number;
  to: number;
}

export class ScriptText {
  readonly text: string;
  readonly python: boolean;
  /** The text with its comments and strings blanked, so that only what runs is searched. */
  readonly code: string;
  private bound: Map<string, Binding[]> | null = null;
  private functions: Scope[] | null = null;
  /** What the calls of a function give, by its name, the parameter and the depth. */
  private readonly given = new Map<string, Value>();
  private readonly calls = new Map<string, number[]>();

  constructor(text: string) {
    this.text = text;
    this.python = PYTHON.test(text);
    this.code = codeOf(text, this.python);
  }

  private scopes(): Scope[] {
    if (this.functions) return this.functions;
    const { text } = this;
    this.functions = [];
    const heads =
      /\bdef\s+(\w+)\s*\(|\bfunction\b\s*\*?\s*([\w$]*)\s*\(|\b(?:const|let|var)\s+([\w$]+)\s*=\s*(?:async\s*)?\((?=[^()\n]*\)[^\n]*=>)/g;
    for (const m of this.code.matchAll(heads)) {
      const params = m.index + m[0].length;
      const close = closing(text, params);
      if (close < 0) continue;
      let to = text.length;
      if (m[1] !== undefined) {
        // The body of a Python function is what is indented further than its `def`.
        const line = text.lastIndexOf("\n", m.index) + 1;
        const indent = /^[ \t]*/.exec(text.slice(line, m.index + 1))![0].length;
        const next = new RegExp(`\\n[ \\t]{0,${indent}}[^\\s#]`, "g");
        next.lastIndex = close;
        to = next.exec(text)?.index ?? to;
      } else {
        const brace = /^[^\n{]*\{/.exec(text.slice(close, close + 200));
        const end = brace ? closing(text, close + brace[0].length) : text.indexOf("\n", close);
        if (end >= 0) to = end;
      }
      this.functions.push({ name: m[1] ?? m[2] ?? m[3] ?? "", at: m.index, params, from: close, to });
    }
    return this.functions;
  }

  /** The innermost function that a place lies in. */
  private scopeOf(at: number): Scope | null {
    return this.scopes().findLast((s) => at > s.from && at < s.to) ?? null;
  }

  /** The parts of a list or of a call, from the place after its bracket. */
  private parts(from: number): Array<{ at: number; text: string }> {
    const end = closing(this.text, from);
    if (end < 0) return [];
    const parts: Array<{ at: number; text: string }> = [];
    for (let at = from; at < end;) {
      const next = Math.min(comma(this.text, at, end), end);
      if (this.text.slice(at, next).trim() !== "") parts.push({ at, text: this.text.slice(at, next) });
      at = next + 1;
    }
    return parts;
  }

  /** What the items of a list that is written out can be. */
  private items(from: number, at: number, depth: number): Value {
    if (depth >= DEPTH) return UNSHOWN;
    const head = /\s*(?:([[({])|([A-Za-z_$][\w$]*)\s*(?=[:)\n]))/y;
    head.lastIndex = from;
    const m = head.exec(this.text);
    if (m?.[1]) return this.parts(head.lastIndex).flatMap((p) => this.evaluate(p.text, p.at, depth + 1));
    const list = m?.[2] === undefined ? undefined : this.assignmentOf(m[2], at);
    return list === undefined ? UNSHOWN : this.items(list, at, depth + 1);
  }

  /** Where the last assignment before `at` puts the value of a name. */
  private assignmentOf(name: string, at: number): number | undefined {
    const found = [...this.code.slice(0, at).matchAll(ASSIGNS)].findLast((m) => m[2] === name);
    return found && found.index + found[0].length;
  }

  /** What the calls of a function give to one of its parameters. */
  private argument(scope: Scope, index: number, name: string, standard: Value | null, depth: number): Value {
    if (depth >= DEPTH || scope.name === "") return UNSHOWN;
    const key = `${scope.name} ${index} ${name} ${depth}`;
    const before = standard === null ? this.given.get(key) : undefined;
    if (before) return before;
    const values: Reading[] = [];
    for (const m of this.code.matchAll(callOf(scope.name))) {
      const from = m.index + m[0].length;
      if (values.length >= READINGS) break;
      if (this.scopes().some((s) => s.params === from)) continue;
      const parts = this.parts(from);
      const named = parts.find((p) => new RegExp(`^\\s*${name.replace(/\$/g, "\\$&")}\\s*=(?!=)`).test(p.text));
      // `put(text="x")` gives nothing to the first parameter, and `put(*all)` does not show what it gives.
      const spread = parts.some((p) => /^\s*(?:\*|\.\.\.)/.test(p.text));
      const placed = this.python ? parts.filter((p) => !/^\s*\w+\s*=(?!=)/.test(p.text)) : parts;
      const part = named ?? placed[index];
      if (spread && !named) {
        values.push(...UNSHOWN);
        continue;
      }
      if (part) values.push(...this.evaluate(named ? part.text.replace(/^[^=]*=/, "") : part.text, part.at, depth + 1));
      else values.push(...(standard ?? UNSHOWN));
    }
    const value = values.length > 0 ? values : UNSHOWN;
    if (standard === null) this.given.set(key, value);
    return value;
  }

  private bindings(name: string): Binding[] {
    if (!this.bound) {
      const bound = (this.bound = new Map<string, Binding[]>());
      const add = (key: string, at: number, scope: Scope | null, value: Binding["value"]): void => {
        const list = bound.get(key);
        if (list) list.push({ at, scope, value });
        else bound.set(key, [{ at, scope, value }]);
      };
      for (const m of this.code.matchAll(ASSIGNS)) {
        const from = m.index + m[0].length;
        add(m[2]!, m.index, this.scopeOf(m.index), (depth) => {
          const reader = new Reader(this, this.text, from, m.index, depth + 1);
          const value = reader.expression();
          // `a if x else b`, `a or b`: the text shows more than was read, so the value is not known.
          return reader.ended() ? value : UNSHOWN;
        });
      }
      for (const m of this.code.matchAll(/\bfor\s*\(?\s*(?:(?:const|let|var)\s+)?([\w$, ()]+?)\s+(?:in|of)\b/g)) {
        const names = m[1]!.match(/[A-Za-z_$][\w$]*/g) ?? [];
        const from = m.index + m[0].length;
        for (const key of names)
          add(key, m.index, this.scopeOf(m.index), (depth) =>
            names.length === 1 ? this.items(from, m.index, depth) : UNSHOWN,
          );
      }
      for (const scope of this.scopes()) {
        const params = this.parts(scope.params).filter((p) => !/^\s*(?:self|cls)\s*$/.test(p.text));
        for (const [index, p] of params.entries()) {
          const m = /^\s*([A-Za-z_$][\w$]*)[^=]*(?:=([^]*))?$/.exec(p.text);
          if (!m) continue;
          add(m[1]!, scope.from, scope, (depth) => {
            const standard = m[2] === undefined ? null : this.evaluate(m[2], p.at, depth + 1);
            return this.argument(scope, index, m[1]!, standard, depth);
          });
        }
      }
      for (const list of bound.values()) list.sort((a, b) => a.at - b.at);
    }
    return this.bound.get(name) ?? [];
  }

  /** What a variable can be at a place. A function sees its own names first, then those around it. */
  private variable(name: string, at: number, depth: number): Value {
    if (depth >= DEPTH) return UNSHOWN;
    const all = this.bindings(name);
    if (all.length === 0) return UNSHOWN;
    const around = this.scopes().filter((s) => at > s.from && at < s.to);
    for (const scope of around.toReversed()) {
      const own = all.findLast((b) => b.scope === scope && b.at < at);
      if (own) return own.value(depth);
    }
    const outer = all.filter((b) => b.scope === null);
    if (outer.length === 0) return UNSHOWN;
    if (around.length === 0) return outer.findLast((b) => b.at < at)?.value(depth) ?? UNSHOWN;
    // A function sees a name of the text around it as it is when the function is called.
    const times = this.callsOf(around[0]!, depth);
    // Where no call is found, two values leave open which one is meant, and then no path is known.
    if (times.length === 0) return outer.length === 1 ? outer[0]!.value(depth) : [];
    const seen = new Set(times.map((time) => outer.findLast((b) => b.at < time)));
    return [...seen].flatMap((b) => b?.value(depth) ?? UNSHOWN);
  }

  /** Where the text outside of all functions calls a function, itself or through other functions. */
  private callsOf(scope: Scope, depth: number): number[] {
    // A function without a name is given to a call, which runs it there.
    if (scope.name === "") return [scope.to];
    const known = this.calls.get(scope.name);
    if (known) return known;
    if (depth >= DEPTH) return [];
    const times = new Set<number>();
    for (const m of this.code.matchAll(callOf(scope.name))) {
      const at = m.index + m[0].length;
      if (this.scopes().some((s) => s.params === at)) continue;
      const outermost = this.scopes().find((s) => at > s.from && at < s.to);
      if (!outermost) times.add(at);
      else if (outermost.name !== scope.name) for (const t of this.callsOf(outermost, depth + 1)) times.add(t);
    }
    const list = [...times];
    this.calls.set(scope.name, list);
    return list;
  }

  /** The value of an expression that stands at `at` in the text. */
  evaluate(source: string, at: number, depth: number): Value {
    const reader = new Reader(this, source, 0, at, depth, (name) => this.variable(name, at, depth));
    const value = reader.expression();
    return reader.done() ? value : UNSHOWN;
  }

  lookup(name: string, at: number, depth: number): Value {
    return this.variable(name, at, depth);
  }

  /**
   * What the path can be that ends with the word from `start` to `end`.
   * The word stands in quotes with the rest of its expression before it, or bare, as in a list of files.
   */
  pathsAt(start: number, end: number): ScriptPath[] {
    const { text } = this;
    const word = text.slice(start, end);
    const quote = this.openingQuote(start);
    if (quote < 0) {
      // `${ROOT}/src/a.ts` with no quotes around it.
      return [{ path: home(text[start - 1] === "}" ? word.replace(/^\/+/, "") : word), under: null }];
    }
    const body = text.slice(quote + 1, start);
    // `"%s/src/a.ts" % root`: the piece that is filled in later is not looked for.
    if (/%[\w(]\S*$/.test(body)) return [];
    const from = this.expressionStart(quote);
    // `"{}/src/a.ts".format(root)`: the call after the string fills it.
    const call = text[end] === text[quote] && text.startsWith(".format(", end + 1) ? closing(text, end + 9) : -1;
    const sources = [call < 0 ? `${text.slice(from, end)}${text[quote]!}` : text.slice(from, call + 1)];
    // `os.system(f"cp new.ts {root}/src/a.ts")`: the path may be only the last word of the string.
    const space = body.replace(/\{[^{}]*\}/g, (hole) => "x".repeat(hole.length)).search(/\s\S*$/);
    const opens = text.slice(from, quote + 1);
    if (space >= 0 && /^[rbfuRBFU]*["'`]$/.test(opens))
      sources.push(`${opens}${body.slice(space + 1)}${word}${text[quote]!}`);
    return sources
      .flatMap((source) => new Reader(this, source, 0, from, 0).expression())
      .map((r): ScriptPath => {
        if (!r.open) return { path: home(r.path), under: null };
        return { path: r.path.replace(/^\/+/, ""), under: r.under === null ? null : home(r.under) };
      });
  }

  /** The quote that opens the string which `at` stands in, on the same line, or -1. */
  private openingQuote(at: number): number {
    let braces = 0;
    for (let i = at - 1; i >= 0; i--) {
      const c = this.text[i]!;
      if (c === "\n") return -1;
      if (c === "}") braces++;
      else if (c === "{" && braces > 0) braces--;
      else if (braces === 0 && (c === '"' || c === "'" || c === "`")) return i;
    }
    return -1;
  }

  /** Where the expression begins that the string at `quote` is the last part of. */
  private expressionStart(quote: number): number {
    const { text } = this;
    const least = Math.max(0, quote - SPAN);
    const space = (i: number): number => {
      while (i > least && /\s/.test(text[i - 1]!)) i--;
      return i;
    };
    /** The start of the operand that ends before `i`: a name with its calls, a string, or brackets. */
    const operand = (i: number): number => {
      while (i > least) {
        const c = text[i - 1];
        if (c === ")" || c === "]") {
          const open = this.bracket(i - 1, least);
          if (open < 0) return i;
          i = open;
        } else if (c === '"' || c === "'" || c === "`") {
          const open = text.lastIndexOf(c, i - 2);
          if (open < least) return i;
          i = open;
          while (i > least && /[rbfuRBFU]/.test(text[i - 1]!)) i--;
          return i;
        } else if (c !== undefined && /[\w$.]/.test(c)) {
          while (i > least && /[\w$.]/.test(text[i - 1]!)) i--;
        } else return i;
        if (!/[)\]\w$]/.test(text[i - 1] ?? "")) return i;
      }
      return i;
    };
    let start = quote;
    while (start > least && /[rbfuRBFU]/.test(text[start - 1]!)) start--;
    // Where the expression is known to begin. A call that is not read, as in `join(root, basename("src/a.ts"))`, belongs
    // to it only when something stands before the call that it is joined to.
    let sure = start;
    for (;;) {
      const i = space(start);
      const c = text[i - 1];
      if (c === "+" || c === "/") {
        const end = space(i - 1);
        const begin = operand(end);
        if (begin === end) return sure;
        start = sure = begin;
        continue;
      }
      if (c === "," || c === "(") {
        const open = c === "(" ? i - 1 : this.bracket(i - 1, least);
        if (open < 0 || text[open] !== "(") return sure;
        const begin = operand(open);
        const name = text.slice(begin, open);
        // Brackets that only hold a part together: `Path(root) / ("src/a.ts")`.
        if (name === "" && c === "(") {
          if (sure === start) sure = open;
          start = open;
          continue;
        }
        if (!JOINS.test(name) && !/\.joinpath$/.test(name)) {
          if (c === "," || begin === open) return sure;
          start = begin;
          continue;
        }
        start = sure = begin;
        continue;
      }
      return sure;
    }
  }

  /** The bracket that is open at `at`, read backwards. Strings on the way are passed over. */
  private bracket(at: number, least: number): number {
    const { text } = this;
    let depth = /[)\]}]/.test(text[at]!) ? 0 : 1;
    for (let i = at; i >= least; i--) {
      const c = text[i]!;
      if (c === '"' || c === "'" || c === "`") {
        const open = text.lastIndexOf(c, i - 1);
        if (open < least) return -1;
        i = open;
      } else if (/[)\]}]/.test(c)) depth++;
      else if (/[([{]/.test(c) && --depth === 0) return i;
    }
    return -1;
  }
}

/** Blanks the comments and the strings of a text, and keeps every place where it is. */
function codeOf(text: string, python: boolean): string {
  const skip = python
    ? /#[^\n]*|("""|''')[^]*?(?:\1|$)|"(?:\\[^]|[^"\\\n])*"?|'(?:\\[^]|[^'\\\n])*'?/g
    : /\/\/[^\n]*|\/\*[^]*?(?:\*\/|$)|`(?:\\[^]|[^`\\])*`?|"(?:\\[^]|[^"\\\n])*"?|'(?:\\[^]|[^'\\\n])*'?/g;
  return text.replace(skip, (part) => part.replace(/[^\n]/g, " "));
}

/** The calls of a function, up to the bracket. */
const callOf = (name: string): RegExp => new RegExp(`(?<![\\w$])${name.replace(/\$/g, "\\$&")}\\s*\\(`, "g");

/** A name that is given a value. */
const ASSIGNS = /(^|[\n;{]|\b(?:const|let|var)\s)[ \t]*([A-Za-z_$][\w$]*)[ \t]*(?::[^=\n;]*)?=(?![=>])/g;

/** Goes on from `at` to where `stop` holds outside of strings and brackets, or to the end of the text. */
function scan(text: string, at: number, end: number, stop: (c: string) => boolean): number {
  let depth = 0;
  for (let i = at; i < end; i++) {
    const c = text[i]!;
    if (depth === 0 && stop(c)) return i;
    if (c === '"' || c === "'" || c === "`") {
      for (i++; i < end && text[i] !== c; i++) if (text[i] === "\\") i++;
    } else if (/[([{]/.test(c)) depth++;
    else if (/[)\]}]/.test(c)) depth--;
  }
  return end;
}

const comma = (text: string, at: number, end: number): number => scan(text, at, end, (c) => c === ",");

/** The bracket that closes the one before `at`, or -1. */
function closing(text: string, at: number): number {
  const i = scan(text, at, text.length, (c) => /[)\]}]/.test(c));
  return i < text.length ? i : -1;
}

const home = (path: string): string => (/^~(?=\/|$)/.test(path) ? homedir() + path.slice(1) : path);

/** Reads one expression from the left. What it does not know is a value that the text does not show. */
class Reader {
  private readonly script: ScriptText;
  private readonly source: string;
  private readonly at: number;
  private readonly depth: number;
  private readonly variable: (name: string) => Value;
  private i: number;

  constructor(
    script: ScriptText,
    source: string,
    from: number,
    at: number,
    depth: number,
    variable: (name: string) => Value = (name) => script.lookup(name, at, depth),
  ) {
    this.script = script;
    this.source = source;
    this.i = from;
    this.at = at;
    this.depth = depth;
    this.variable = variable;
  }

  private space(lines: boolean): void {
    const blank = lines ? /\s/ : /[ \t]/;
    while (this.i < this.source.length && blank.test(this.source[this.i]!)) this.i++;
  }

  /** Whether nothing follows that belongs to the statement. */
  ended(): boolean {
    this.space(false);
    return /^(?:$|[\n;,)}#]|\/\/)/.test(this.source.slice(this.i, this.i + 2));
  }

  done(): boolean {
    this.space(true);
    // `{path:>10}`: what follows the colon says how the value is printed.
    return this.i >= this.source.length || this.source[this.i] === ":";
  }

  expression(inside = false): Value {
    let value = this.term(inside);
    for (;;) {
      this.space(inside);
      const c = this.source[this.i];
      if ((c !== "+" && c !== "/") || (c === "/" && this.source[this.i + 1] === "/")) return value;
      this.i++;
      value = append(value, this.term(true), c === "/" ? "under" : "text");
    }
  }

  private term(inside: boolean): Value {
    this.space(inside);
    const { source } = this;
    HOME.lastIndex = this.i;
    const homeAt = HOME.exec(source);
    if (homeAt) {
      this.i += homeAt[0].length;
      return this.members(known(homedir()), "");
    }
    const quoted = /[rbfuRBFU]{0,2}(["'`])/y;
    quoted.lastIndex = this.i;
    const open = quoted.exec(source);
    if (open) {
      const from = this.i + open[0].length;
      let to = from;
      while (to < source.length && source[to] !== open[1]) to += source[to] === "\\" ? 2 : 1;
      this.i = Math.min(to + 1, source.length);
      const body = source.slice(from, to);
      const dollar = open[1] === "`";
      const { script, at, depth } = this;
      if (source.startsWith(".format(", this.i)) {
        const start = this.i + 8;
        const end = closing(source, start);
        const placed: Value[] = [];
        const named = new Map<string, Value>();
        for (let i = start; i < end; i = comma(source, i, end) + 1) {
          const part = source.slice(i, comma(source, i, end));
          const name = /^\s*(\w+)\s*=(?!=)/.exec(part);
          const value = script.evaluate(name ? part.slice(name[0].length) : part, at, depth);
          if (name) named.set(name[1]!, value);
          else placed.push(value);
        }
        this.i = end < 0 ? source.length : end + 1;
        return this.members(template(script, body, false, at, depth, { placed, named }), "");
      }
      const holes = dollar || /f/i.test(open[0].slice(0, -1));
      return this.members(holes ? template(script, body, dollar, at, depth) : known(body), "");
    }
    if (source[this.i] === "(") {
      this.i++;
      const value = this.expression(true);
      this.space(true);
      if (this.i < source.length && source[this.i] !== ")") return UNSHOWN;
      this.i++;
      return this.members(value, "");
    }
    const word = /[A-Za-z_$][\w$]*/y;
    word.lastIndex = this.i;
    const name = word.exec(source);
    if (!name) return UNSHOWN;
    this.i += name[0].length;
    return this.members(null, name[0]);
  }

  /** Reads what hangs on a term: `.parent`, `.join(…)`, `[1]`. `value` is null while `name` is only a name. */
  private members(value: Value | null, name: string): Value {
    const { source } = this;
    const own = (): Value => value ?? (name.includes(".") ? UNSHOWN : this.variable(name));
    for (;;) {
      const c = source[this.i];
      if (c === ".") {
        const member = /\.([A-Za-z_$][\w$]*)/y;
        member.lastIndex = this.i;
        const m = member.exec(source);
        if (!m) return own();
        this.i += m[0].length;
        const called = source[this.i] === "(";
        const empty = called && /^\(\s*\)/.test(source.slice(this.i, this.i + 20));
        if (empty && KEEPS.test(m[1]!)) {
          value = own();
          this.i = source.indexOf(")", this.i) + 1;
        } else if (!called && m[1] === "parent") {
          value = parentOf(own());
        } else if (called && m[1] === "joinpath") {
          value = append(own(), this.args("under"), "under");
        } else if (value !== null) {
          // `require("path").join(…)`: the call decides, and not what it hangs on.
          value = called && JOINS.test(m[1]!) ? this.args(this.joinOf(m[1]!)) : this.unknownOf(value, called);
        } else name += m[0];
      } else if (c === "(") {
        if (value !== null) {
          this.args("after");
          value = UNSHOWN;
        } else if (/(?:^|\.)dirname$/.test(name)) {
          value = parentOf(this.args("after"));
        } else if (/(?:^|\.)basename$/.test(name)) {
          value = this.args("after").flatMap((r) => (r.path === "" ? UNSHOWN : known(basename(r.path))));
        } else {
          const args = this.args(this.joinOf(name));
          value = JOINS.test(name) ? args : UNSHOWN;
        }
      } else if (c === "[") {
        this.args("after");
        value = UNSHOWN;
      } else return own();
    }
  }

  /** A path on which something is done that is not read here. It stays in the directory where it was. */
  private unknownOf(value: Value, called: boolean): Value {
    if (called) this.args("after");
    return value.flatMap((r) => append(r.open ? [r] : parentOf([r]), UNSHOWN, "after"));
  }

  /** `path.join` of Node puts its parts one after another. The others start again at a path from the root. */
  private joinOf(name: string): Join {
    return /(?:^|\.)join$/.test(name) && !this.script.python ? "after" : "under";
  }

  /** The arguments of a call, joined into one path, and the place after its bracket. */
  private args(join: Join): Value {
    const { source } = this;
    this.i++;
    let value: Value | null = null;
    for (;;) {
      this.space(true);
      const c = source[this.i];
      if (c === undefined) return value ?? UNSHOWN;
      if (c === ")" || c === "]") {
        this.i++;
        return value ?? UNSHOWN;
      }
      if (c === ",") {
        this.i++;
        continue;
      }
      const from = this.i;
      const next = this.expression(true);
      value = value === null ? next : append(value, next, join);
      this.space(true);
      if (this.i < source.length && !/[,)\]]/.test(source[this.i]!)) {
        this.skipArgument();
        value = append(value, UNSHOWN, "after");
      }
      if (this.i === from) this.i++;
    }
  }

  /** Goes on to the end of an argument that cannot be read. */
  private skipArgument(): void {
    let depth = 0;
    for (; this.i < this.source.length; this.i++) {
      const c = this.source[this.i]!;
      if (/[([{]/.test(c)) depth++;
      else if (depth === 0 && /[,)\]]/.test(c)) return;
      else if (/[)\]}]/.test(c)) depth--;
    }
  }
}
