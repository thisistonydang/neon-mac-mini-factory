// The factory's two jobs: turn signals into queued jobs, and turn finished jobs into
// pull requests, review comments, and fixes.

import { randomUUID } from "node:crypto";

import type { FunctionEnv } from "../../env.ts";
import { BranchMovedError, type Github, type GithubPull } from "./github.ts";
import type { Job, JobData, Jobs, NewJob } from "./jobs.ts";
import {
  BUILDER,
  builderPrompt,
  type Finding,
  fixPrompt,
  REVIEWER_NAMES,
  REVIEWERS,
  reviewPrompt,
  type Reviewer,
} from "./prompts.ts";
import {
  checkChange,
  checkReview,
  type ChangeResult,
  reviewVerdict,
} from "./rules.ts";

const MAX_PUBLISH_PER_CALL = 10;
// Each tick reads comments from this far back. Job keys stop a comment from starting two fixes.
const COMMENT_LOOKBACK_MS = 30 * 60 * 1000;
const FIX_COMMAND = /^\s*\/factory\s+fix\b/i;
const RULES_FILE = ".factory/review-rules.md";
const MAX_RULES_CHARS = 20_000;
// Three reviews in one comment must fit GitHub's 65,536-character limit.
const MAX_REVIEW_CHARS = 20_000;

export const branchOf = (key: string) =>
  `factory/${key.replace(/[^\w.-]+/g, "-")}`;

const firstLine = (text: string) =>
  (text.split("\n")[0] ?? "").trim().slice(0, 200);

const reviewerTitle = (name: string) =>
  REVIEWERS[name as Reviewer]?.title ?? name;

