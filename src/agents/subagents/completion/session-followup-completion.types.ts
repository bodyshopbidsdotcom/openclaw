import type { ReplyPayload } from "../../../auto-reply/reply-payload.js";
import type { SourceReplyDeliveryMode } from "../../../auto-reply/source-reply-delivery-mode.types.js";
import type { ChatRef } from "../../../sessions/chat-ref.js";
import type { AgentWaitResult } from "../../run-wait.types.js";
import type { SubagentRunRecord } from "../registry/subagent-registry.types.js";

export type FollowupReply = AgentWaitResult & {
  preparedReply?: {
    chat: ChatRef;
    sessionId: string;
    lifecycleRevision?: string;
    payloads: ReplyPayload[];
  };
};
export type FollowupCompletionRequest = {
  runId: string;
  targetSessionKey: string;
  custody: {
    assertCurrent(): void;
    signal: AbortSignal;
    release(): void;
  };
  getSourceReplyDeliveryMode: () => SourceReplyDeliveryMode;
};
export type FollowupCohort = { entries: readonly SubagentRunRecord[]; generation: number };
export type FollowupSuccessor = {
  owner: FollowupCompletionOwner;
  cohort: FollowupCohort;
  runId: string;
  assertCurrent(): void;
};

export type FollowupSettlement = { kind: "yielded" } | { kind: "terminal"; reply: FollowupReply };
/** Logical result custody outlives each physical execution and its projections. */
export interface FollowupCompletionOwner {
  readonly request: FollowupCompletionRequest;
  readonly signal: AbortSignal;
  assertCurrent(): void;
  markAccepted(runId: string): void;
  finishExecution(runId: string): void;
  ownsExecution(runId: string): boolean;
  assertExecutionCurrent(runId: string): void;
  promoteYield(runId: string, entries: readonly SubagentRunRecord[], generation: number): void;
  successor(
    entries: readonly SubagentRunRecord[],
    runId: string,
    assertCurrent: () => void,
  ): FollowupSuccessor;
  prepareSuccessor(successor: FollowupSuccessor): Promise<void>;
  adopt(successor: FollowupSuccessor): void;
  settle(
    runId: string,
    reply: FollowupReply,
    assertCurrent?: () => void,
  ): Promise<FollowupSettlement>;
  take(): Promise<FollowupReply>;
  replaceCohortEntry(previous: SubagentRunRecord, next: SubagentRunRecord): void;
  close(error?: unknown): void;
}
