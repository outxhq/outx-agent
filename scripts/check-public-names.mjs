#!/usr/bin/env node
// Name guard for public files.
//
// Only OutX and Ellena may be named in anything public. This script fails when
// a founder name or the name of another of the founder's companies is in a file
// a visitor, a search engine, an AI agent, or a GitHub or npm reader can read.
// The names are stored base64-encoded so this file never shows them as text.
//
// Run from anywhere:  node scripts/check-public-names.mjs
// Exit 0 = clean. Exit 1 = a name is in a public file, listed as path:line.
//
// It scans git-tracked files under PUBLIC, or every file when there is no .git
// (the exported public tree). A justified exception goes in
// scripts/public-names-allowlist.txt.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

// npm ships dist/, README.md and LICENSE, and the whole repo is public once its
// code page moves to the public account, tests included. Only the lockfile
// (third party data) stays out.
const PUBLIC = [".", ":!package-lock.json"];

const SELF = "scripts/check-public-names.mjs";
const ALLOWLIST = "scripts/public-names-allowlist.txt";

const decode = (s) => Buffer.from(s, "base64").toString("utf8");
// Long names match inside a word too (an "...ai" variant, an email domain).
const LONG = ["c2lkZGhhbnQ=", "cW9kZXg=", "cW9kZWNsYXc=", "ZmxpbmtldA==", "YXBpbWVzaA=="].map(decode);
// The short name matches only as a whole word.
const SHORT = decode("c2lk");
const TEXT = new RegExp(`${LONG.join("|")}|\\b${SHORT}\\b`, "i");
// Binary files (images, fonts) are checked for the long names only, since a
// three-letter word turns up by chance in compressed bytes.
const BINARY = new RegExp(LONG.join("|"), "i");

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

// Allowlist: one entry per line, "path" or "path :: text on the line".
// A binary file needs the path-only form.
// Lines starting with # are comments.
const allow = existsSync(join(root, ALLOWLIST))
  ? readFileSync(join(root, ALLOWLIST), "utf8")
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith("#"))
      .map((l) => {
        const at = l.indexOf(" :: ");
        const path = at < 0 ? l : l.slice(0, at).trim();
        const text = at < 0 ? undefined : l.slice(at + 4).trim();
        return { path, text, used: false };
      })
  : [];

const allowed = (path, line) => {
  const entry = allow.find((e) => e.path === path && (!e.text || line.includes(e.text)));
  if (entry) entry.used = true;
  return Boolean(entry);
};

// A checkout lists its tracked files with git. The exported public tree
// (scripts/export-public-tree.sh) has no .git, so there every file is read,
// except installed and built output and the lockfile.
const SKIP = new Set(["node_modules", "dist", "package-lock.json"]);
const walk = (dir) =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    SKIP.has(e.name) ? [] : e.isDirectory() ? walk(join(dir, e.name)) : [relative(root, join(dir, e.name))]
  );

const files = (
  existsSync(join(root, ".git"))
    ? execFileSync("git", ["ls-files", "-z", "--", ...PUBLIC], { cwd: root, encoding: "utf8" }).split("\0")
    : walk(root)
).filter((f) => f && f !== SELF);

const hits = [];
for (const path of files) {
  if (TEXT.test(path) && !allowed(path, path)) hits.push(`${path}: file name`);
  const full = join(root, path);
  if (!existsSync(full)) continue;
  const buf = readFileSync(full);
  if (buf.subarray(0, 8000).includes(0)) {
    if (BINARY.test(buf.toString("latin1")) && !allowed(path, "")) hits.push(`${path}: inside the binary file`);
    continue;
  }
  buf
    .toString("utf8")
    .split("\n")
    .forEach((line, i) => {
      if (TEXT.test(line) && !allowed(path, line)) hits.push(`${path}:${i + 1}: ${line.trim().slice(0, 160)}`);
    });
}

for (const e of allow.filter((e) => !e.used)) {
  console.error(`note: allowlist entry no longer matches anything, remove it: ${e.path}${e.text ? ` :: ${e.text}` : ""}`);
}

if (hits.length) {
  console.log(`FAIL: ${hits.length} public name hit(s). Only OutX and Ellena may be named in public.`);
  for (const h of hits) console.log(`  ${h}`);
  console.log(`Fix the text, or add a justified exception to ${ALLOWLIST}.`);
  process.exit(1);
}
console.log(`check-public-names: clean (${files.length} files)`);
