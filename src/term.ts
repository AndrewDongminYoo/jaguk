/** Terminal output helpers: colour, display width, and time. */

let colour = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;
if (process.env.FORCE_COLOR && process.env.FORCE_COLOR !== "0") colour = true;

export function setColour(on: boolean): void {
  colour = on;
}

const wrap =
  (open: string, close: string) =>
  (s: string): string =>
    colour && s !== "" ? `\x1b[${open}m${s}\x1b[${close}m` : s;

export const bold = wrap("1", "22");
export const dim = wrap("2", "22");
export const italic = wrap("3", "23");
export const underline = wrap("4", "24");
export const fg = (n: number, s: string): string => wrap(`38;5;${n}`, "39")(s);
export const bg = (n: number, s: string): string => wrap(`48;5;${n}`, "49")(s);
export const red = (s: string): string => fg(203, s);
export const yellow = (s: string): string => fg(220, s);
export const green = (s: string): string => fg(78, s);
export const grey = (s: string): string => fg(244, s);

/** Colours for session labels: distinct on dark and light backgrounds, in the order they are handed out. */
export const PALETTE = [39, 208, 78, 170, 220, 44, 141, 203, 113, 215, 75, 176];

export const LABELS = "ABCDEFGHJKLMNPQRSTUVWXYZ";

function charWidth(code: number): number {
  if (code === 0) return 0;
  if (code < 0x20 || (code >= 0x7f && code < 0xa0)) return 0;
  if (code >= 0x300 && code <= 0x36f) return 0;
  if (code === 0x200b || code === 0x200d || (code >= 0xfe00 && code <= 0xfe0f)) return 0;
  if (
    (code >= 0x1100 && code <= 0x115f) ||
    (code >= 0x2e80 && code <= 0xa4cf) ||
    (code >= 0xac00 && code <= 0xd7a3) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xfe30 && code <= 0xfe4f) ||
    (code >= 0xff00 && code <= 0xff60) ||
    (code >= 0xffe0 && code <= 0xffe6) ||
    (code >= 0x1f300 && code <= 0x1faff) ||
    (code >= 0x20000 && code <= 0x3fffd)
  ) {
    return 2;
  }
  return 1;
}

const ANSI = /\x1b\[[0-9;]*m/g;

/** Columns a string takes on screen. Hangul and other wide characters take two. */
export function width(s: string): number {
  let w = 0;
  for (const ch of s.replace(ANSI, "")) w += charWidth(ch.codePointAt(0)!);
  return w;
}

const UNSAFE = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
const REPLACEMENT = String.fromCodePoint(0xfffd);

/**
 * Makes text from a transcript, a file or a commit harmless to print.
 * A control character could move the cursor, retitle the window or hide what follows, and a bidirectional override
 * could show a line in an order it does not have. A tab becomes spaces, a line break a space, the rest a visible mark.
 */
export function safe(s: string): string {
  return s.replace(UNSAFE, (c) => (c === "\t" ? "    " : c === "\n" ? " " : REPLACEMENT));
}

const NOT_OURS = /\x1b\[[0-9;]*m|[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g;

/**
 * The last check before the terminal. Only line breaks and the colour codes that this program writes pass;
 * any other control character that reached the output is replaced.
 */
export function scrub(text: string): string {
  return text.replace(NOT_OURS, (m) => (m.length > 1 ? m : REPLACEMENT));
}

/** Prints text that is ready for the screen. */
export function print(text: string): void {
  process.stdout.write(scrub(text.endsWith("\n") ? text : `${text}\n`));
}

/**
 * Prints a value as JSON.
 * C1 control characters and the characters that reorder text, which JSON leaves as they are, are written as escapes.
 */
export function printJson(value: unknown): void {
  const text = JSON.stringify(value, null, 2).replace(
    /[\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
  process.stdout.write(`${text}\n`);
}

/** Cuts plain text to at most `max` columns, ending in an ellipsis when something was cut. */
export function truncate(raw: string, max: number): string {
  if (max <= 0) return "";
  const s = safe(raw);
  if (width(s) <= max) return s;
  let w = 0;
  let out = "";
  for (const ch of s) {
    const cw = charWidth(ch.codePointAt(0)!);
    if (w + cw > max - 1) break;
    out += ch;
    w += cw;
  }
  return `${out}…`;
}

export function padEnd(s: string, cols: number): string {
  const w = width(s);
  return w >= cols ? s : s + " ".repeat(cols - w);
}

export function padStart(s: string, cols: number): string {
  const w = width(s);
  return w >= cols ? s : " ".repeat(cols - w) + s;
}

/** Collapses a prompt to one line. */
export function oneLine(s: string): string {
  return safe(s.replace(/\s+/g, " ").trim());
}

export function columns(): number {
  return process.stdout.columns && process.stdout.columns > 40 ? Math.min(process.stdout.columns, 160) : 110;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const two = (n: number): string => String(n).padStart(2, "0");

/** "Dec 25 13:10" in local time. */
export function stamp(ts: number): string {
  if (!ts) return "            ";
  const d = new Date(ts);
  return `${MONTHS[d.getMonth()]} ${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`;
}

export function clock(ts: number): string {
  const d = new Date(ts);
  return `${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`;
}

export function ago(ts: number, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - ts) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}

export interface Segment {
  n: number;
  colour: number;
}

/** A proportional bar of coloured blocks. Every non-zero segment gets at least one cell. */
export function bar(segments: Segment[], cells: number): string {
  const total = segments.reduce((n, s) => n + s.n, 0);
  if (total === 0 || cells <= 0) return "";
  const live = segments.filter((s) => s.n > 0);
  const sizes = live.map((s) => Math.max(1, Math.round((s.n / total) * cells)));
  let over = sizes.reduce((a, b) => a + b, 0) - cells;
  while (over > 0) {
    const i = sizes.indexOf(Math.max(...sizes));
    if (sizes[i]! <= 1) break;
    sizes[i]! -= 1;
    over--;
  }
  return live.map((s, i) => fg(s.colour, "█".repeat(sizes[i]!))).join("");
}

/** A path with the home directory written as `~`. */
export function tilde(path: string): string {
  const home = process.env.HOME ?? "";
  return home !== "" && (path === home || path.startsWith(`${home}/`)) ? `~${path.slice(home.length)}` : path;
}

export function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** Prints through a pager when the output is taller than the terminal. */
export async function page(text: string): Promise<void> {
  const clean = scrub(text.endsWith("\n") ? text : `${text}\n`);
  const rows = process.stdout.rows ?? 0;
  if (!process.stdout.isTTY || rows === 0 || clean.split("\n").length <= rows || process.env.JAGUK_NO_PAGER) {
    process.stdout.write(clean);
    return;
  }
  const { spawnSync } = await import("node:child_process");
  const pager = process.env.PAGER && process.env.PAGER.trim() !== "" ? process.env.PAGER : "less";
  const args = /(^|\/)less$/.test(pager) ? ["-RFX"] : [];
  const r = spawnSync(pager, args, { input: clean, stdio: ["pipe", "inherit", "inherit"] });
  if (r.error) process.stdout.write(clean);
}
