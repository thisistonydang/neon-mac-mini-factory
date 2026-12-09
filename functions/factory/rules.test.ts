import assert from "node:assert/strict";
import { test } from "node:test";

import {
  checkChange,
  checkReview,
  pathProblem,
  reviewVerdict,
} from "./rules.ts";

const base = "a".repeat(40);
const file = (path: string, extra: object = {}) => ({
  path,
  status: "M",
  mode: "100644",
  content_base64: "aGk=",
  ...extra,
});
const change = (files: object[], extra: object = {}) => ({
  summary: "Title\n\nBody",
  base,
  files,
  ...extra,
});

test("allows ordinary paths", () => {
  for (const path of [
    "src/app.tsx",
    "README.md",
    "a/b/c.ts",
    ".prettierrc",
    "docs/.github-notes.md",
  ]) {
    assert.equal(pathProblem(path), undefined, path);
  }
});

test("blocks dangerous paths", () => {
  for (const path of [
    ".github/workflows/ci.yml",
    ".GitHub/workflows/ci.yml",
    ".github/CODEOWNERS",
    ".git/config",
    ".factory/review-rules.md",
    ".Factory/x",
    "src/.git/hooks/pre-commit",
    "/etc/passwd",
    "../outside",
    "src/../../x",
    "src//x",
    "./x",
    "a\\b",
    "a\nb",
  ]) {
    assert.notEqual(pathProblem(path), undefined, path);
  }
});

test("accepts a valid change", () => {
  const checked = checkChange(
    change([file("src/a.ts"), { path: "old.ts", status: "D", mode: "100644" }]),
    base,
  );
  assert.equal(checked.ok, true);
});

test("accepts no changes", () => {
  assert.equal(checkChange(change([]), base).ok, true);
});

test("rejects a change from the wrong commit", () => {
  assert.equal(
    checkChange(change([], { base: "b".repeat(40) }), base).ok,
    false,
  );
});

test("rejects symlinks and submodules", () => {
  assert.equal(
    checkChange(change([file("x", { mode: "120000" })]), base).ok,
    false,
  );
  assert.equal(
    checkChange(change([file("x", { mode: "160000" })]), base).ok,
    false,
  );
});

test("rejects workflow changes", () => {
  assert.equal(
    checkChange(change([file(".github/workflows/ci.yml")]), base).ok,
    false,
  );
});

test("rejects too many files", () => {
  const files = Array.from({ length: 301 }, (_, i) => file(`f${i}.ts`));
  assert.equal(checkChange(change(files), base).ok, false);
});

test("rejects duplicates, missing content, and content on a delete", () => {
  assert.equal(checkChange(change([file("a"), file("a")]), base).ok, false);
  assert.equal(
    checkChange(change([file("a", { content_base64: undefined })]), base).ok,
    false,
  );
  assert.equal(
    checkChange(change([file("a", { content_base64: "not base64!" })]), base)
      .ok,
    false,
  );
  assert.equal(
    checkChange(change([file("a", { status: "D" })]), base).ok,
    false,
  );
});

test("rejects an empty summary or a non-object", () => {
  assert.equal(checkChange(change([], { summary: "  " }), base).ok, false);
  assert.equal(checkChange("nope", base).ok, false);
});

test("checks review names", () => {
  const reviewers = ["security", "ux", "engineering"];
  const reviews = {
    security: "No findings.",
    ux: "No findings.",
    engineering: "No findings.",
  };
  assert.equal(checkReview({ reviews }, reviewers).ok, true);
  assert.equal(
    checkReview({ reviews: { security: "x" } }, reviewers).ok,
    false,
  );
  assert.equal(
    checkReview({ reviews: { ...reviews, extra: "x" } }, reviewers).ok,
    false,
  );
  assert.equal(
    checkReview({ reviews: { ...reviews, ux: "" } }, reviewers).ok,
    false,
  );
});

test("reads review verdicts from the last line", () => {
  const cases: [string, string][] = [
    ["## Findings\n\n1. [blocking] x\n\nVerdict: blocking", "blocking"],
    ["No findings.\n\nVerdict: clean", "clean"],
    ["1. [minor] wording\n\nverdict: Minor.", "minor"],
    ["x\n\n**Verdict: blocking**", "blocking"],
    ["x\n\n**Verdict:** blocking", "blocking"],
    ["x\n\n`Verdict: clean`\n\n", "clean"],
  ];
  for (const [review, verdict] of cases)
    assert.equal(reviewVerdict(review), verdict, review);
});

test("an unclear verdict is unknown, so it never starts a fix", () => {
  for (const review of [
    "No findings.",
    "Verdict: blocking\n\nActually it is fine.",
    "x\n\nVerdict: blocking or minor",
    "x\n\nThe verdict: blocking issues are not present",
    "x\n\nVerdict: very blocking",
    "",
  ]) {
    assert.equal(reviewVerdict(review), "unknown", review);
  }
});
