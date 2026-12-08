// A Pi extension the worker loads with `-e`. When the agent is completely done
// (`agent_settled`), it saves the agent's last answer to $FACTORY_RESULT_FILE and
// closes Pi, so the worker knows the job is finished.
//
// If you press Escape to steer the agent, the run counts as aborted and Pi stays
// open for your next message.
//
// It has no imports from Pi, so Pi can load it from anywhere. The types below are
// the small part of Pi's extension API it uses.

import { renameSync, writeFileSync } from "node:fs";

type Block = { type: string; text?: string };
type Entry = {
  type: string;
  message?: {
    role: string;
    content: Block[] | string;
    stopReason?: string;
    errorMessage?: string;
  };
};
type Context = { sessionManager: { getBranch(): Entry[] }; shutdown(): void };
type Api = {
  on(
    event: "agent_settled",
    handler: (event: { aborted?: boolean }, ctx: Context) => void,
  ): void;
};

export default function factoryResult(pi: Api): void {
  const file = process.env.FACTORY_RESULT_FILE;
  if (!file) return;

  pi.on("agent_settled", (event, ctx) => {
    if (event.aborted) return;

    const branch = ctx.sessionManager.getBranch();
    const last = branch.findLast(
      (entry) =>
        entry.type === "message" && entry.message?.role === "assistant",
    )?.message;
    const failed =
      !last || last.stopReason === "error" || last.stopReason === "aborted";
    const content = last?.content ?? [];
    const text = failed
      ? ""
      : (typeof content === "string"
          ? content
          : content
              .map((block) => (block.type === "text" ? (block.text ?? "") : ""))
              .join("\n")
        ).trim();

    const result = {
      ok: text !== "",
      text,
      stop_reason: last?.stopReason ?? null,
      error: last?.errorMessage ?? null,
    };
    writeFileSync(`${file}.tmp`, JSON.stringify(result));
    renameSync(`${file}.tmp`, file);
    ctx.shutdown();
  });
}
