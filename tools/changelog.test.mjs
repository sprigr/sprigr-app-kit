import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const CLI = fileURLToPath(new URL("./changelog.mjs", import.meta.url));

/** A repo with one package, and a commit helper that writes its version and a file. */
function repo(t) {
  const root = mkdtempSync(join(tmpdir(), "changelog-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: root, encoding: "utf8" });
  git("init", "-q", "-b", "main");
  mkdirSync(join(root, "packages", "thing"), { recursive: true });
  let n = 0;
  const write = (version) => {
    n += 1;
    writeFileSync(join(root, "packages/thing/package.json"), JSON.stringify({ name: "@x/thing", version }));
    writeFileSync(join(root, "packages/thing/file.txt"), String(n));
    git("add", "-A");
  };
  const commit = (version, message) => {
    write(version);
    git("commit", "-q", "-m", message);
  };
  const run = (...args) => execFileSync("node", [CLI, "packages/thing", ...args], { cwd: root, encoding: "utf8", stdio: "pipe" });
  return { root, git, commit, run };
}

/** The headings and lines, without the date a commit gives its heading. */
const lines = (text) => text.split("\n").filter(Boolean).map((l) => l.replace(/ \(\d{4}-\d{2}-\d{2}\)$/, ""));

test("each version lists what was merged for it, newest first", (t) => {
  const { commit, run } = repo(t);
  commit("0.1.0", "feat(thing): first (0.1.0) (#1)");
  commit("0.1.0", "test(thing): no bump, so it ships with the next version (#2)");
  commit("0.1.1", "fix(thing): second (0.1.1) (#3)");
  assert.deepEqual(lines(run()), [
    "# @x/thing",
    "## 0.1.1",
    "- fix(thing): second ([#3](https://github.com/sprigr/sprigr-app-kit/pull/3))",
    "- test(thing): no bump, so it ships with the next version ([#2](https://github.com/sprigr/sprigr-app-kit/pull/2))",
    "## 0.1.0",
    "- feat(thing): first ([#1](https://github.com/sprigr/sprigr-app-kit/pull/1))",
  ]);
});

test("a merge commit reads as its pull request's title, and other packages are left out", (t) => {
  const { root, git, commit, run } = repo(t);
  commit("0.1.0", "feat(thing): first (#1)");
  git("switch", "-q", "-c", "side");
  commit("0.2.0", "wip");
  git("switch", "-q", "main");
  writeFileSync(join(root, "other.txt"), "x");
  git("add", "-A");
  git("commit", "-q", "-m", "docs: elsewhere (#2)");
  git("merge", "-q", "--no-ff", "side", "-m", "Merge pull request #3 from x/side", "-m", "feat(thing): from the branch (0.2.0)");
  assert.deepEqual(lines(run()).slice(1, 3), [
    "## 0.2.0",
    "- feat(thing): from the branch ([#3](https://github.com/sprigr/sprigr-app-kit/pull/3))",
  ]);
  assert.ok(!run().includes("elsewhere") && !run().includes("wip"));
});

test("--since lists only the versions after an app's pin, compared as numbers", (t) => {
  const { commit, run } = repo(t);
  commit("0.9.0", "feat(thing): nine (#1)");
  commit("0.10.0", "feat(thing): ten (#2)");
  commit("0.10.0", "fix(thing): merged but not published (#3)");
  assert.deepEqual(lines(run("--since", "0.9.0")).filter((l) => l.startsWith("## ")), ["## Not published yet", "## 0.10.0"]);
});

test("a shallow clone is refused, since its history would leave versions out", (t) => {
  const { root, git, commit } = repo(t);
  commit("0.1.0", "feat(thing): first (#1)");
  commit("0.1.1", "fix(thing): second (#2)");
  const shallow = join(root, "shallow");
  git("clone", "-q", "--depth", "1", `file://${root}`, shallow);
  assert.throws(() => execFileSync("node", [CLI, "packages/thing"], { cwd: shallow, stdio: "pipe" }), (e) => e.status === 1 && /shallow/.test(String(e.stderr)));
});

test("a package that is not there is refused", (t) => {
  const { root, commit } = repo(t);
  commit("0.1.0", "feat(thing): first (#1)");
  assert.throws(() => execFileSync("node", [CLI, "packages/nope"], { cwd: root, stdio: "pipe" }), (e) => e.status === 1 && /packages\/nope/.test(String(e.stderr)));
});
