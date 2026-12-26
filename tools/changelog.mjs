#!/usr/bin/env node
/**
 * changelog - what each version of a package changed, read from git history.
 *
 * Nobody writes a changelog file: every merge to main that touched the package
 * is listed under the version it shipped in. A merge that did not bump the
 * version ships with the next one that does. release.yml puts the output in
 * each tarball as dist/CHANGELOG.md.
 *
 * Usage: node tools/changelog.mjs packages/<name> [--since <version>]
 *   --since 0.56.0   only what came after 0.56.0, to judge moving a pin
 * Dependency-free, like the other tools/ scripts.
 */
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { compareSemver } from "./check-version-order.mjs";

const PULLS = "https://github.com/sprigr/sprigr-app-kit/pull";

const git = (...args) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });

/** One merge as a line: its title without the version it repeats, and a link to its pull request. */
export function entryOf(subject, body, version) {
  const merge = /^Merge pull request #(\d+) /.exec(subject);
  const squash = / \(#(\d+)\)$/.exec(subject);
  const number = merge?.[1] ?? squash?.[1];
  const title = (merge ? body.split("\n").find((l) => l.trim() !== "") ?? subject : subject).replace(/ \(#\d+\)$/, "").replace(` (${version})`, "").trim();
  return `- ${title}${number ? ` ([#${number}](${PULLS}/${number}))` : ""}`;
}

/** The package's merges by version, newest first. `version` is null for merges no version has shipped yet. */
function historyOf(dir) {
  // Oldest first, so a merge without a bump waits for the version that ships it.
  const log = git("log", "--first-parent", "--reverse", "--format=%H%x1f%cs%x1f%s%x1f%b%x1e", "--", dir);
  const sections = [];
  let waiting = [];
  let last = null;
  for (const record of log.split("\x1e")) {
    if (record.trim() === "") continue;
    const [sha, date, subject, body] = record.trim().split("\x1f");
    let version;
    try {
      version = JSON.parse(git("show", `${sha}:${dir}/package.json`)).version;
    } catch {
      continue; // the package was not there yet, or was removed
    }
    waiting.unshift(entryOf(subject, body ?? "", version));
    if (version === last) continue;
    sections.unshift({ version, date, entries: waiting });
    waiting = [];
    last = version;
  }
  if (waiting.length > 0) sections.unshift({ version: null, date: null, entries: waiting });
  return sections;
}

function main(argv) {
  const dir = (argv[0] ?? "").replace(/\/+$/, "");
  const at = argv.indexOf("--since");
  const since = at >= 0 ? argv[at + 1] : undefined;
  if (dir === "" || dir.startsWith("--") || (at >= 0 && since === undefined)) throw new Error("usage: node tools/changelog.mjs packages/<name> [--since <version>]");
  if (git("rev-parse", "--is-shallow-repository").trim() === "true") throw new Error("this clone is shallow, so its history would leave versions out; fetch it whole");
  let name;
  try {
    name = JSON.parse(git("show", `HEAD:${dir}/package.json`)).name;
  } catch {
    throw new Error(`no package at ${dir}`);
  }
  const shown = historyOf(dir).filter((s) => since === undefined || s.version === null || compareSemver(s.version, since) > 0);
  return [`# ${name}`, ...shown.map((s) => [s.version === null ? "## Not published yet" : `## ${s.version} (${s.date})`, "", ...s.entries].join("\n"))].join("\n\n");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    console.log(main(process.argv.slice(2)));
  } catch (err) {
    console.error(`[changelog] ERROR: ${err instanceof Error ? err.message : err}`);
    process.exit(1);
  }
}
