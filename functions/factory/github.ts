// GitHub REST calls for one repository, made with the bot's token.
// Adapted from Neon's software-factory template.

import { z } from "zod";

import type { ChangedFile } from "./rules.ts";

const User = z.object({ login: z.string() });

const Issue = z.object({
  number: z.number(),
  title: z.string(),
  body: z.string().nullable(),
  user: User,
  pull_request: z.unknown().optional(),
});

const Pull = z.object({
  number: z.number(),
  title: z.string(),
  user: User,
  state: z.string(),
  draft: z.boolean().optional(),
  head: z.object({
    sha: z.string(),
    ref: z.string(),
    // null when the fork the pull request came from was deleted.
    repo: z.object({ full_name: z.string() }).nullable(),
  }),
  base: z.object({ ref: z.string() }),
});

const Comment = z.object({
  id: z.number(),
  body: z.string().nullable(),
  user: User,
  // .../issues/12. Pull request conversation comments are issue comments too.
  issue_url: z.string(),
});

const Created = z.object({ number: z.number(), html_url: z.string() });
const Sha = z.object({ sha: z.string() });

export type GithubIssue = z.infer<typeof Issue>;
export type GithubPull = z.infer<typeof Pull>;
export type GithubComment = z.infer<typeof Comment> & { issue: number };

/** Updating a branch that moved since the fix started. The fix is dropped, never forced. */
export class BranchMovedError extends Error {}

type Init = { method?: string; body?: unknown };

export class GithubError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

