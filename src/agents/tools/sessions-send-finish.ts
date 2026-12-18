import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { resolveGatewaySessionStoreTargetInWorker } from "../../gateway/session-utils-store-worker.js";
import type { GatewaySessionStoreTargetWithStore } from "../../gateway/session-utils-store.types.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { chatRef } from "../../sessions/chat-ref.js";
import { recordSessionParticipantBestEffort } from "../../sessions/session-participant-recording.js";
import type { DeliveryContext } from "../../utils/delivery-context.types.js";
import { isTerminalAgentWaitTimeout, waitForAgentRunReply } from "../run-wait.js";
import { resolveGatewayToolOperatorSelection } from "./gateway-caller-context.js";
import type { AgentToolGatewayRequestCaller } from "./in-process-gateway.js";
import { recordSessionToolActionFact } from "./sessions-access.js";
import { resolveSessionsSendReply, sendReplyResult } from "./sessions-send-helpers.js";
import { startSessionsSendSelfReply } from "./sessions-send-self-reply.js";
import type { SessionsSendStart } from "./sessions-send-tool.delivery.js";
import { jsonResult } from "./tool-results.js";

const log = createSubsystemLogger("agents/sessions-send");

/**
 * Settle one accepted send. The target's answer stays in the target session: a
 * waited send returns it inline, and nothing delivers it into the requester
 * later. A fire-and-forget self-send has no other session to wake, so only its
 * own answer is routed back to the conversation that asked.
 */
export async function finishSessionsSendReply(params: {
  start: Extract<SessionsSendStart, { ok: true }>;
  /** No completion owner exists for this self-send, so its answer returns to its source. */
  selfReply: boolean;
  callGateway: AgentToolGatewayRequestCaller;
  cfg: OpenClawConfig;
  targetSession: GatewaySessionStoreTargetWithStore;
  targetAgentId: string;
  displayKey: string;
  requesterTarget: GatewaySessionStoreTargetWithStore;
  requesterSessionId?: string;
  requesterAgentId: string;
  requesterChannel?: string;
  requesterOrigin?: DeliveryContext;
  promptedAt: number;
  timeoutSeconds: number;
  deadlineAtMs: number;
}) {
  const { start, displayKey } = params;
  const runId = start.runId;
  const acceptedTargetSessionKey = start.a2aSessionKey ?? params.targetSession.canonicalKey;
  // A Cron fallback is a distinct session; only the original target can be this caller.
  const deliversSelfReply =
    params.selfReply && !start.a2aSessionKey && start.targetDisposition === "queued";
  const delivery = { status: deliversSelfReply ? "pending" : "skipped" } as const;
  recordSessionToolActionFact({
    operation: "send",
    fact: "committed",
    targetAgentId: params.targetAgentId,
    targetSessionKey: acceptedTargetSessionKey,
  });
  try {
    const acceptedTarget = start.a2aSessionKey
      ? await resolveGatewaySessionStoreTargetInWorker({
          cfg: params.cfg,
          key: acceptedTargetSessionKey,
          agentId: params.targetAgentId,
          projection: "full",
        })
      : params.targetSession;
    if (start.a2aSessionKey && !acceptedTarget.store[acceptedTarget.canonicalKey]) {
      throw new Error("Accepted Cron parent has no stored session entry.");
    }
    recordSessionParticipantBestEffort({
      identity: { type: "agent", id: params.requesterAgentId },
      promptedAt: params.promptedAt,
      agentId: acceptedTarget.agentId,
      sessionKey: acceptedTarget.canonicalKey,
      storePath: acceptedTarget.storePath,
      onError: (error) => log.warn("failed to record session participant", { error }),
    });
  } catch (error) {
    log.warn("failed to record session participant", { error });
  }
  const accepted = () =>
    jsonResult({
      runId,
      status: "accepted",
      sessionKey: displayKey,
      targetDisposition: start.targetDisposition,
      delivery,
    });
  if (deliversSelfReply) {
    const requester = params.requesterTarget;
    const requesterEntry = requester.store[requester.canonicalKey];
    await startSessionsSendSelfReply({
      callGateway: params.callGateway,
      runId,
      sessionKey: params.targetSession.canonicalKey,
      displayKey,
      agentId: params.targetAgentId,
      requesterChannel: params.requesterChannel,
      requesterOrigin: params.requesterOrigin,
      mediaRequesterOrigin: resolveGatewayToolOperatorSelection().requesterOrigin,
      requesterDeliveryGeneration:
        requesterEntry && (params.requesterSessionId ?? requesterEntry.sessionId)
          ? chatRef({
              agentId: requester.agentId,
              storePath: requester.storePath,
              sessionKey: requester.canonicalKey,
            })
          : undefined,
    });
  }
  const remainingMs = Math.max(0, params.deadlineAtMs - Date.now());
  // An active turn has no final-response identity correlated to this accepted input.
  if (params.timeoutSeconds === 0 || start.targetDisposition === "steered" || remainingMs === 0) {
    return accepted();
  }
  // A reply after this wait stays in the target session; nothing observes it.
  const result = await waitForAgentRunReply({
    runId,
    timeoutMs: remainingMs,
    callGateway: params.callGateway,
  });
  if (result.yielded === true || result.status === "pending") {
    return accepted();
  }
  if (result.status === "timeout") {
    if (result.pendingError === true && result.error?.trim()) {
      return jsonResult({
        runId,
        status: "timeout",
        error: result.error,
        sentBeforeError: true,
        sessionKey: displayKey,
        delivery,
      });
    }
    if (!isTerminalAgentWaitTimeout(result)) {
      return accepted();
    }
  }
  if (result.missingScope) {
    // The target accepted the message; only observing its run is out of this caller's reach.
    return jsonResult({
      runId,
      status: "accepted",
      sessionKey: displayKey,
      targetDisposition: start.targetDisposition,
      delivery: { status: "skipped" },
      replyWait: {
        status: "unavailable",
        reason:
          "The message was delivered, but this session cannot wait for the target's reply. Do not send it again; read the reply later with sessions_history for this sessionKey.",
      },
    });
  }
  if (result.status === "timeout" || result.status === "error") {
    return jsonResult({
      runId,
      status: result.status,
      error: result.error ?? (result.status === "timeout" ? "agent run timed out" : "agent error"),
      sentBeforeError: true,
      sessionKey: displayKey,
    });
  }
  const reply = await resolveSessionsSendReply(result, {
    runId,
    sessionKey: acceptedTargetSessionKey,
    agentId: params.targetAgentId,
    callGateway: params.callGateway,
  });
  return sendReplyResult({ runId, sessionKey: displayKey }, { ...result, ...reply });
}
