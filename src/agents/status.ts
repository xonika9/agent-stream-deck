import type { AgentVisualStatus } from "./types.js";

/** Waiting for the user. `error` is a separate state; callers that rank it with attention add it explicitly. */
export function isAttentionStatus(status: string): boolean {
  return (
    status === "attention" || status === "approval" || status === "awaiting-approval" || status === "awaiting-response"
  );
}

export function isWorkingStatus(status: string): boolean {
  return status === "working" || status === "thinking";
}

/** A finished result, including one the user has not opened yet (`unread`). */
export function isCompletionStatus(status: string): boolean {
  return status === "unread" || status === "complete" || status === "completed" || status === "done";
}

export function visualStatusFromMicro(status: string): AgentVisualStatus {
  if (isWorkingStatus(status)) return "thinking";
  if (isCompletionStatus(status)) return "complete";
  if (isAttentionStatus(status)) return "input";
  if (status === "off") return "empty";
  return status === "error" ? "error" : "idle";
}
