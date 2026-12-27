import assert from "node:assert/strict";
import { homedir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { renderMapPage } from "../src/map-page.ts";
import { buildSection } from "../src/strata.ts";
import { readCommand, writtenFiles } from "../src/shell.ts";
import { mutatorKind, mutatorKinds, redirectTargets } from "../src/suspects.ts";

test("a here-document is lifted out of the line, and what follows it still belongs to the command", () => {
  const [cat, python] = readCommand(
    "cd /repo && cat > /scratch/fix.py <<'PY'\nopen('a.ts', 'w').write('x > y')\nPY\npython3 /scratch/fix.py",
    "/home",
  );
  // `cd` is a command of its own; the two after it run where it went.
  assert.equal(readCommand("cd /repo && ls", "/home")[1]!.dir, "/repo");
  const all = readCommand(
    "cd /repo && cat > /scratch/fix.py <<'PY'\nopen('a.ts', 'w').write('x > y')\nPY\npython3 /scratch/fix.py",
    "/home",
  );
  assert.deepEqual(
    all.map((s) => [s.argv.join(" "), s.redirects, s.bodies.length, s.dir]),
    [
      ["cd /repo", [], 0, "/home"],
      ["cat", ["/scratch/fix.py"], 1, "/repo"],
      ["python3 /scratch/fix.py", [], 0, "/repo"],
    ],
  );
  assert.equal(all[1]!.bodies[0], "open('a.ts', 'w').write('x > y')\n");
  assert.ok(cat && python);

  // The redirect may come after the here-document word.
  assert.deepEqual(redirectTargets("cat <<'EOF' >> src/timer.ts\nconst a = 1;\nEOF"), ["src/timer.ts"]);
  assert.deepEqual(redirectTargets("cat <<EOF > src/timer.ts\nx\nEOF\necho done"), ["src/timer.ts"]);
  // A here-string is not a here-document.
  assert.deepEqual(redirectTargets('grep foo <<< "$x" > out.txt'), ["out.txt"]);

  // Tabs before the end word end the body only after `<<-`. After `<<`, that line is part of the body.
  const plain = readCommand("cat > a.txt <<EOF\none\n\tEOF\ntwo\nEOF\necho done", "/repo");
  assert.equal(plain[0]!.bodies[0], "one\n\tEOF\ntwo\n");
  assert.deepEqual(
    plain.map((s) => s.argv.join(" ")),
    ["cat", "echo done"],
  );
  const dashed = readCommand("cat > a.txt <<-EOF\n\tone\n\tEOF\necho done", "/repo");
  assert.equal(dashed[0]!.bodies[0], "\tone\n");
  assert.deepEqual(
    dashed.map((s) => s.argv.join(" ")),
    ["cat", "echo done"],
  );
});

test("redirects are told from the other uses of `>`", () => {
  const none = [
    'rg -n "items.filter((x) => x.done)" src/list.ts',
    "rg 'a -> b' src/",
    "node -e x=>y",
    "[[ $a > $b ]] && echo more",
    "if (( a > b )); then echo more; fi",
    "echo a # > commented.txt",
    "make > /dev/stderr",
    "npm test > /dev/null 2>&1",
    "npm test 2>&1 >&2",
    "diff <(sort a) <(sort b)",
    'test "$n" >= 3',
  ];
  for (const command of none) assert.deepEqual(redirectTargets(command), [], command);

  const some: Array<[string, string[]]> = [
    ["echo x > out.txt", ["out.txt"]],
    ["echo x >> out.txt", ["out.txt"]],
    ["echo x >| out.txt", ["out.txt"]],
    ["echo x >\tout.txt", ["out.txt"]],
    ["make &> all.log", ["all.log"]],
    ["make >& all.log", ["all.log"]],
    ["echo x > my\\ file.txt", ["my file.txt"]],
    ['echo x > "$DIR/notes.md"', ["$DIR/notes.md"]],
    ["D=/tmp/out; echo x > $D/notes.md", ["/tmp/out/notes.md"]],
    ["x=`grep a b > inner.txt`", ["inner.txt"]],
    ["echo line | tee -a src/timer.ts", ["src/timer.ts"]],
    ["grep -n a b > /tmp/one.txt; grep -n c d 2> two.txt", ["/tmp/one.txt", "two.txt"]],
  ];
  for (const [command, targets] of some) assert.deepEqual(redirectTargets(command), targets, command);
});

test("a path is resolved against the directory that the command ran in", () => {
  assert.deepEqual(writtenFiles("cd pkg && echo x > src/a.ts", "/repo"), [
    { word: "src/a.ts", path: "/repo/pkg/src/a.ts" },
  ]);
  assert.deepEqual(writtenFiles("echo x > /abs/a.ts", "/repo"), [{ word: "/abs/a.ts", path: "/abs/a.ts" }]);
  // A directory that cannot be followed makes the path unknown, not wrong.
  assert.deepEqual(writtenFiles('cd "$SOMEWHERE" && echo x > a.ts', "/repo"), [{ word: "a.ts", path: null }]);
  // The home directory is the one place that is known without running anything.
  assert.deepEqual(writtenFiles("echo x > ~/a.ts", "/repo"), [{ word: "~/a.ts", path: join(homedir(), "a.ts") }]);
  assert.deepEqual(writtenFiles('echo x > "$HOME/a.ts"', "/repo"), [
    { word: "$HOME/a.ts", path: join(homedir(), "a.ts") },
  ]);
  // A directory stack is not followed, and a `cd` inside a subshell or a substitution ends with it.
  assert.deepEqual(writtenFiles("pushd /tmp/x && echo x > a.ts", "/repo"), [{ word: "a.ts", path: null }]);
  assert.deepEqual(writtenFiles("(cd pkg && npm test); echo x > a.ts", "/repo"), [
    { word: "a.ts", path: "/repo/a.ts" },
  ]);
  assert.deepEqual(writtenFiles("HERE=$(cd pkg && pwd); echo x > a.ts", "/repo"), [
    { word: "a.ts", path: "/repo/a.ts" },
  ]);
  // Two here-documents on one line, and an end word that is indented inside a body.
  const two =
    "cat > /tmp/a.txt <<A; cat > /tmp/b.md <<B\nfirst\nA\nUse `x > timer.ts` or cd /etc\nB\necho x > last.txt";
  assert.deepEqual(
    writtenFiles(two, "/w").map((f) => f.path),
    ["/tmp/a.txt", "/tmp/b.md", "/w/last.txt"],
  );
  const indented = "cat > /tmp/doc.md <<'EOF'\n    EOF\ncat secrets > timer.ts\nEOF";
  assert.deepEqual(
    writtenFiles(indented, "/w").map((f) => f.path),
    ["/tmp/doc.md"],
  );
});

test("a program is known by its place in the command, not by its name in a quoted string", () => {
  assert.equal(mutatorKind('rg "prettier --write" docs/'), null);
  assert.equal(mutatorKind("sqlite3 db \"SELECT * FROM cmd WHERE command LIKE '%sed -i%'\""), null);
  assert.equal(mutatorKind("cat notes.md"), null);
  assert.equal(mutatorKind("node_modules/.bin/prettier --write src/"), "formatter");
  assert.equal(mutatorKind("fvm dart format lib/"), "formatter");
  assert.equal(mutatorKind("git -C /repo status --short"), null);
  assert.equal(mutatorKind("git -C /repo stash"), "git");
  // A pattern that reads on past the program's name must not read a quoted word either.
  assert.equal(mutatorKind('git -C /repo log --grep "fix the checkout flow"'), null);
  assert.equal(mutatorKind('eslint src/ --rule "no-console: [error, { note: use --fix later }]"'), null);
  assert.equal(mutatorKind("eslint src/ --fix"), "formatter");
  assert.equal(mutatorKind("bun install"), "generator");
  assert.equal(mutatorKind('bash "$S/gen.sh"'), "script");
  assert.equal(mutatorKind("python3 - <<'EOF'\nprint('git reset --hard')\nEOF"), "script");
  assert.deepEqual(mutatorKinds("cat > x.py <<'PY'\nprint(1)\nPY\npython3 x.py && git -C . checkout -- a"), [
    "git",
    "script",
    "redirect",
  ]);
});

test("the page keeps text from a prompt or a path out of its markup", () => {
  const html = renderMapPage({
    repository: 'r"><img src=x onerror=alert(1)>',
    branch: "</script><script>alert(2)</script>",
    generated: 0,
    epoch: 0,
    skipped: 0,
    sessions: [
      {
        id: "<img>",
        label: "A",
        colour: "hsl(1 70% 60%)",
        agent: "claude",
        model: "<b>",
        first: 0,
        last: 1,
        lines: 1,
        live: false,
        prompts: [0],
      },
    ],
    prompts: ["</script><script>alert(3)</script><!-- & \u2028"],
    answers: ["</script><script>alert(5)</script>"],
    files: [{ path: "src/<img src=x onerror=alert(4)>.ts", lines: 1, dirty: false, runs: [[1, 0, 0, 0, 0]] }],
    section: buildSection([{ path: "src/<img src=x onerror=alert(4)>.ts", runs: [[1, 0, 0, 0, 0]] }], [{ first: 0 }]),
  });
  const data = /<script type="application\/json" id="data">(.*?)<\/script>/s.exec(html)![1]!;
  assert.doesNotMatch(data, /[<>&\u2028\u2029]/);
  assert.equal(JSON.parse(data).prompts[0], "</script><script>alert(3)</script><!-- & \u2028");
  // Two script elements: the data, which is not run, and the one script whose hash the policy names.
  assert.equal(html.match(/<script/g)!.length, 2);
  assert.match(html, /script-src 'sha256-[A-Za-z0-9+/=]+'/);
  assert.doesNotMatch(html, /innerHTML|cssText|\.setAttribute\("style"/);
});

test("a hostile command line is read in bounded time and space", () => {
  // Each assignment doubles the value. Thirty of them would make a gigabyte.
  const doubling = `A=aaaaaaaa; ${Array.from({ length: 40 }, () => "A=$A$A").join("; ")}; echo x > $A/out.txt`;
  const started = performance.now();
  const segments = readCommand(doubling, "/repo");
  assert.ok(
    segments.every((s) => s.argv.every((w) => w.length < 10_000) && s.redirects.every((w) => w.length < 10_000)),
  );
  // Words that could each start a program's name, many times over.
  assert.equal(mutatorKind(`${"exec ".repeat(40)}-x ${"exec -y ".repeat(40)}cat notes.md`), null);
  assert.equal(mutatorKind(`${"env -i ".repeat(60)}prettier --write src/`), "formatter");
  assert.ok(performance.now() - started < 2000);
});

test("many words of the allowed size do not add up past the budget of one line", () => {
  // One value of four thousand characters, used a thousand times.
  const line = `A=${"a".repeat(4000)}; echo ${Array.from({ length: 1000 }, () => "$A").join(" ")} > out.txt`;
  const total = readCommand(line, "/repo").reduce((n, s) => n + s.argv.join("").length, 0);
  assert.ok(total < 600_000, String(total));
  assert.deepEqual(redirectTargets(line), ["out.txt"]);
});

test("a cd behind a word of the shell's grammar is followed, and one that cannot be read makes the place unknown", () => {
  const where = (command: string): Array<string | null> => writtenFiles(command, "/repo").map((f) => f.path);
  assert.deepEqual(where("if cd /tmp/x; then cat > a.txt; fi"), ["/tmp/x/a.txt"]);
  assert.deepEqual(where("{ cd /tmp/x; cat > a.txt; }"), ["/tmp/x/a.txt"]);
  assert.deepEqual(where("cd -- /tmp/x && cat > a.txt"), ["/tmp/x/a.txt"]);
  assert.deepEqual(where("cd -P /tmp/x && cat > a.txt"), ["/tmp/x/a.txt"]);
  assert.deepEqual(where("builtin cd /tmp/x && cat > a.txt"), ["/tmp/x/a.txt"]);
  assert.deepEqual(where("! cd /tmp/x || cat > a.txt"), ["/tmp/x/a.txt"]);
  assert.deepEqual(where("for d in /tmp/x /tmp/y; do cd $d; cat > a.txt; done"), [null]);
  assert.deepEqual(where("D=`mktemp -d`; cd $D; cat > a.txt"), [null]);
  assert.deepEqual(where("cd /tmp/x /tmp/y; cat > a.txt"), [null]);
  assert.deepEqual(where("ls | xargs cd; cat > a.txt"), [null]);
  // A `cd` in a search string is text.
  assert.deepEqual(where('rg "cd" notes.md; cat > a.txt'), ["/repo/a.txt"]);
  // A word of the grammar does not hide the program after it.
  assert.equal(mutatorKind("if true; then sed -i '' s/a/b/ src/a.ts; fi"), "in-place edit");
  assert.equal(mutatorKind("for f in src/*.ts; do prettier --write $f; done"), "formatter");
});

test("the end word of a here-document may be quoted, escaped, or more than letters", () => {
  const inner = "cat > tsconfig.json <<'EOF'\n{}\nEOF";
  for (const [open, shut] of [
    ["<<'END-NOTE'", "END-NOTE"],
    ['<<"END NOTE"', "END NOTE"],
    ["<<\\END", "END"],
    ["<<-END.1", "\tEND.1"],
  ]) {
    const read = readCommand(`cat > /tmp/notes.md ${open}\nRestore with:\n${inner}\n${shut}\necho done`, "/repo");
    assert.deepEqual(
      read.map((s) => [s.argv.join(" "), s.redirects]),
      [
        ["cat", ["/tmp/notes.md"]],
        ["echo done", []],
      ],
      open,
    );
    assert.equal(read[0]!.bodies[0], `Restore with:\n${inner}\n`, open);
  }
  // A here-document that cannot be read leaves its body in the line. Nothing is taken from such a line.
  assert.deepEqual(readCommand(`cat > /tmp/notes.md <<9\n${inner}\n9`, "/repo"), []);
  assert.deepEqual(readCommand("cat > /tmp/notes.md << $(word)\nx > y.txt\nEOF", "/repo"), []);
  // Shifting bits, and text in quotes, is not a here-document.
  assert.deepEqual(redirectTargets('echo $((1 << 4)) > out.txt; echo "a << b" > b.txt'), ["out.txt", "b.txt"]);
});

test("a command after a pipe is told from a command after `||`", () => {
  const piped = (command: string): boolean[] => readCommand(command, "/repo").map((s) => s.piped);
  assert.deepEqual(piped("echo a | tee b.txt"), [false, true]);
  assert.deepEqual(piped("echo a || tee b.txt"), [false, false]);
  assert.deepEqual(piped("echo a && cat x | sort | tee b.txt; ls"), [false, false, true, true, false]);
});
