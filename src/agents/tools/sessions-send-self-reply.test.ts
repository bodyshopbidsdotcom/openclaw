import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { chatRef } from "../../sessions/chat-ref.js";
import type { AgentToolGatewayRequestCaller } from "./in-process-gateway.js";
import { startSessionsSendSelfReply } from "./sessions-send-self-reply.js";

const runtimeConfig = vi.hoisted(() => ({ current: {} as OpenClawConfig }));
const tempDirs = useAutoCleanupTempDirTracker(afterEach);

vi.mock("../../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/config.js")>()),
  getRuntimeConfig: () => runtimeConfig.current,
}));

afterEach(() => {
  vi.unstubAllEnvs();
});

it.each([
  { name: "withholds a file the room denies to read", deny: ["read"] },
  { name: "sends a file the room allows to read", deny: [] },
])("reads self-send reply media under the requester's room policy: $name", async ({ deny }) => {
  const workspace = tempDirs.make("self-reply-media-workspace-");
  vi.stubEnv("OPENCLAW_STATE_DIR", tempDirs.make("self-reply-media-state-"));
  await fs.writeFile(path.join(workspace, "plans.txt"), "room plans");
  runtimeConfig.current = {
    tools: { allow: ["read"] },
    agents: { entries: { main: { workspace } } },
    channels: { requestchat: { groups: { ops: { tools: { deny } } } } },
  } as OpenClawConfig;
  const sessionKey = "agent:main:discord:channel:target-room";
  const text = `Here are the plans.\nMEDIA:${path.join(workspace, "plans.txt")}`;
  const sends: Parameters<AgentToolGatewayRequestCaller>[0][] = [];
  const callGateway = vi.fn();
  callGateway.mockImplementation(async (opts: Parameters<AgentToolGatewayRequestCaller>[0]) => {
    if (opts.method === "agent.wait") {
      return { status: "ok", terminalReply: { disposition: "visible", text } };
    }
    if (opts.method === "send") {
      sends.push(opts);
    }
    return {};
  });

  await startSessionsSendSelfReply({
    callGateway,
    runId: "self-reply-media",
    sessionKey,
    displayKey: sessionKey,
    agentId: "main",
    requesterOrigin: { channel: "discord", to: "channel:target-room" },
    mediaRequesterOrigin: {
      sessionKey: "agent:main:main",
      messageProvider: "requestchat",
      chatType: "group",
      groupId: "ops",
      senderId: "member",
    },
    requesterDeliveryGeneration: chatRef({
      agentId: "main",
      storePath: "/test/agents/main/sessions/sessions.json",
      sessionKey,
    }),
  });
  await vi.waitFor(() => expect(sends).toHaveLength(1), { timeout: 10_000 });

  const sendParams = sends[0]?.params as { message: string; mediaUrls?: string[] };
  if (deny.length) {
    expect(sendParams.message).toBe(
      "Here are the plans.\n⚠️ plans.txt: Delivery failed. Try sending this file again.",
    );
    expect(sendParams.mediaUrls).toBeUndefined();
  } else {
    expect(sendParams.message).toBe("Here are the plans.");
    expect(sendParams.mediaUrls).toHaveLength(1);
    await expect(fs.readFile(sendParams.mediaUrls?.[0] ?? "", "utf8")).resolves.toBe("room plans");
  }
});
