// Closes the Rex tabs and deletes the folders of jobs that finished over a day ago.
// The worker runs this once an hour. It never touches a job that's running here.

import { readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";

import { closeTab, listTabs } from "./rex.ts";

export const KEEP_MS = 24 * 60 * 60 * 1000;

/** The folder name for a job key, without the attempt: issue:1 becomes issue-1. */
export const folderKey = (key: string) => key.replace(/[^\w.-]+/g, "-");

// Job tabs are labelled with the job key, like review:2@b47c025.
const JOB_TAB = /^(issue|review|fix|task):/;

// The worker names job folders <key>-a<attempt>.
const JOB_FOLDER = /^([\w.-]+)-a\d+$/;

/** When anything in a job folder last changed. Each agent writes its .exit file at the end. */
async function lastChange(dir: string): Promise<number> {
  let newest = (await stat(dir)).mtimeMs;
  for (const name of await readdir(dir)) {
    const info = await stat(join(dir, name)).catch(() => undefined);
    if (info && info.mtimeMs > newest) newest = info.mtimeMs;
  }
  return newest;
}

export async function cleanUp(
  session: string,
  jobsDir: string,
  running: Set<string>,
  now = Date.now(),
): Promise<{ tabs: number; folders: number }> {
  const busy = new Set([...running].map(folderKey));
  const newest = new Map<string, number>(); // folder key -> newest change of any attempt
  const old: string[] = [];
  for (const name of await readdir(jobsDir).catch(() => [] as string[])) {
    const key = JOB_FOLDER.exec(name)?.[1];
    if (!key) continue;
    const changed = await lastChange(join(jobsDir, name)).catch(() => now);
    newest.set(key, Math.max(newest.get(key) ?? 0, changed));
    if (!busy.has(key) && now - changed > KEEP_MS) old.push(name);
  }

  let tabs = 0;
  for (const tab of await listTabs(session)) {
    if (!JOB_TAB.test(tab.label) || running.has(tab.label)) continue;
    const changed = newest.get(folderKey(tab.label));
    // No folder left (reset.sh deleted it), or the newest attempt is over a day old.
    if (changed !== undefined && now - changed <= KEEP_MS) continue;
    await closeTab(session, tab.window);
    tabs++;
  }

  for (const name of old)
    await rm(join(jobsDir, name), { recursive: true, force: true });
  return { tabs, folders: old.length };
}
