import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { buildDemo } from "../src/demo.ts";
import { Store } from "../src/store.ts";
import { bar, oneLine, padEnd, safe, scrub, setColour, truncate, width } from "../src/term.ts";

const dir = mkdtempSync(join(tmpdir(), "jaguk-term-"));
after(() => rmSync(dir, { recursive: true, force: true }));

// Control characters are built from their codes, so that this file holds none.
const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);
const CR = String.fromCharCode(13);
const CSI8 = String.fromCharCode(0x9b);
const RLO = String.fromCodePoint(0x202e);
const MARK = String.fromCodePoint(0xfffd);

test("width counts Hangul as two columns and ignores colour codes", () => {
  assert.equal(width("abc"), 3);
  assert.equal(width("자국"), 4);
  assert.equal(width(`${ESC}[1mab${ESC}[22m`), 2);
  assert.equal(width(padEnd("자국", 6)), 6);
});

test("truncate cuts on a column boundary and marks the cut", () => {
  assert.equal(truncate("hello world", 8), "hello w…");
  assert.equal(truncate("자국을 남긴다", 7), "자국을…");
  assert.equal(truncate("short", 10), "short");
});

test("safe replaces what could drive the terminal", () => {
  assert.equal(safe(`a${ESC}]0;owned${BEL}b`), `a${MARK}]0;owned${MARK}b`);
  assert.equal(safe(`one${CR}two`), `one${MARK}two`);
  assert.equal(safe(`a${CSI8}2Jb`), `a${MARK}2Jb`);
  assert.equal(safe(`x${RLO}y`), `x${MARK}y`);
  assert.equal(safe("a\tb\nc"), "a    b c");
  assert.equal(safe("plain 한글 text"), "plain 한글 text");
  // The helpers that shorten outside text make it safe as well.
  assert.equal(truncate(`a${ESC}[2Jb`, 20), `a${MARK}[2Jb`);
  assert.equal(oneLine(`  a${ESC}c  \n b `), `a${MARK}c b`);
});

test("scrub lets colour codes and line breaks through, and nothing else", () => {
  const coloured = `${ESC}[38;5;39mA${ESC}[39m line\nnext`;
  assert.equal(scrub(coloured), coloured);
  assert.equal(scrub(`a${ESC}[2Jb`), `a${MARK}[2Jb`);
  assert.equal(scrub(`a${ESC}]0;t${BEL}b${CR}c`), `a${MARK}]0;t${MARK}b${MARK}c`);
});

test("bar gives every non-zero segment a cell and fills the width", () => {
  setColour(false);
  assert.equal(
    bar(
      [
        { n: 99, colour: 1 },
        { n: 1, colour: 2 },
      ],
      10,
    ),
    "██████████",
  );
  assert.equal(bar([{ n: 0, colour: 1 }], 10), "");
});

test("the index file and its journal are readable by the owner only", () => {
  const file = join(dir, "cache", "index.sqlite");
  const store = new Store(file);
  try {
    store.transaction(() => store.db.exec("CREATE TABLE IF NOT EXISTS probe(x)"));
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(statSync(join(dir, "cache")).mode & 0o777, 0o700);
    assert.equal(statSync(`${file}-wal`).mode & 0o777, 0o600);
  } finally {
    store.close();
  }
});

test("the demo does not replace a directory that it did not make", () => {
  const mine = join(dir, "mine");
  mkdirSync(mine);
  writeFileSync(join(mine, "keep.txt"), "keep");
  assert.throws(() => buildDemo(mine), /was not made by/);
  assert.equal(statSync(join(mine, "keep.txt")).size, 4);

  // It builds into an empty directory, and may replace what it built.
  const fresh = join(dir, "fresh");
  mkdirSync(fresh);
  buildDemo(fresh);
  buildDemo(fresh);
});
