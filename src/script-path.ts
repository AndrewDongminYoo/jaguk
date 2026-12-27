/**
 * Decides whether a Python or JavaScript text that names a file can mean one file, without running the text.
 * It does not follow the program. Only a few plain forms are read, and they decide alone:
 * a full path, a name that is opened as it stands, and a name joined to a directory or to a constant.
 * For every other form, one other directory that is written out anywhere in the text leaves the file unknown,
 * because the name may have been joined to that directory in a way that is not read here. No I/O.
 */
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, normalize, resolve } from "node:path";

/** What is known of the file that is asked about. */
export interface Target {
  /** The file's path from the top of its checkout, or its name outside of a repository. */
  rel: string;
  /** Whether a full path is this file, here or in another checkout of its repository. */
  is: (path: string) => boolean;
  /** Whether a directory holds the file, at any depth, here or in another checkout of its repository. */
  isUnder: (dir: string) => boolean;
  /** Whether the file's own path ends with a relative one. */
  endsWith: (path: string) => boolean;
}

interface Literal {
  /** Where the opening quote is, and the place after the closing one. */
  at: number;
  end: number;
  body: string;
}

/** A place where the text goes to another directory. `to` is null when the directory is not written out. */
interface Move {
  at: number;
  to: string | null;
}

/** What a name stands for: a directory that is written out, or a value from outside of the text. */
type Base = { dir: string } | "outside";

