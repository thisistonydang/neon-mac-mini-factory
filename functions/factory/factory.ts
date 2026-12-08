// The factory's two jobs: turn signals into queued jobs, and turn finished jobs into
// pull requests and review comments.

import { randomUUID } from "node:crypto";

import type { FunctionEnv } from "../../env.ts";
import type { Github } from "./github.ts";
import type { Job, Jobs, NewJob } from "./jobs.ts";
import {
  BUILDER,
  builderPrompt,
  REVIEWER_NAMES,
  REVIEWERS,
  reviewPrompt,
} from "./prompts.ts";
import { checkChange, checkReview } from "./rules.ts";

const MAX_PUBLISH_PER_CALL = 10;

export const branchOf = (key: string) =>
  `factory/${key.replace(/[^\w.-]+/g, "-")}`;

const firstLine = (text: string) =>
  (text.split("\n")[0] ?? "").trim().slice(0, 200);

export function createFactory(env: FunctionEnv, github: Github, jobs: Jobs) {
  function changeJob(
    key: string,
    source: NewJob["source"],
    request: string,
    ref: string,
    extra: Partial<Job["data"]>,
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

  /** Looks for new issues and pull request commits, and queues a job for each. */
  async function findWork() {
    const pushers = new Map<string, boolean>();
    const base = await github.defaultBranch();
    const [issues, pulls] = await Promise.all([
      github.openIssues(pushers),
      github.openPulls(pushers),
    ]);
    const queued: string[] = [];
    let full = false;
    let head: string | undefined;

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
      const outcome = await jobs.enqueue({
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
            ),
          })),
          pull: pull.number,
          base_branch: pull.base.ref,
        },
        harness: env.REVIEWER_HARNESS,
        model: env.REVIEWER_MODEL ?? null,
      });
      if (outcome === "created") {
        queued.push(key);
        await jobs.cancelStaleReviews(pull.number, key);
      }
      if (outcome === "full") full = true;
    }

    return { queued, queue_full: full };
  }

  async function publishChange(job: Job): Promise<void> {
    const checked = checkChange(job.result, job.ref);
    if (!checked.ok)
      return jobs.markFailed(job.key, `rule check: ${checked.reason}`, "rules");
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
    const urls: string[] = [];
    for (const name of REVIEWER_NAMES.filter((n) => names.includes(n))) {
      const body = `### ${REVIEWERS[name].title}\n\n${checked.value.reviews[name]}\n\n---\nneon-mac-mini-factory job \`${job.key}\`, commit ${job.ref.slice(0, 7)}`;
      urls.push(await github.comment(pull, body));
    }
    await jobs.markDone(job.key, urls.join("\n"), { comments: urls.length });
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
