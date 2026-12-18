/**
 * sessions_send self-send reply delivery.
 *
 * A send to another session never reports the target's answer back: a waited
 * send returns it inline and a fire-and-forget send returns at admission. A
 * fire-and-forget self-send wakes no other session, so this owner only routes
 * the caller's own answer to the conversation that requested it.
 */
import { HEARTBEAT_TOKEN } from "../../auto-reply/tokens.js";
import { getRuntimeConfig } from "../../config/config.js";
import { runWithoutOwnedSessionTranscriptWrites } from "../../config/sessions/transcript-write-context-store.js";
import { bindInProcessSessionDeliveryGeneration } from "../../gateway/in-process-session-delivery.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { splitMediaFromOutput } from "../../media/parse.js";
import { stringifyRouteThreadId } from "../../plugin-sdk/channel-route.js";
import { runWithGatewayDetachedWorkContinuation } from "../../process/gateway-work-admission.js";
import type { ChatRef } from "../../sessions/chat-ref.js";
import { createDeferredCore } from "../../shared/deferred.js";
import type { DeliveryContext } from "../../utils/delivery-context.types.js";
import { isInternalMessageChannel } from "../../utils/message-channel.js";
import { resolveAgentWorkspaceDir } from "../agent-scope.js";
import { runOutsidePreparedModelRuntimePluginGenerationScope } from "../prepared-model-runtime-generation-scope.js";
import { waitForAgentRunReply } from "../run-wait.js";
import type { GatewayToolOperatorSelection } from "./gateway-caller-context.js";
import {
  runWithGatewayToolContinuationContext,
  type AgentToolGatewayRequestCaller,
} from "./in-process-gateway.js";
import { resolveSessionsSendReplyTarget } from "./sessions-delivery-target.js";
import { resolveSessionsSendReply, type SessionDeliveryTarget } from "./sessions-send-helpers.js";

const log = createSubsystemLogger("agents/sessions-send");

type SessionsSendSelfReplyParams = {
  callGateway: AgentToolGatewayRequestCaller;
  runId: string;
  sessionKey: string;
  displayKey: string;
  agentId: string;
  requesterChannel?: string;
  requesterOrigin?: DeliveryContext;
  /** The turn's requester, whose access decides which local reply files may be read. */
  mediaRequesterOrigin?: GatewayToolOperatorSelection["requesterOrigin"];
  requesterDeliveryGeneration?: ChatRef;
};

async function resolveSelfReplyTarget(
  params: SessionsSendSelfReplyParams,
): Promise<SessionDeliveryTarget | undefined> {
  const origin = params.requesterOrigin;
  if (origin?.channel && origin.to && !isInternalMessageChannel(origin.channel)) {
    return {
      channel: origin.channel,
      to: origin.to,
      accountId: origin.accountId,
      threadId: stringifyRouteThreadId(origin.threadId),
    };
  }
  const stored = await resolveSessionsSendReplyTarget({
    sessionKey: params.sessionKey,
    displayKey: params.displayKey,
    callGateway: params.callGateway,
    agentId: params.agentId,
  });
  // Never route the caller's own answer to a conversation it did not come from.
  return stored && (!params.requesterChannel || params.requesterChannel === stored.channel)
    ? stored
    : undefined;
}

async function runSessionsSendSelfReply(params: SessionsSendSelfReplyParams) {
  try {
    const wait = await waitForAgentRunReply({
      runId: params.runId,
      timeoutMs: 30_000,
      callGateway: params.callGateway,
      untilTerminal: true,
    });
    // A failed run stays in the session; nothing reports it later. A run that
    // already answered its source conversation must not repeat it.
    if (
      wait.status !== "ok" ||
      wait.sourceReplyDelivered ||
      wait.terminalReply?.disposition !== "visible"
    ) {
      return;
    }
    // Deliver the full answer, not the bounded lifecycle preview. Truncation
    // guidance is for agents, so a still-truncated reply is sent as-is.
    const { replyText } = await resolveSessionsSendReply(wait, {
      runId: params.runId,
      sessionKey: params.sessionKey,
      agentId: params.agentId,
      callGateway: params.callGateway,
    });
    if (!replyText?.trim() || replyText.trim() === HEARTBEAT_TOKEN) {
      return;
    }
    const target = await resolveSelfReplyTarget(params);
    if (!target) {
      return;
    }
    if (!params.requesterDeliveryGeneration) {
      log.warn(
        "sessions_send reply skipped because its original session generation is unavailable",
        { runId: params.runId },
      );
      return;
    }
    const split = splitMediaFromOutput(replyText.trim());
    const { audioAsVoice } = split;
    let { text: message, mediaUrls } = split;
    if (mediaUrls?.length && params.mediaRequesterOrigin) {
      // The Gateway `send` sees no requester, so read the reply's files under the turn's access here.
      const { createReplyMediaPathNormalizer } =
        await import("../../auto-reply/reply/reply-media-paths.js");
      const cfg = getRuntimeConfig();
      const normalized = await createReplyMediaPathNormalizer({
        cfg,
        agentId: params.agentId,
        sessionKey: params.sessionKey,
        workspaceDir: resolveAgentWorkspaceDir(cfg, params.agentId),
        messageProvider: target.channel,
        accountId: target.accountId,
        requesterOrigin: params.mediaRequesterOrigin,
      })({ text: message, mediaUrls });
      message = normalized.text ?? "";
      mediaUrls = normalized.mediaUrls;
    }
    if (!message && !mediaUrls?.length) {
      return;
    }
    // Gateway sends need the selected owner for text routing and media roots; the
    // delivery owner checks the original session generation immediately before dispatch.
    await params.callGateway({
      method: "send",
      params: bindInProcessSessionDeliveryGeneration(
        {
          to: target.to,
          message,
          ...(mediaUrls?.length ? { mediaUrls } : {}),
          agentId: params.agentId,
          ...(audioAsVoice ? { asVoice: true } : {}),
          channel: target.channel,
          accountId: target.accountId,
          threadId: target.threadId,
          idempotencyKey: `sessions-send:${params.runId}`,
        },
        params.requesterDeliveryGeneration,
      ),
      timeoutMs: 10_000,
    });
  } catch (error) {
    log.warn("sessions_send source reply delivery failed", {
      runId: params.runId,
      error: formatErrorMessage(error),
    });
  }
}

/**
 * Routes a fire-and-forget self-send answer to its source conversation once.
 * Resolves after the continuation owner retains source authority, so the caller
 * turn can end; the result observer stays detached and never rejects.
 */
export function startSessionsSendSelfReply(params: SessionsSendSelfReplyParams): Promise<void> {
  const admitted = createDeferredCore();
  // An async wrapper turns a synchronous capture failure into the logged rejection below.
  const continueOwned = async () =>
    runWithGatewayToolContinuationContext(
      () => {
        admitted.resolve();
        // No caller-owned transcript/resource scope may survive in the detached observer.
        return runWithGatewayDetachedWorkContinuation(
          () =>
            runOutsidePreparedModelRuntimePluginGenerationScope(() =>
              runWithoutOwnedSessionTranscriptWrites(() => runSessionsSendSelfReply(params)),
            ),
          "session:a2a-send",
        );
      },
      { retainRequester: true, agentId: params.agentId },
    );
  void continueOwned().catch((error: unknown) => {
    admitted.resolve();
    log.warn("sessions_send self reply admission failed", {
      runId: params.runId,
      error: formatErrorMessage(error),
    });
  });
  return admitted.promise;
}