/** A text is Python when it has an import or a function in Python's form. Used where the program is not known. */
const PYTHON = /^\s*(?:import\s+[\w., ]+(?:;|$)|from\s+[\w.]+\s+import\b|def\s+\w+\()/m;

/** A script that makes a temporary directory may write its files there, under any name. */
const MAKES_TEMP = /\b(?:mkdtemp|mkdtempSync|mktemp|tempfile|tmpdir|TemporaryDirectory|NamedTemporaryFile)\b/;
/** The home directory is a directory like one that is written out. */
const USES_HOME = /\bPath\.home\(|\bhomedir\(|\benv\.HOME\b/;

/** A value that the text gets from the command line, or the directory in which it runs. */
const OUTSIDE = /^(?:sys\.argv\[\d+\]|process\.argv\[\d+\]|os\.getcwd\(\)|process\.cwd\(\)|Path\.cwd\(\))$/;

/** Calls that take a path as it stands. What they are given is not the beginning of another path. */
const OPENS = /(?:\bopen|\breadFile(?:Sync)?|\bwriteFile(?:Sync)?|\bappendFile(?:Sync)?|\brequire|\bimport)\(\s*$/;
/** Calls that join their arguments into one path. */
const JOINS = /(?:\bos\.path\.join|\bpath\.join|(?<![\w$.])join|\)\.join|\bpath\.resolve)\(\s*$/;
/** The same, with arguments that are names. */
const JOINED_WITH = new RegExp(JOINS.source.replace(/\$$/, "[\\w$.,\\s\\x01]*$"));
/** How many pieces of one path are looked at. */
const PIECES = 12;
const PATH_CALL = /(?<![\w$.])(?:pathlib\.)?Path\(\s*$/;

/** Places that hold programs and devices, and no checkout. */
const SYSTEM = /^\/(?:dev|usr|bin|sbin|etc|opt\/homebrew\/bin)(?:\/|$)/;

const CHANGES_DIR = /\bchdir\(\s*/g;

const home = (path: string): string => (/^~(?=\/|$)/.test(path) ? homedir() + path.slice(1) : path);

/** Finds a name where it stands alone. */
const alone = (name: string): string => `(?<![\\w$.])${name.replace(/\$/g, "\\$&")}(?![\\w$])`;

/** Strings, comments and patterns. A string in three quotes is one in either language. */
function tokens(python: boolean): RegExp {
  const strings = String.raw`"""[^]*?(?:"""|$)|'''[^]*?(?:'''|$)|"(?:\\[^]|[^"\\\n])*"?|'(?:\\[^]|[^'\\\n])*'?`;
  if (python) return new RegExp(`#[^\\n]*|${strings}`, "g");
  const comments = String.raw`\/\/[^\n]*|\/\*[^]*?(?:\*\/|$)`;
  const template = "`(?:\\\\[^]|[^`\\\\])*`?";
  const pattern = String.raw`(?<=[=(,:!&|?{};[]\s*)\/(?![/*])(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\\n[])+\/[a-z]*`;
  return new RegExp([comments, template, pattern, strings].join("|"), "g");
}

export class ScriptText {
  readonly text: string;
  /** The text with its comments blanked, and `\x01` for every character of a string. Every place stays where it is. */
  readonly code: string;
  private readonly literals: Literal[] = [];
  private readonly constants = new Map<string, Base | null>();
  private elsewhere: boolean | null = null;

  constructor(text: string, python: boolean = PYTHON.test(text)) {
    this.text = text;
    this.code = text.replace(tokens(python), (token: string, at: number) => {
      const quote = /^(?:"""|'''|["'`])/.exec(token)?.[0];
      if (quote) {
        const closed = token.length >= 2 * quote.length && token.endsWith(quote);
        const body = token.slice(quote.length, closed ? -quote.length : undefined);
        this.literals.push({ at, end: at + token.length, body });
      }
      return token.replace(/[^\n]/g, quote ? "\x01" : " ");
    });
  }

  /** Whether the text may write to a file called `name` that is this one, when it runs in `cwd`. */
  canMean(name: string, cwd: string, target: Target): boolean {
    const { text } = this;
    const moves = this.moves();
    let any = false;
    for (let at = text.indexOf(name); at >= 0; at = text.indexOf(name, at + 1)) {
      const end = at + name.length;
      if (end < text.length && /[\w-]/.test(text[end]!)) continue;
      let start = at;
      while (start > 0 && /[\w@.+\-/~$]/.test(text[start - 1]!)) start--;
      any = true;
      if (this.means(start, end, cwd, moves, target)) return true;
      // `open("my folder/a.ts")`: a string that ends with the name may be one path with spaces in it.
      const literal = this.literalAt(start);
      const from = literal ? literal.at + 1 : start;
      if (literal?.end === end + 1 && /\s/.test(text.slice(from, start)) && !/["'{$%]/.test(text.slice(from, start))) {
        if (this.means(from, end, cwd, moves, target)) return true;
      }
    }
    // A script that gets the file's name as an argument does not hold it.
    return !any && moves.length === 0;
  }

  private means(start: number, end: number, cwd: string, moves: readonly Move[], target: Target): boolean {
    const { text } = this;
    let word = text.slice(start, end);
    const literal = this.literalAt(start);
    const before = text.slice(Math.max(0, start - 60), start);
    /** The word begins its string. */
    const first = literal !== null && /^(?:"""|'''|["'`])$/.test(text.slice(literal.at, start));
    const lead = literal === null ? "" : this.lead(literal, 200);

    // A piece that is filled in: `{root}/a.ts`, `${root}/a.ts`, `%s/a.ts`, `$ROOT/a.ts`, `root + "/a.ts"`.
    let hangs = before.endsWith("}") || (first && /\+\s*$/.test(lead));
    if (/%(?:\(\w+\))?$/.test(before)) {
      hangs = true;
      word = word.replace(/^\w/, "");
    } else if (/^\$\w+\//.test(word)) {
      if (word.startsWith("$HOME/")) return target.is(resolve(homedir() + word.slice(5)));
      hangs = true;
      word = word.replace(/^\$\w+/, "");
    }
    if (!hangs && /^(?:\/|~\/)/.test(word)) {
      // `path.join("/backup", "/work/app/a.ts")` is not the file itself.
      return target.is(resolve(home(word))) && (!/[+/,]\s*$/.test(lead) || !this.namesElsewhere(target));
    }

    const base = literal === null ? null : this.baseOf(literal, start, first);
    if (base !== null && base !== "outside") {
      // `root + "a.ts"` and `f"{root}a.ts"` put no `/` between the two.
      const text = before.endsWith("}") || /\+\s*$/.test(lead);
      word = text ? base.dir + word : `${base.dir}/${word}`;
      if (isAbsolute(base.dir)) return target.is(resolve(word));
      hangs = false;
    }

    // `open("src/a.ts", "w")`: the name is the whole path. Otherwise another directory in the text may come before it.
    const complete = first && literal.end <= end + 3 && this.isOpened(literal, lead);
    if (!complete && base !== "outside" && this.namesElsewhere(target)) return false;

    // `f"/work/{x}/a.ts"` and `join(root, "lib", "a.ts")` hold a piece before the name that may lead elsewhere.
    if (hangs && literal !== null && /^["'`]{1,3}[/~]/.test(text.slice(literal.at, start))) return false;
    if (literal !== null && base === null && this.passesElsewhere(literal, target)) return false;

    const move = moves.findLast((m) => m.at < start);
    if (move) return !hangs && base !== "outside" && move.to !== null && target.is(resolve(move.to, word));
    if (!hangs && cwd !== "" && target.is(resolve(cwd, word))) return true;

    const tail = normalize(word.replace(/^\/+/, "")).replace(/^(?:\.\.\/)+/, "");
    if (!target.endsWith(tail)) return false;
    if (tail === target.rel || tail.endsWith(`/${target.rel}`)) return true;
    // `src / "a.ts"`: only the end of the path stands here, so the directory of the file must be named too.
    if (complete) return cwd === "";
    const parent = basename(dirname(`${target.rel.slice(0, -tail.length)}x`));
    return this.literals.some((l) => `/${l.body}/`.includes(`/${parent}/`));
  }

  /** The string that a place lies in. */
  private literalAt(at: number): Literal | null {
    let low = 0;
    let high = this.literals.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      if (this.literals[mid]!.end <= at) low = mid + 1;
      else high = mid;
    }
    const found = this.literals[low];
    return found && found.at < at ? found : null;
  }

  /** The code before a string, without the letters that belong to the string, as in `f"…"`. */
  private lead(literal: Literal, span: number): string {
    return this.code.slice(Math.max(0, literal.at - span), literal.at).replace(/(?<![\w$])[rbfu]{1,2}$/i, "");
  }

  /** The directory that a name in a string is joined to, where one plain form says it. */
  private baseOf(literal: Literal, start: number, first: boolean): Base | null {
    const left = this.lead(literal, 200);
    // `f"{root}/a.ts"`. Without the `f` the braces are filled by a call, with anything.
    const hole = /^(?:"""|'''|["'`])\$?\{([A-Za-z_$][\w$]*)\}$/.exec(this.text.slice(literal.at, start));
    if (hole) {
      const filled = this.text[literal.at] === "`" || /f/i.test(this.text.slice(literal.at - 2, literal.at));
      return filled && !this.isJoined(left) ? this.constant(hole[1]!) : null;
    }
    if (!first) return null;
    // `root + "/a.ts"`, `root / "a.ts"`
    const operand = /(?<![\w$.])([A-Za-z_$][\w$]*)\s*[+/]\s*$/.exec(left);
    if (operand) return this.isJoined(left.slice(0, operand.index)) ? null : this.constant(operand[1]!);
    // `join(root, "a.ts")`
    const argument = /(?<![\w$.])([A-Za-z_$][\w$]*)\s*,\s*$/.exec(left);
    if (argument) return JOINS.test(left.slice(0, argument.index)) ? this.constant(argument[1]!) : null;
    // `join("/work", "a.ts")`, `Path("/work") / "a.ts"`, `"/work" + "/a.ts"`
    const previous = this.literals[this.literals.indexOf(literal) - 1];
    if (!previous || /[{$%]/.test(previous.body)) return null;
    const between = this.code.slice(previous.end, literal.at).replace(/[rbfu]{1,2}$/i, "");
    const front = this.lead(previous, 60);
    const joins =
      (/^\s*,\s*$/.test(between) && JOINS.test(front)) ||
      (/^\s*\)\s*\/\s*$/.test(between) && PATH_CALL.test(front) && !this.isJoined(front.replace(PATH_CALL, ""))) ||
      (/^\s*\+\s*$/.test(between) && !this.isJoined(front));
    return joins ? { dir: home(previous.body) } : null;
  }

  /** Whether an operand has something before it that it may be joined to. */
  private isJoined(lead: string): boolean {
    return !/(?:^|[(=;\n[{:]|\b(?:return|in|of|await)\s)[ \t]*$/.test(lead);
  }

  /**
   * What a name stands for that gets one value in the whole text, on a line of its own.
   * A name that stands anywhere where it could get another value is not a constant.
   */
  private constant(name: string): Base | null {
    const known = this.constants.get(name);
    if (known !== undefined) return known;
    const { code, text } = this;
    const n = alone(name);
    const assigned = [...code.matchAll(new RegExp(`${n}[^\\n=();]*(?<![!<>])=(?![=>])`, "g"))];
    const otherwise = new RegExp(
      [
        // Loops, `with … as root`, `global root`, `lambda root:`, `def put(root)`, `root =>`, `(root) =>`, `put(root) {`
        `\\b(?:for|as|import|global|nonlocal|lambda|del)\\b[^\\n:]*?${n}`,
        `\\b(?:def|function)\\b[^(]*\\([^)]*${n}`,
        `${n}\\s*=>`,
        `\\([^()]*${n}[^()]*\\)\\s*(?:=>|\\{)`,
        `[[{][^\\]}=\\n]*${n}[^\\]}=\\n]*[\\]}]\\s*=(?!=)`,
      ].join("|"),
    );
    let base: Base | null = null;
    const only = assigned.length === 1 && !otherwise.test(code) ? assigned[0]! : null;
    if (only && /^\s*(?::[^=]*)?=$/.test(only[0].slice(name.length))) {
      const next = text.indexOf("\n", only.index);
      const head = code.slice(code.lastIndexOf("\n", only.index) + 1, only.index);
      const value = text.slice(only.index + only[0].length, next < 0 ? undefined : next);
      const continued = next >= 0 && /^\s*[+./?|&%]/.test(text.slice(next, next + 200));
      if (/(?:^|;)\s*(?:(?:export|const|let|var)\s+)*$/.test(head) && !continued) base = this.value(value);
    }
    this.constants.set(name, base);
    return base;
  }

  /** A value that is one string, one string in `Path(…)`, or one that comes from outside. */
  private value(source: string): Base | null {
    const string =
      /^\s*(?:(?:pathlib\.)?Path\(|os\.path\.expanduser\()?\s*r?(["'`])([^"'`\\{}$%]*)\1\s*\)?\s*(?:$|[;#]|\/\/)/.exec(
        source,
      );
    if (string) return { dir: home(string[2]!) };
    const plain = source.replace(/\s*(?:;.*|#.*|\/\/.*)?$/, "").trim();
    return OUTSIDE.test(/^Path\((.*)\)$/.exec(plain)?.[1] ?? plain) ? "outside" : null;
  }

  /** Whether a path is opened as it stands, or is given to a constant that is only ever opened. */
  private isOpened(literal: Literal, lead: string): boolean {
    const after = this.code.slice(literal.end, literal.end + 40);
    // `open("a.ts", "w")`, `Path("a.ts").write_text(…)`
    const opens = (front: string, back: string): boolean =>
      (OPENS.test(front) && /^\s*[,)]/.test(back)) ||
      (PATH_CALL.test(front) && /^\s*\)\s*\.(?:open|(?:read|write)_(?:text|bytes))\(/.test(back));
    if (opens(lead, after)) return true;
    const given = /(?:^|\n|;)[ \t]*(?:(?:const|let|var)\s+)?([A-Za-z_$][\w$]*)\s*=\s*$/.exec(lead)?.[1];
    if (!given || !/^[ \t]*(?:$|[\n;])/.test(after) || this.constant(given) === null) return false;
    // A use inside of a string, as in `f"/other/{p}"`, is not in the code.
    if (this.literals.some((l) => new RegExp(`\\{[^{}]*${alone(given)}`).test(l.body))) return false;
    const uses = [...this.code.matchAll(new RegExp(alone(given), "g"))].slice(1);
    return (
      uses.length > 0 &&
      uses.every((m) => {
        const end = m.index + given.length;
        return opens(this.code.slice(Math.max(0, m.index - 40), m.index), this.code.slice(end, end + 40));
      })
    );
  }

  /** Whether the text names a directory that does not hold this file, where a file of the same name could go. */
  private namesElsewhere(target: Target): boolean {
    this.elsewhere ??=
      MAKES_TEMP.test(this.code) ||
      USES_HOME.test(this.code) ||
      this.literals.some((l) => {
        if (l.body === "HOME") return true;
        if (l.body.includes("\n")) return false;
        // `os.system("cd /other && cp a b")`
        if (/(?:^|[\s;&(])(?:cd|pushd)\s/.test(l.body)) return true;
        if (!/^(?:\/[\w.@{$-]|~\/|~$)/.test(l.body) || SYSTEM.test(l.body)) return false;
        const lead = this.lead(l, 60);
        // The second part of a path goes to this file only when the file's own path has it.
        if (/\+\s*$/.test(lead)) return !`/${target.rel}/`.includes(l.body.replace(/\/*$/, "/"));
        if (!/[{$%]/.test(l.body) && this.isOpened(l, lead)) return false;
        const hole = l.body.search(/[{$%]/);
        const shown = hole < 0 ? l.body : l.body.slice(0, l.body.lastIndexOf("/", hole));
        const full = resolve(home(shown === "" ? "/" : shown));
        return !target.is(full) && !target.isUnder(full);
      });
    return this.elsewhere;
  }

  /** Whether a string before this one, joined to it, holds a directory that is not on the way to the file. */
  private passesElsewhere(literal: Literal, target: Target): boolean {
    let next = literal;
    let commas = false;
    let last = this.literals.indexOf(literal);
    // More pieces than this are a list of files and not one path.
    for (const least = Math.max(0, last - PIECES); last > least;) {
      const piece = this.literals[--last]!;
      const between = this.code.slice(piece.end, next.at).replace(/(?<![\w$])[rbfu]{1,2}$/i, "");
      if (!/^\s*[)\]]*\s*[+/,][\s\w$.()[\]+/,]*$/.test(between)) return false;
      commas ||= between.includes(",");
      const body = piece.body.replace(/^\/+|\/+$/g, "");
      const leads = body !== "" && !/^[/~]/.test(piece.body.trim()) && !`/${target.rel}/`.includes(`/${body}/`);
      const suffix = /\+\s*$/.test(this.lead(piece, 60)) && !`/${target.rel}/`.includes(`/${body}/`);
      // `["b.ts", "a.ts"]` and `put("b.ts", "a.ts")` are two paths. Only a call that joins makes one of them.
      if ((leads || suffix) && (!commas || JOINED_WITH.test(this.lead(piece, 200)))) return true;
      next = piece;
    }
    return false;
  }

  private moves(): Move[] {
    return [...this.code.matchAll(CHANGES_DIR)].map((m) => {
      const literal = this.literals.find((l) => l.at >= m.index && l.at <= m.index + m[0].length);
      const dir = literal && /^\s*\)/.test(this.code.slice(literal.end, literal.end + 20)) ? home(literal.body) : "";
      return { at: m.index, to: isAbsolute(dir) ? dir : null };
    });
  }
}
