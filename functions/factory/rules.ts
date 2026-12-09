// Rule checks on what the Mac mini hands back. Plain code, no AI.
// The Mac mini is untrusted, so its result is treated as untrusted input.

import { z } from "zod";

export const MAX_CHANGED_FILES = 300;

const ChangedFileSchema = z.object({
  path: z.string().min(1).max(500),
  // A added, M modified, D deleted. Renames arrive as a D and an A.
  status: z.enum(["A", "M", "D"]),
  // Regular files only: no symlinks (120000) or submodules (160000).
  mode: z.enum(["100644", "100755"]),
  content_base64: z.string().optional(),
});

export type ChangedFile = z.infer<typeof ChangedFileSchema>;

const ChangeResultSchema = z.object({
  // The pull request: title on the first line, a blank line, then the description.
  summary: z.string().trim().min(1).max(20_000),
  // The commit the agent started from. Must be the job's ref.
  base: z.string().regex(/^[0-9a-f]{40}$/),
  files: z.array(ChangedFileSchema),
});

export type ChangeResult = z.infer<typeof ChangeResultSchema>;

const ReviewResultSchema = z.object({
  reviews: z.record(z.string(), z.string().trim().min(1).max(60_000)),
});

export type ReviewResult = z.infer<typeof ReviewResultSchema>;

export type Checked<T> = { ok: true; value: T } | { ok: false; reason: string };

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

/** Why a path may not be changed, or undefined when it may. */
export function pathProblem(path: string): string | undefined {
  if (/[\u0000-\u001f\u007f\\]/.test(path))
    return "has a control character or backslash";
  if (path.startsWith("/")) return "is absolute";
  const parts = path.split("/");
  if (parts.some((part) => part === "" || part === "." || part === ".."))
    return "has an empty, . or .. segment";
  if (parts.some((part) => part.toLowerCase() === ".git"))
    return "is inside .git";
  // Workflows run with the repository's permissions, so agents can't touch anything under .github.
  if (parts[0].toLowerCase() === ".github") return "is under .github/";
  // The review rules live there, so agents can't rewrite the rules they're judged by.
  if (parts[0].toLowerCase() === ".factory") return "is under .factory/";
  return undefined;
}

export type Verdict = "blocking" | "minor" | "clean" | "unknown";

/**
 * A review's verdict, from its last line: "Verdict: blocking", "minor", or "clean".
 * A missing or unclear verdict is "unknown", which never starts a fix.
 */
export function reviewVerdict(review: string): Verdict {
  const last = review.trimEnd().split("\n").at(-1) ?? "";
  const match =
    /^[\s*_>`#-]*verdict[\s*_`]*:[\s*_`]*(blocking|minor|clean)[\s*_`.]*$/i.exec(
      last,
    );
  return match ? (match[1].toLowerCase() as Verdict) : "unknown";
}

export function checkChange(
  result: unknown,
  expectedBase: string,
): Checked<ChangeResult> {
  const parsed = ChangeResultSchema.safeParse(result);
  if (!parsed.success)
    return {
      ok: false,
      reason: `result is not a valid change: ${z.prettifyError(parsed.error)}`,
    };
  const change = parsed.data;
  if (change.base !== expectedBase) {
    return {
      ok: false,
      reason: `result starts from ${change.base}, but the job was for ${expectedBase}`,
    };
  }
  if (change.files.length > MAX_CHANGED_FILES) {
    return {
      ok: false,
      reason: `result changes ${change.files.length} files; the limit is ${MAX_CHANGED_FILES}`,
    };
  }
  const seen = new Set<string>();
  for (const file of change.files) {
    const problem = pathProblem(file.path);
    if (problem)
      return { ok: false, reason: `${JSON.stringify(file.path)} ${problem}` };
    if (seen.has(file.path))
      return { ok: false, reason: `${file.path} is listed twice` };
    seen.add(file.path);
    if (file.status === "D") {
      if (file.content_base64 !== undefined)
        return { ok: false, reason: `${file.path} is deleted but has content` };
    } else if (
      file.content_base64 === undefined ||
      !BASE64.test(file.content_base64)
    ) {
      return { ok: false, reason: `${file.path} has no valid base64 content` };
    }
  }
  return { ok: true, value: change };
}

export function checkReview(
  result: unknown,
  reviewers: string[],
): Checked<ReviewResult> {
  const parsed = ReviewResultSchema.safeParse(result);
  if (!parsed.success)
    return {
      ok: false,
      reason: `result is not a valid review: ${z.prettifyError(parsed.error)}`,
    };
  const names = Object.keys(parsed.data.reviews).sort();
  const expected = [...reviewers].sort();
  if (names.join(",") !== expected.join(",")) {
    return {
      ok: false,
      reason: `result has reviews from [${names}], expected [${expected}]`,
    };
  }
  return { ok: true, value: parsed.data };
}