export function createFactory(env: FunctionEnv, github: Github, jobs: Jobs) {
  const signature = (key: string) =>
    `---\nneon-mac-mini-factory job \`${key}\``;

  /** Only pull requests the factory opened get fixes: a factory/ branch in this repository. */
  const isFactoryPull = (pull: GithubPull) =>
    pull.head.ref.startsWith("factory/") &&
    pull.head.repo?.full_name.toLowerCase() === env.GITHUB_REPO.toLowerCase();

  function changeJob(
    key: string,
    source: NewJob["source"],
    request: string,
    ref: string,
    extra: Partial<JobData>,
  ): NewJob {
    return {
      key,
      kind: "change",
      source,
      title: firstLine(request) || key,
      prompt: request,
      ref,
      data: {
        agents: [
          { name: BUILDER, prompt: builderPrompt(env.GITHUB_REPO, request) },
        ],
        ...extra,
      },
      harness: env.BUILDER_HARNESS,
      model: env.BUILDER_MODEL ?? null,
    };
  }

  function reviewJob(key: string, pull: GithubPull, rules: string): NewJob {
    return {
      key,
      kind: "review",
      source: "pull",
      title: pull.title.slice(0, 200),
      prompt: `Review pull request #${pull.number} at ${pull.head.sha}`,
      ref: pull.head.sha,
      data: {
        agents: REVIEWER_NAMES.map((name) => ({
          name,
          prompt: reviewPrompt(
            env.GITHUB_REPO,
            name,
            pull.number,
            pull.title,
            pull.base.ref,
            rules,
          ),
        })),
        pull: pull.number,
        base_branch: pull.base.ref,
      },
      harness: env.REVIEWER_HARNESS,
      model: env.REVIEWER_MODEL ?? null,
    };
  }

  function fixJob(
    pull: GithubPull,
    findings: Finding[],
    notes: string,
    fix: NonNullable<JobData["fix"]>,
  ): NewJob {
    const key =
      fix.trigger === "auto"
        ? `fix:${pull.number}@${pull.head.sha.slice(0, 7)}`
        : `fix:${pull.number}@c${fix.comment}`;
    return {
      key,
      kind: "change",
      source: "pull",
      title: `Fix #${pull.number}: ${pull.title}`.slice(0, 200),
      prompt: notes || `Fix the blocking review findings on #${pull.number}`,
      ref: pull.head.sha,
      data: {
        agents: [
          {
            name: BUILDER,
            prompt: fixPrompt(
              env.GITHUB_REPO,
              pull.number,
              pull.title,
              pull.base.ref,
              findings,
              notes,
            ),
          },
        ],
        pull: pull.number,
        branch: pull.head.ref,
        base_branch: pull.base.ref,
        fix,
      },
      harness: env.BUILDER_HARNESS,
      model: env.BUILDER_MODEL ?? null,
    };
  }

  /** Queues a change from an MCP prompt. */
  async function startTask(request: string) {
    const base = await github.defaultBranch();
    const key = `task:${randomUUID().slice(0, 8)}`;
    const outcome = await jobs.enqueue(
      changeJob(key, "mcp", request, await github.headOf(base), {
        base_branch: base,
      }),
    );
    return { key, outcome };
  }

  /** Looks for new issues, pull request commits, and /factory fix comments, and queues a job for each. */
  async function findWork() {
    const pushers = new Map<string, boolean>();
    const base = await github.defaultBranch();
    const [issues, pulls] = await Promise.all([
      github.openIssues(pushers),
      github.openPulls(pushers),
    ]);
    const comments = await github.commentsSince(
      new Date(Date.now() - COMMENT_LOOKBACK_MS),
      pushers,
    );
    const queued: string[] = [];
    let full = false;
    let head: string | undefined;
    let rules: string | undefined;

    for (const issue of issues) {
      head ??= await github.headOf(base);
      const request = `${issue.title}\n\n${issue.body ?? ""}`.trim();
      const outcome = await jobs.enqueue(
        changeJob(`issue:${issue.number}`, "issue", request, head, {
          issue: issue.number,
          base_branch: base,
        }),
      );
      if (outcome === "created") queued.push(`issue:${issue.number}`);
      if (outcome === "full") full = true;
    }

    for (const pull of pulls) {
      // A new commit is a new key, so it gets a fresh review.
      const key = `review:${pull.number}@${pull.head.sha.slice(0, 7)}`;
      if (await jobs.exists(key)) continue;
      // Read from the default branch, so a pull request can't change its own rules.
      rules ??= (await github.fileText(RULES_FILE, base)).slice(
        0,
        MAX_RULES_CHARS,
      );
      const outcome = await jobs.enqueue(reviewJob(key, pull, rules));
      if (outcome === "created") {
        queued.push(key);
        await jobs.cancelStaleReviews(pull.number, key);
        await jobs.cancelStaleFixes(pull.number, pull.head.sha);
      }
      if (outcome === "full") full = true;
    }

    for (const comment of comments) {
      if (!FIX_COMMAND.test(comment.body ?? "")) continue;
      const pull = pulls.find((p) => p.number === comment.issue);
      if (!pull || !isFactoryPull(pull)) continue;
      const outcome = await requestFix(
        pull,
        comment.id,
        comment.user.login,
        comment.body ?? "",
      );
      if (outcome === "created")
        queued.push(`fix:${pull.number}@c${comment.id}`);
      if (outcome === "full") full = true;
    }

    return { queued, queue_full: full };
  }

  /** A /factory fix comment: one fix with the latest reviews and the comment's notes. No round limit. */
  async function requestFix(
    pull: GithubPull,
    commentId: number,
    login: string,
    body: string,
  ) {
    if (await jobs.exists(`fix:${pull.number}@c${commentId}`)) return "exists";
    // One fix at a time. The comment is read again on later ticks, for 30 minutes.
    if ((await jobs.fixCounts(pull.number)).active) return "busy";
    const review = await jobs.latestReview(pull.number);
    const reviews =
      (review?.result as { reviews?: Record<string, string> } | null)
        ?.reviews ?? {};
    const findings = Object.entries(reviews).map(([name, text]) => ({
      title: reviewerTitle(name),
      review: text,
    }));
    const notes = body.replace(FIX_COMMAND, "").trim().slice(0, 10_000);
    const outcome = await jobs.enqueue(
      fixJob(pull, findings, notes, { trigger: "comment", comment: commentId }),
    );
    if (outcome === "created") {
      await github.comment(
        pull.number,
        `Starting a fix requested by @${login}${review ? `, using the reviews of commit ${review.ref.slice(0, 7)}` : ""}.\n\n${signature(`fix:${pull.number}@c${commentId}`)}`,
      );
    }
    return outcome;
  }

  /**
   * After a review of a factory pull request: start an automatic fix when a reviewer found a
   * blocking problem, or explain why the loop stopped. Returns the decision for the event log,
   * and a note for the review comment, so the review and what happens next are one comment.
   */
  async function afterReview(
    job: Job,
    reviews: Record<string, string>,
  ): Promise<{ decision: string; note?: string }> {
    const number = job.data.pull!;
    const verdicts = Object.entries(reviews).map(([name, review]) => ({
      name,
      review,
      verdict: reviewVerdict(review),
    }));
    const blocking = verdicts.filter((v) => v.verdict === "blocking");
    const pull = await github.getPull(number);
    if (pull.state !== "open" || pull.draft || !isFactoryPull(pull))
      return { decision: "not a factory pull request" };
    if (pull.head.sha !== job.ref)
      return { decision: "the pull request has a newer commit" };

    const counts = await jobs.fixCounts(number);
    const settings = await jobs.settings();
    const oneMore =
      "Comment `/factory fix` to run one more round, with notes on the next lines if you like.";

    if (blocking.length === 0) {
      if (counts.done === 0) return { decision: "no blocking findings" };
      return {
        decision: "clean after fixes",
        note: `No blocking findings after ${counts.done} fix${counts.done === 1 ? "" : "es"}. Ready for a person to review.`,
      };
    }
    const names = blocking.map((v) => reviewerTitle(v.name)).join(", ");
    if (!settings.auto_fix || settings.max_fix_rounds === 0)
      return {
        decision: "automatic fixes are off",
        note: `${names} found blocking problems. Automatic fixes are off. ${oneMore}`,
      };
    if (counts.active) return { decision: "a fix is already in progress" };
    if (counts.auto >= settings.max_fix_rounds)
      return {
        decision: "round limit reached",
        note: `Stopped after ${counts.auto} automatic fix round${counts.auto === 1 ? "" : "s"}: ${names} still found blocking problems, so a person needs to look. ${oneMore}`,
      };

    const round = counts.auto + 1;
    const findings = blocking.map((v) => ({
      title: reviewerTitle(v.name),
      review: v.review,
    }));
    const fix = fixJob(pull, findings, "", { trigger: "auto", round });
    const outcome = await jobs.enqueue(fix);
    if (outcome === "created")
      return {
        decision: `queued ${fix.key}`,
        note: `${names} found blocking problems. Starting automatic fix round ${round} of ${settings.max_fix_rounds} (job \`${fix.key}\`).`,
      };
    return { decision: `fix not queued: ${outcome}` };
  }

  async function publishFix(job: Job, change: ChangeResult): Promise<void> {
    const pull = job.data.pull;
    const branch = job.data.branch;
    if (!pull || !branch?.startsWith("factory/"))
      return jobs.markFailed(
        job.key,
        "fix job has no factory pull request",
        "rules",
      );
    const { summary, files } = change;
    const round = job.data.fix?.round;
    const heading = `### Fix${round ? ` round ${round}` : ""}`;

    if (files.length === 0) {
      const url = await github.comment(
        pull,
        `${heading}: no changes\n\n${summary}\n\n${signature(job.key)}`,
      );
      return jobs.markDone(job.key, url, { no_changes: true });
    }

    let sha: string;
    try {
      sha = await github.commitFiles(
        job.ref,
        branch,
        files,
        `${firstLine(summary) || job.title}\n\nFactory job ${job.key}`,
        "append",
      );
    } catch (error) {
      if (!(error instanceof BranchMovedError)) throw error;
      await github.comment(
        pull,
        `${heading}: dropped\n\nThe pull request got a new commit while the factory was fixing it, so the fix was dropped instead of overwriting it. The new commit gets fresh reviews.\n\n${signature(job.key)}`,
      );
      return jobs.markFailed(
        job.key,
        `branch moved: ${error.message}`,
        "rules",
      );
    }
    const url = await github.comment(
      pull,
      `${heading}\n\n${summary}\n\n${signature(job.key)}, commit ${sha.slice(0, 7)}`,
    );
    await jobs.markDone(job.key, url, {
      branch,
      commit: sha,
      files: files.length,
      pull,
    });
  }

  async function publishChange(job: Job): Promise<void> {
    const checked = checkChange(job.result, job.ref);
    if (!checked.ok)
      return jobs.markFailed(job.key, `rule check: ${checked.reason}`, "rules");
    if (job.data.fix) return publishFix(job, checked.value);
    const { summary, files } = checked.value;
    const title = firstLine(summary) || job.title;
    const description = summary.split("\n").slice(1).join("\n").trim();

    if (files.length === 0) {
      let url: string | null = null;
      if (job.data.issue) {
        url = await github.comment(
          job.data.issue,
          `The factory looked at this and made no changes.\n\n${summary}`,
        );
      }
      return jobs.markDone(job.key, url, { no_changes: true });
    }

    const branch = branchOf(job.key);
    const sha = await github.commitFiles(
      job.ref,
      branch,
      files,
      `${title}\n\nFactory job ${job.key}`,
    );
    const footer = [
      job.data.issue ? `Closes #${job.data.issue}` : "",
      `---\nOpened by neon-mac-mini-factory for job \`${job.key}\` (${job.harness}${job.model ? `, ${job.model}` : ""}).`,
    ]
      .filter(Boolean)
      .join("\n\n");
    const pull =
      (await github.openPullFor(branch)) ??
      (await github.createPull(
        branch,
        job.data.base_branch ?? (await github.defaultBranch()),
        title,
        `${description}\n\n${footer}`.trim(),
      ));
    await jobs.markDone(job.key, pull.html_url, {
      branch,
      commit: sha,
      files: files.length,
      pull: pull.number,
    });
  }

  async function publishReview(job: Job): Promise<void> {
    const names = job.data.agents.map((agent) => agent.name);
    const checked = checkReview(job.result, names);
    if (!checked.ok)
      return jobs.markFailed(job.key, `rule check: ${checked.reason}`, "rules");
    const pull = job.data.pull;
    if (!pull)
      return jobs.markFailed(
        job.key,
        "job has no pull request number",
        "rules",
      );
    const { reviews } = checked.value;
    const verdicts = Object.fromEntries(
      Object.entries(reviews).map(([name, text]) => [
        name,
        reviewVerdict(text),
      ]),
    );
    // Decide first, so the review and what happens next are one comment, in order.
    let next: { decision: string; note?: string };
    try {
      next = await afterReview(job, reviews);
    } catch (error) {
      console.error(`[factory] ${job.key} fix decision failed`, error);
      next = {
        decision: `fix decision failed: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
    const shown = REVIEWER_NAMES.filter((n) => names.includes(n));
    const sections = shown.map((name) => {
      const text = reviews[name]!;
      const cut =
        text.length > MAX_REVIEW_CHARS
          ? `${text.slice(0, MAX_REVIEW_CHARS)}\n\n_(Cut short: the full review is in the factory job.)_`
          : text;
      return `### ${REVIEWERS[name].title}\n\n${cut}`;
    });
    const summary = shown
      .map(
        (name) =>
          `${REVIEWERS[name].title.replace(/ review$/, "")}: ${verdicts[name]}`,
      )
      .join(", ");
    const body = [
      `## Factory review of ${job.ref.slice(0, 7)}`,
      `**Verdicts:** ${summary}`,
      ...sections,
      ...(next.note ? [`### Next step\n\n${next.note}`] : []),
      signature(job.key),
    ].join("\n\n");
    const url = await github.comment(pull, body);
    await jobs.markDone(job.key, url, { verdicts, next: next.decision });
  }

  /** Publishes finished jobs. Safe to call at any time and from many places at once. */
  async function publishFinished() {
    const published: string[] = [];
    const failed = await jobs.failStuckPublishing();
    for (let i = 0; i < MAX_PUBLISH_PER_CALL; i++) {
      const job = await jobs.takeFinished();
      if (!job) break;
      try {
        await (job.kind === "review" ? publishReview(job) : publishChange(job));
      } catch (error) {
        console.error(`[factory] ${job.key} did not publish`, error);
        await jobs.markFailed(
          job.key,
          `publish: ${error instanceof Error ? error.message : String(error)}`,
          "publish",
        );
      }
      published.push(job.key);
    }
    return { published, failed_stuck: failed };
  }

  /** One full pass: publish first, so results show up even when finding work fails. */
  async function tick() {
    const publish = await publishFinished();
    try {
      return { ...publish, ...(await findWork()) };
    } catch (error) {
      console.error("[factory] finding work failed", error);
      return {
        ...publish,
        find_error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  return { startTask, findWork, publishFinished, tick };
}

export type Factory = ReturnType<typeof createFactory>;