export function createGithub(repo: string, token: string) {
  const [owner] = repo.split("/");

  async function call<T>(
    schema: z.ZodType<T>,
    path: string,
    init: Init = {},
  ): Promise<T> {
    const method = init.method ?? "GET";
    const response = await fetch(
      `https://api.github.com/repos/${repo}${path}`,
      {
        method,
        headers: {
          accept: "application/vnd.github+json",
          authorization: `Bearer ${token}`,
          "x-github-api-version": "2022-11-28",
          "user-agent": "neon-mac-mini-factory",
        },
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
      },
    );
    if (!response.ok) {
      const text = (await response.text()).slice(0, 500);
      throw new GithubError(
        `GitHub ${method} ${path} returned ${response.status}: ${text}`,
        response.status,
      );
    }
    return schema.parse(response.status === 204 ? {} : await response.json());
  }

  async function defaultBranch(): Promise<string> {
    return (await call(z.object({ default_branch: z.string() }), ""))
      .default_branch;
  }

  async function headOf(branch: string): Promise<string> {
    return (await call(Sha, `/commits/${encodeURIComponent(branch)}`)).sha;
  }

  // Anyone can open an issue or a pull request on a public repo, and an agent follows what it
  // says, so only authors who can push start jobs. `cache` lives for one tick.
  async function byPushers<T extends { user: { login: string } }>(
    items: T[],
    cache = new Map<string, boolean>(),
  ): Promise<T[]> {
    for (const login of new Set(items.map((item) => item.user.login))) {
      if (cache.has(login)) continue;
      const { permission } = await call(
        z.object({ permission: z.string() }),
        `/collaborators/${encodeURIComponent(login)}/permission`,
      );
      cache.set(login, permission === "admin" || permission === "write");
    }
    return items.filter((item) => cache.get(item.user.login));
  }

  async function openIssues(
    cache?: Map<string, boolean>,
  ): Promise<GithubIssue[]> {
    const issues = await call(
      z.array(Issue),
      "/issues?state=open&per_page=100",
    );
    return byPushers(
      issues.filter((issue) => !issue.pull_request),
      cache,
    );
  }

  async function openPulls(
    cache?: Map<string, boolean>,
  ): Promise<GithubPull[]> {
    const pulls = await call(z.array(Pull), "/pulls?state=open&per_page=100");
    return byPushers(
      pulls.filter((pull) => !pull.draft),
      cache,
    );
  }

  async function getPull(number: number): Promise<GithubPull> {
    return call(Pull, `/pulls/${number}`);
  }

  /** A text file on `ref`, or "" when it doesn't exist. */
  async function fileText(path: string, ref: string): Promise<string> {
    try {
      const file = await call(
        z.object({ content: z.string(), encoding: z.literal("base64") }),
        `/contents/${path.split("/").map(encodeURIComponent).join("/")}?ref=${encodeURIComponent(ref)}`,
      );
      return Buffer.from(file.content, "base64").toString("utf8");
    } catch (error) {
      if (error instanceof GithubError && error.status === 404) return "";
      throw error;
    }
  }

  /** Issue and pull request comments created or edited since `since`, oldest first, from pushers. */
  async function commentsSince(
    since: Date,
    cache?: Map<string, boolean>,
  ): Promise<GithubComment[]> {
    const comments = await call(
      z.array(Comment),
      `/issues/comments?since=${since.toISOString()}&sort=created&direction=asc&per_page=100`,
    );
    const withIssue = comments.flatMap((comment) => {
      const issue = Number(/\/issues\/(\d+)$/.exec(comment.issue_url)?.[1]);
      return Number.isInteger(issue) && issue > 0
        ? [{ ...comment, issue }]
        : [];
    });
    return byPushers(withIssue, cache);
  }

  /**
   * Commits `files` on top of `base` and points `branch` at the commit, through the API.
   * "replace" creates the branch, or force-moves it for a retried job: factory branches
   * belong to the factory. "append" only moves the branch forward from `base`, so a fix
   * never overwrites commits pushed while it ran; it throws BranchMovedError instead.
   */
  async function commitFiles(
    base: string,
    branch: string,
    files: ChangedFile[],
    message: string,
    update: "replace" | "append" = "replace",
  ): Promise<string> {
    const tree = [];
    for (const file of files) {
      if (file.status === "D") {
        tree.push({
          path: file.path,
          mode: file.mode,
          type: "blob",
          sha: null,
        });
        continue;
      }
      const blob = await call(Sha, "/git/blobs", {
        method: "POST",
        body: { content: file.content_base64, encoding: "base64" },
      });
      tree.push({
        path: file.path,
        mode: file.mode,
        type: "blob",
        sha: blob.sha,
      });
    }
    const parent = await call(z.object({ tree: Sha }), `/git/commits/${base}`);
    const created = await call(Sha, "/git/trees", {
      method: "POST",
      body: { base_tree: parent.tree.sha, tree },
    });
    const commit = await call(Sha, "/git/commits", {
      method: "POST",
      body: { message, tree: created.sha, parents: [base] },
    });
    if (update === "append") {
      try {
        await call(z.unknown(), `/git/refs/heads/${branch}`, {
          method: "PATCH",
          body: { sha: commit.sha, force: false },
        });
      } catch (error) {
        if (error instanceof GithubError && error.status === 422)
          throw new BranchMovedError(
            `${branch} moved since ${base.slice(0, 7)}`,
          );
        throw error;
      }
      return commit.sha;
    }
    try {
      await call(z.unknown(), "/git/refs", {
        method: "POST",
        body: { ref: `refs/heads/${branch}`, sha: commit.sha },
      });
    } catch (error) {
      // A retried job finds its branch from the last attempt. Factory branches belong to the factory.
      if (!(error instanceof GithubError && error.status === 422)) throw error;
      await call(z.unknown(), `/git/refs/heads/${branch}`, {
        method: "PATCH",
        body: { sha: commit.sha, force: true },
      });
    }
    return commit.sha;
  }

  async function openPullFor(
    branch: string,
  ): Promise<z.infer<typeof Created> | undefined> {
    const head = encodeURIComponent(`${owner}:${branch}`);
    const [pull] = await call(
      z.array(Created),
      `/pulls?state=open&head=${head}`,
    );
    return pull;
  }

  async function createPull(
    branch: string,
    base: string,
    title: string,
    body: string,
  ) {
    return call(Created, "/pulls", {
      method: "POST",
      body: { head: branch, base, title, body },
    });
  }

  async function comment(issue: number, body: string): Promise<string> {
    const created = await call(
      Created.pick({ html_url: true }),
      `/issues/${issue}/comments`,
      {
        method: "POST",
        body: { body },
      },
    );
    return created.html_url;
  }

  return {
    defaultBranch,
    headOf,
    openIssues,
    openPulls,
    getPull,
    fileText,
    commentsSince,
    commitFiles,
    openPullFor,
    createPull,
    comment,
  };
}

export type Github = ReturnType<typeof createGithub>;
