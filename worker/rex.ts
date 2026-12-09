// Rex: each job is a tab in the "factory" session, with one pane per agent.

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { z } from "zod";

const run = promisify(execFile);

async function rex(args: string[]): Promise<string> {
  const { stdout } = await run("rex", args, {
    timeout: 30_000,
    maxBuffer: 10_000_000,
  });
  return stdout;
}

const Created = z.object({
  block_ids: z.array(z.string()).min(1),
  window_id: z.string().optional(),
});

export type Pane = { block: string; window: string };

/** Makes sure the session exists. Returns its ID. */
export async function ensureSession(label: string): Promise<string> {
  const { sessions } = z
    .object({
      sessions: z.array(
        z.object({
          session_id: z.string(),
          label: z.string().nullable().optional(),
        }),
      ),
    })
    .parse(JSON.parse(await rex(["ls", "--json"])));
  const found = sessions.find((session) => session.label === label);
  if (found) return found.session_id;
  const created = z
    .object({ session_id: z.string() })
    .parse(
      JSON.parse(await rex(["new", label, "--window", "worker", "--json"])),
    );
  return created.session_id;
}

/** Opens a background tab running `script`. */
export async function openTab(
  session: string,
  label: string,
  cwd: string,
  script: string,
): Promise<Pane> {
  const out = Created.parse(
    JSON.parse(
      await rex([
        "window",
        "new",
        label,
        "-s",
        session,
        "-c",
        cwd,
        "--focus=false",
        "--keep-open",
        "--shell=none",
        "--json",
        "--",
        "/bin/sh",
        script,
      ]),
    ),
  );
  if (!out.window_id) throw new Error("rex did not return a window id");
  return { block: out.block_ids[0], window: out.window_id };
}

/** Adds a pane beside `anchor` in the same tab. */
export async function splitPane(
  session: string,
  anchor: Pane,
  label: string,
  cwd: string,
  script: string,
): Promise<Pane> {
  const out = Created.parse(
    JSON.parse(
      await rex([
        "split",
        "-s",
        session,
        "-b",
        anchor.block,
        "--split=right",
        "--label",
        label,
        "-c",
        cwd,
        "--focus=false",
        "--keep-open",
        "--shell=none",
        "--json",
        "--",
        "/bin/sh",
        script,
      ]),
    ),
  );
  return { block: out.block_ids[0], window: anchor.window };
}

/** The pane's visible text, for the job's log tail. */
export async function capture(session: string, pane: Pane): Promise<string> {
  try {
    return await rex([
      "capture",
      "-s",
      session,
      "-b",
      pane.block,
      "--trim",
      "--unwrap",
    ]);
  } catch {
    return "";
  }
}

export async function closeTab(session: string, window: string): Promise<void> {
  await rex(["window", "close", "-s", session, window]).catch(() => undefined);
}

/** The session's tabs, with their labels (a job's tab is labelled with the job key). */
export async function listTabs(
  session: string,
): Promise<{ window: string; label: string }[]> {
  const { windows } = z
    .object({
      windows: z.array(
        z.object({
          window_id: z.string(),
          label: z.string().nullable().optional(),
        }),
      ),
    })
    .parse(JSON.parse(await rex(["window", "ls", "-s", session, "--json"])));
  return windows.map((w) => ({ window: w.window_id, label: w.label ?? "" }));
}
