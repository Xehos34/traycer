import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildAgentSendCommand,
  createDirectTuiDeliveryState,
  encodeTuiPaste,
} from "../agent-send";
import { buildProgram } from "../../index";
import {
  callHostRpc,
  callHostRpcAtEndpoint,
  resolveEndpoint,
} from "../../internal/host-rpc";
import { CLI_ERROR_CODES, cliError, CliError } from "../../runner/errors";
import { noopLogger } from "../../logger";
import type { CommandContext } from "../../runner/runner";
import type { RuntimeContext } from "../../runner/runtime";

const loggerMock = vi.hoisted(() => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));

vi.mock("../../logger", () => ({
  createCliLogger: () => loggerMock,
  errorFromUnknown: (value: unknown) =>
    value instanceof Error ? value : new Error(String(value)),
  noopLogger: loggerMock,
}));

vi.mock("../../internal/host-rpc", async () => {
  const actual = await vi.importActual<
    typeof import("../../internal/host-rpc")
  >("../../internal/host-rpc");
  return {
    ...actual,
    callHostRpc: vi.fn(),
    callHostRpcAtEndpoint: vi.fn(),
    resolveEndpoint: vi.fn(),
  };
});

const rpcMock = vi.mocked(callHostRpc);
const pinnedRpcMock = vi.mocked(callHostRpcAtEndpoint);
const resolveEndpointMock = vi.mocked(resolveEndpoint);

function makeCtx(): CommandContext {
  const runtime: RuntimeContext = {
    json: false,
    quiet: false,
    noProgress: false,
    noBootstrap: false,
    nonInteractive: false,
    environment: "production",
    logger: noopLogger,
  };
  return {
    runtime,
    output: {
      progress: vi.fn(),
      human: vi.fn(),
      humanRequired: vi.fn(),
      emitResult: vi.fn(),
      emitError: vi.fn(),
    },
    progress: vi.fn(),
  };
}

function receiver(overrides: Record<string, unknown>): Record<string, unknown> {
  return {
    id: "receiver-1",
    parentId: null,
    hostId: "host-1",
    isLocal: true,
    surface: "tui",
    harnessId: "claude",
    isSelf: false,
    title: null,
    capabilities: { readTranscript: true, sendMessage: true },
    active: false,
    folderPaths: [],
    isWorktree: false,
    ...overrides,
  };
}

function session(overrides: Record<string, unknown>): Record<string, unknown> {
  return {
    sessionId: "receiver-1",
    scope: { kind: "epic", epicId: "epic-1" },
    sessionKind: "terminal-agent",
    cwd: "/repo",
    shellCommand: "claude",
    shellArgs: [],
    cols: 80,
    rows: 24,
    status: "running",
    exitCode: null,
    createdAt: 1,
    title: null,
    ...overrides,
  };
}

function options(overrides: Record<string, unknown>) {
  return {
    epicId: "epic-1",
    senderAgentId: "sender-1",
    to: "receiver-1",
    message: "Wake up",
    expectReply: false,
    responseId: null,
    ensureTuiRunning: false,
    viaTui: false,
    tuiModel: null,
    tuiReasoningEffort: null,
    tuiAgentMode: null,
    tuiProfile: null,
    tuiTerminalAgentArgs: null,
    tuiHarnessSessionId: null,
    ...overrides,
  };
}

const recoveryOptions = {
  ensureTuiRunning: true,
  tuiModel: "opus[1m]",
  tuiAgentMode: "regular",
  tuiProfile: "ambient",
};

function queueRecovery(sessions: ReadonlyArray<Record<string, unknown>>): void {
  let currentSessions = sessions;
  resolveEndpointMock.mockResolvedValue({
    hostId: "host-1",
    websocketUrl: "ws://127.0.0.1:1/rpc",
  });
  pinnedRpcMock.mockImplementation(async (method) => {
    if (method === "agent.list")
      return {
        caller: { agentId: "sender-1", canSendMessages: true },
        scope: "user",
        agents: [receiver({})],
      };
    if (method === "terminal.list") {
      return { sessions: currentSessions, homeCwd: null };
    }
    if (method === "agent.tui.prepareLaunch")
      return {
        harnessId: "claude",
        harnessSessionId: "hs-1",
        terminalShellCommand: "claude",
        terminalShellArgs: ["--model", "opus[1m]"],
        hostId: "host-1",
        workingDirectory: "/repo",
        workspaceFolders: ["/repo"],
        worktreeBusyPaths: [],
      };
    if (method === "terminal.create") {
      const created = session({});
      currentSessions = [created];
      return { session: created };
    }
    if (method === "agent.sendMessage") return { responseId: null };
    if (method === "terminal.kill") {
      currentSessions = [];
      return { killed: true };
    }
    throw new Error(`Unexpected RPC ${method}`);
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  let now = 0;
  vi.spyOn(Date, "now").mockImplementation(() => {
    now += 500;
    return now;
  });
  const timerHandle = setTimeout(() => undefined, 0);
  clearTimeout(timerHandle);
  vi.spyOn(global, "setTimeout").mockImplementation((callback) => {
    callback();
    return timerHandle;
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("buildAgentSendCommand", () => {
  it("rejects direct TUI mode without recovery before any RPC", async () => {
    await expect(
      buildAgentSendCommand(options({ viaTui: true }))(makeCtx()),
    ).rejects.toMatchObject({ code: CLI_ERROR_CODES.INVALID_ARGUMENT });
    expect(rpcMock).not.toHaveBeenCalled();
    expect(pinnedRpcMock).not.toHaveBeenCalled();
  });

  it("rejects A2A reply options in direct TUI mode", async () => {
    await expect(
      buildAgentSendCommand(
        options({ ...recoveryOptions, viaTui: true, expectReply: true }),
      )(makeCtx()),
    ).rejects.toMatchObject({ code: CLI_ERROR_CODES.INVALID_ARGUMENT });
  });

  it("rejects invalid direct input before any RPC", async () => {
    await expect(
      buildAgentSendCommand(
        options({ ...recoveryOptions, viaTui: true, message: "bad\u0000" }),
      )(makeCtx()),
    ).rejects.toMatchObject({ code: CLI_ERROR_CODES.INVALID_ARGUMENT });
    expect(pinnedRpcMock).not.toHaveBeenCalled();
  });

  it("rejects direct input to an active receiver before terminal mutation", async () => {
    const endpoint = { hostId: "host-1", websocketUrl: "ws://127.0.0.1:1/rpc" };
    resolveEndpointMock.mockResolvedValue(endpoint);
    pinnedRpcMock.mockResolvedValue({
      caller: { agentId: "sender-1", canSendMessages: true },
      scope: "user",
      agents: [receiver({ active: true })],
    });
    await expect(
      buildAgentSendCommand(options({ ...recoveryOptions, viaTui: true }))(
        makeCtx(),
      ),
    ).rejects.toMatchObject({ code: CLI_ERROR_CODES.INVALID_ARGUMENT });
    expect(pinnedRpcMock.mock.calls.map(([method]) => method)).toEqual([
      "agent.list",
    ]);
  });

  it("encodes only normalized bracketed paste without submitting it", () => {
    expect(encodeTuiPaste("one\r\ntwo\tthree")).toBe(
      "\u001b[200~one\ntwo\tthree\u001b[201~",
    );
  });

  it("allows ordinary Unicode direct input", () => {
    expect(encodeTuiPaste("Bonjour 👋")).toContain("Bonjour 👋");
  });

  it("runs direct-stream state exactly once and ignores wrong acks", () => {
    const sent: Array<{ actionId: string; data: string }> = [];
    const closed = vi.fn();
    const succeed = vi.fn();
    const fail = vi.fn();
    const state = createDirectTuiDeliveryState({
      sessionId: "s",
      pasteActionId: "paste",
      enterActionId: "enter",
      paste: "p",
      send: (actionId, data) => sent.push({ actionId, data }),
      close: closed,
      succeed,
      fail,
    });
    state.onSnapshot({
      sessionId: "s",
      session: { status: "running", activeProcessName: "claude.exe" },
    });
    state.onSnapshot({
      sessionId: "s",
      session: { status: "running", activeProcessName: "claude.exe" },
    });
    state.onActionAck({
      sessionId: "wrong",
      clientActionId: "paste",
      action: "write",
      status: "accepted",
    });
    state.onActionAck({
      sessionId: "s",
      clientActionId: "wrong",
      action: "write",
      status: "accepted",
    });
    expect(sent).toEqual([{ actionId: "paste", data: "p" }]);
    expect(succeed).not.toHaveBeenCalled();
    state.onActionAck({
      sessionId: "s",
      clientActionId: "paste",
      action: "write",
      status: "accepted",
    });
    expect(sent).toEqual([
      { actionId: "paste", data: "p" },
      { actionId: "enter", data: "\r" },
    ]);
    expect(succeed).not.toHaveBeenCalled();
    state.onActionAck({
      sessionId: "s",
      clientActionId: "enter",
      action: "write",
      status: "accepted",
    });
    expect(succeed).toHaveBeenCalledOnce();
    expect(closed).toHaveBeenCalledOnce();
  });

  it.each([
    "Claude.exe",
    " CLAUDE ",
    "C:\\Program Files\\Claude\\claude.exe",
    "/usr/local/bin/claude",
  ])("accepts a normalized Claude process name: %s", (activeProcessName) => {
    const send = vi.fn();
    const succeed = vi.fn();
    const state = createDirectTuiDeliveryState({
      sessionId: "s",
      pasteActionId: "paste",
      enterActionId: "enter",
      paste: "p",
      send,
      close: vi.fn(),
      succeed,
      fail: vi.fn(),
    });
    state.onSnapshot({
      sessionId: "s",
      session: { status: "running", activeProcessName },
    });
    expect(send).toHaveBeenCalledOnce();
    state.onActionAck({
      sessionId: "s",
      clientActionId: "paste",
      action: "write",
      status: "accepted",
    });
    state.onActionAck({
      sessionId: "s",
      clientActionId: "enter",
      action: "write",
      status: "accepted",
    });
    expect(succeed).toHaveBeenCalledOnce();
  });

  it.each(["claude.cmd", "powershell.exe", "not-claude.exe", "", "   "])(
    "rejects a non-Claude process name: %s",
    (activeProcessName) => {
      const send = vi.fn();
      const fail = vi.fn();
      const state = createDirectTuiDeliveryState({
        sessionId: "s",
        pasteActionId: "paste",
        enterActionId: "enter",
        paste: "p",
        send,
        close: vi.fn(),
        succeed: vi.fn(),
        fail,
      });
      state.onSnapshot({
        sessionId: "s",
        session: { status: "running", activeProcessName },
      });
      expect(send).not.toHaveBeenCalled();
      expect(fail).toHaveBeenCalledOnce();
    },
  );

  it("allows an idle snapshot only for a previously verified Claude session", () => {
    const rejectedSend = vi.fn();
    const rejectedFail = vi.fn();
    createDirectTuiDeliveryState({
      sessionId: "s",
      pasteActionId: "paste",
      enterActionId: "enter",
      paste: "p",
      send: rejectedSend,
      close: vi.fn(),
      succeed: vi.fn(),
      fail: rejectedFail,
    }).onSnapshot({
      sessionId: "s",
      session: { status: "running", activeProcessName: null },
    });
    expect(rejectedSend).not.toHaveBeenCalled();
    expect(rejectedFail).toHaveBeenCalledOnce();

    const verifiedSend = vi.fn();
    const verifiedSucceed = vi.fn();
    const verified = createDirectTuiDeliveryState({
      sessionId: "s",
      pasteActionId: "paste",
      enterActionId: "enter",
      paste: "p",
      allowIdleClaudeSnapshot: true,
      send: verifiedSend,
      close: vi.fn(),
      succeed: verifiedSucceed,
      fail: vi.fn(),
    });
    verified.onSnapshot({
      sessionId: "s",
      session: { status: "running", activeProcessName: null },
    });
    expect(verifiedSend).toHaveBeenCalledOnce();
    verified.onActionAck({
      sessionId: "s",
      clientActionId: "paste",
      action: "write",
      status: "accepted",
    });
    verified.onActionAck({
      sessionId: "s",
      clientActionId: "enter",
      action: "write",
      status: "accepted",
    });
    expect(verifiedSucceed).toHaveBeenCalledOnce();
  });

  it.each([
    "rejected",
    "unknown-ack",
    "closed",
    "reconnecting",
    "timeout",
    "exit",
  ])("fails closed for direct-stream %s", (kind) => {
    const fail = vi.fn();
    const state = createDirectTuiDeliveryState({
      sessionId: "s",
      pasteActionId: "paste",
      enterActionId: "enter",
      paste: "p",
      send: vi.fn(),
      close: vi.fn(),
      succeed: vi.fn(),
      fail,
    });
    state.onSnapshot({
      sessionId: "s",
      session: { status: "running", activeProcessName: "claude" },
    });
    if (kind === "rejected" || kind === "unknown-ack")
      state.onActionAck({
        sessionId: "s",
        clientActionId: "paste",
        action: "write",
        status: kind === "rejected" ? "rejected" : "future-status",
      });
    else if (kind === "timeout") state.onTimeout();
    else if (kind === "exit") state.onExit();
    else state.onStatus(kind);
    expect(fail).toHaveBeenCalledOnce();
    expect(fail.mock.calls[0]?.[0]).toMatchObject({
      code:
        kind === "rejected"
          ? CLI_ERROR_CODES.HOST_UNSUPPORTED
          : CLI_ERROR_CODES.TUI_INPUT_AMBIGUOUS,
    });
  });

  it("keeps pre-write failures distinguishable from ambiguous input", () => {
    const fail = vi.fn();
    const state = createDirectTuiDeliveryState({
      sessionId: "s",
      pasteActionId: "paste",
      enterActionId: "enter",
      paste: "p",
      send: vi.fn(),
      close: vi.fn(),
      succeed: vi.fn(),
      fail,
    });
    state.onTimeout();
    expect(fail.mock.calls[0]?.[0]).toMatchObject({
      code: CLI_ERROR_CODES.HOST_NOT_RUNNING,
    });
  });

  it("treats a rejected submit as ambiguous after paste acceptance", () => {
    const fail = vi.fn();
    const state = createDirectTuiDeliveryState({
      sessionId: "s",
      pasteActionId: "paste",
      enterActionId: "enter",
      paste: "p",
      send: vi.fn(),
      close: vi.fn(),
      succeed: vi.fn(),
      fail,
    });
    state.onSnapshot({
      sessionId: "s",
      session: { status: "running", activeProcessName: "claude" },
    });
    state.onActionAck({
      sessionId: "s",
      clientActionId: "paste",
      action: "write",
      status: "accepted",
    });
    state.onActionAck({
      sessionId: "s",
      clientActionId: "enter",
      action: "write",
      status: "rejected",
    });
    expect(fail.mock.calls[0]?.[0]).toMatchObject({
      code: CLI_ERROR_CODES.TUI_INPUT_AMBIGUOUS,
    });
  });

  it.each(["bad\u001b[31m", "bad\u0000", "bad\u007f"])(
    "rejects terminal control characters from direct input",
    (message) => {
      expect(() => encodeTuiPaste(message)).toThrow(CliError);
    },
  );

  it.each([
    "/clear",
    "  !whoami",
    "\n/help",
    "ordinary prompt\n/clear",
    "ordinary prompt\n  !whoami",
    "   ",
  ])(
    "rejects command-like or blank direct input before recovery: %s",
    (message) => {
      expect(() => encodeTuiPaste(message)).toThrow(CliError);
    },
  );

  it("keeps legacy send to one RPC with exact output and data", async () => {
    rpcMock.mockResolvedValue({ responseId: "reply-1" });
    const result = await buildAgentSendCommand(options({}))(makeCtx());
    expect(rpcMock).toHaveBeenCalledTimes(1);
    expect(rpcMock).toHaveBeenCalledWith("agent.sendMessage", {
      senderAgentId: "sender-1",
      epicId: "epic-1",
      receiverAgentId: "receiver-1",
      prompt: "Wake up",
      responseId: null,
      expectReply: false,
    });
    expect(result).toEqual({
      data: { responseId: "reply-1" },
      human: "sent to receiver-1 (responseId: reply-1)",
      exitCode: 0,
    });
  });

  it("ensure leaves a running target TUI alone before sending", async () => {
    queueRecovery([session({})]);
    const result = await buildAgentSendCommand(options(recoveryOptions))(
      makeCtx(),
    );
    expect(pinnedRpcMock.mock.calls.map(([method]) => method)).toContain(
      "agent.sendMessage",
    );
    expect(result.data).toEqual({ responseId: null });
  });

  it("ensure starts an absent target TUI with the explicit model and no print args", async () => {
    queueRecovery([]);
    await buildAgentSendCommand(options(recoveryOptions))(makeCtx());
    expect(pinnedRpcMock.mock.calls.map(([method]) => method)).toEqual(
      expect.arrayContaining([
        "agent.list",
        "terminal.list",
        "agent.tui.prepareLaunch",
        "terminal.create",
        "agent.sendMessage",
      ]),
    );
    expect(pinnedRpcMock).toHaveBeenCalledWith(
      "agent.tui.prepareLaunch",
      expect.objectContaining({
        harnessId: "claude",
        epicId: "epic-1",
        model: "opus[1m]",
        agentMode: "regular",
        tuiAgentId: "receiver-1",
        harnessSessionId: null,
        terminalAgentArgs: null,
        forkSourceHarnessSessionId: null,
        profileId: null,
      }),
      expect.anything(),
    );
    expect(pinnedRpcMock).toHaveBeenCalledWith(
      "terminal.create",
      expect.objectContaining({
        sessionKind: "terminal-agent",
        tuiHarnessId: "claude",
        desiredSessionId: "receiver-1",
        cols: 80,
        rows: 24,
        shellArgs: ["--model", "opus[1m]"],
      }),
      expect.anything(),
    );
  });

  it("ensure evicts an exited target before launch", async () => {
    queueRecovery([session({ status: "exited", exitCode: 1 })]);
    await buildAgentSendCommand(options(recoveryOptions))(makeCtx());
    expect(pinnedRpcMock.mock.calls.map(([method]) => method)).toEqual(
      expect.arrayContaining([
        "terminal.kill",
        "agent.tui.prepareLaunch",
        "terminal.create",
        "agent.sendMessage",
      ]),
    );
  });

  it("requires a TUI model before any RPC", async () => {
    await expect(
      buildAgentSendCommand(options({ ensureTuiRunning: true }))(makeCtx()),
    ).rejects.toMatchObject({ code: CLI_ERROR_CODES.INVALID_ARGUMENT });
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it.each([
    [
      "missing mode",
      { ensureTuiRunning: true, tuiModel: "opus[1m]", tuiProfile: "ambient" },
    ],
    ["invalid mode", { ...recoveryOptions, tuiAgentMode: "turbo" }],
    [
      "missing profile",
      { ensureTuiRunning: true, tuiModel: "opus[1m]", tuiAgentMode: "regular" },
    ],
    ["invalid profile", { ...recoveryOptions, tuiProfile: "  " }],
  ])(
    "rejects %s recovery identity before any RPC",
    async (_label, overrides) => {
      await expect(
        buildAgentSendCommand(options(overrides))(makeCtx()),
      ).rejects.toMatchObject({ code: CLI_ERROR_CODES.INVALID_ARGUMENT });
      expect(rpcMock).not.toHaveBeenCalled();
    },
  );

  it("maps a managed profile and explicit upstream session into prepareLaunch", async () => {
    queueRecovery([]);
    await buildAgentSendCommand(
      options({
        ...recoveryOptions,
        tuiProfile: " prof-managed ",
        tuiHarnessSessionId: "claude-session-1",
      }),
    )(makeCtx());
    expect(pinnedRpcMock).toHaveBeenCalledWith(
      "agent.tui.prepareLaunch",
      expect.objectContaining({
        profileId: "prof-managed",
        harnessSessionId: "claude-session-1",
      }),
      expect.anything(),
    );
  });

  it.each([
    { tuiModel: "opus[1m]" },
    { tuiReasoningEffort: "high" },
    { tuiAgentMode: "regular" },
    { tuiProfile: "ambient" },
    { tuiTerminalAgentArgs: "--verbose" },
    { tuiHarnessSessionId: "claude-session-1" },
  ])(
    "rejects recovery-only options without recovery before any RPC",
    async (overrides) => {
      await expect(
        buildAgentSendCommand(options(overrides))(makeCtx()),
      ).rejects.toMatchObject({ code: CLI_ERROR_CODES.INVALID_ARGUMENT });
      expect(rpcMock).not.toHaveBeenCalled();
    },
  );

  it("fails closed when the listed caller cannot send messages", async () => {
    pinnedRpcMock.mockResolvedValue({
      caller: { agentId: "sender-1", canSendMessages: false },
      scope: "user",
      agents: [receiver({})],
    });
    await expect(
      buildAgentSendCommand(options(recoveryOptions))(makeCtx()),
    ).rejects.toMatchObject({ code: CLI_ERROR_CODES.FORBIDDEN });
    expect(pinnedRpcMock.mock.calls.map(([method]) => method)).toEqual([
      "agent.list",
    ]);
  });

  it.each([
    receiver({ isLocal: false }),
    receiver({ surface: "gui" }),
    receiver({ harnessId: "codex" }),
    receiver({ capabilities: { readTranscript: true, sendMessage: false } }),
    null,
  ])("fails closed for an invalid receiver", async (target) => {
    pinnedRpcMock.mockResolvedValue({
      caller: { agentId: "sender-1", canSendMessages: true },
      scope: "user",
      agents: target === null ? [] : [target],
    });
    await expect(
      buildAgentSendCommand(options(recoveryOptions))(makeCtx()),
    ).rejects.toBeInstanceOf(CliError);
    expect(pinnedRpcMock.mock.calls.map(([method]) => method)).toEqual([
      "agent.list",
    ]);
  });

  it.each([
    [
      "blank prepared command",
      { terminalShellCommand: "  " },
      ["agent.list", "terminal.list", "agent.tui.prepareLaunch"],
    ],
    [
      "null prepared args",
      { terminalShellArgs: null },
      ["agent.list", "terminal.list", "agent.tui.prepareLaunch"],
    ],
    [
      "create id mismatch",
      null,
      [
        "agent.list",
        "terminal.list",
        "agent.tui.prepareLaunch",
        "terminal.create",
      ],
    ],
    [
      "create status mismatch",
      null,
      [
        "agent.list",
        "terminal.list",
        "agent.tui.prepareLaunch",
        "terminal.create",
      ],
    ],
  ])("stops before send on %s", async (label, preparation, expectedMethods) => {
    queueRecovery([]);
    if (preparation !== null)
      pinnedRpcMock.mockImplementation(async (method) =>
        method === "agent.tui.prepareLaunch"
          ? {
              harnessId: "claude",
              harnessSessionId: "hs-1",
              terminalShellCommand: "claude",
              terminalShellArgs: [],
              hostId: "host-1",
              workingDirectory: "/repo",
              workspaceFolders: [],
              worktreeBusyPaths: [],
              ...preparation,
            }
          : method === "agent.list"
            ? {
                caller: { agentId: "sender-1", canSendMessages: true },
                scope: "user",
                agents: [receiver({})],
              }
            : method === "terminal.list"
              ? { sessions: [], homeCwd: null }
              : method === "agent.sendMessage"
                ? { responseId: null }
                : { session: session({}) },
      );
    if (label === "create id mismatch")
      pinnedRpcMock.mockImplementation(async (method) =>
        method === "terminal.create"
          ? { session: session({ sessionId: "other" }) }
          : method === "agent.list"
            ? {
                caller: { agentId: "sender-1", canSendMessages: true },
                scope: "user",
                agents: [receiver({})],
              }
            : method === "terminal.list"
              ? { sessions: [], homeCwd: null }
              : method === "agent.tui.prepareLaunch"
                ? {
                    harnessId: "claude",
                    harnessSessionId: "hs-1",
                    terminalShellCommand: "claude",
                    terminalShellArgs: [],
                    hostId: "host-1",
                    workingDirectory: "/repo",
                    workspaceFolders: [],
                    worktreeBusyPaths: [],
                  }
                : { responseId: null },
      );
    if (label === "create status mismatch")
      pinnedRpcMock.mockImplementation(async (method) =>
        method === "terminal.create"
          ? { session: session({ status: "exited", exitCode: 1 }) }
          : method === "agent.list"
            ? {
                caller: { agentId: "sender-1", canSendMessages: true },
                scope: "user",
                agents: [receiver({})],
              }
            : method === "terminal.list"
              ? { sessions: [], homeCwd: null }
              : method === "agent.tui.prepareLaunch"
                ? {
                    harnessId: "claude",
                    harnessSessionId: "hs-1",
                    terminalShellCommand: "claude",
                    terminalShellArgs: [],
                    hostId: "host-1",
                    workingDirectory: "/repo",
                    workspaceFolders: [],
                    worktreeBusyPaths: [],
                  }
                : { responseId: null },
      );
    await expect(
      buildAgentSendCommand(options(recoveryOptions))(makeCtx()),
    ).rejects.toBeInstanceOf(CliError);
    expect(pinnedRpcMock.mock.calls.map(([method]) => method)).toEqual(
      expectedMethods,
    );
  });

  it("waits for kill eviction before creating and for stable running before send", async () => {
    queueRecovery([session({ status: "exited", exitCode: 1 })]);
    await buildAgentSendCommand(options(recoveryOptions))(makeCtx());
    const methods = pinnedRpcMock.mock.calls.map(([method]) => method);
    const killIndex = methods.indexOf("terminal.kill");
    expect(methods.indexOf("terminal.list", killIndex + 1)).toBeGreaterThan(
      killIndex,
    );
    expect(
      methods.filter((method) => method === "terminal.list").length,
    ).toBeGreaterThan(10);
    expect(methods.lastIndexOf("terminal.list")).toBeLessThan(
      methods.indexOf("agent.sendMessage"),
    );
  });

  it("bounds kill-to-absence convergence and never sends on eviction timeout", async () => {
    const endpoint = {
      hostId: "host-1",
      websocketUrl: "ws://127.0.0.1:1/rpc",
    };
    resolveEndpointMock.mockResolvedValue(endpoint);
    pinnedRpcMock.mockImplementation(async (method) => {
      if (method === "agent.list")
        return {
          caller: { agentId: "sender-1", canSendMessages: true },
          scope: "user",
          agents: [receiver({})],
        };
      if (method === "terminal.list")
        return {
          sessions: [session({ status: "exited", exitCode: 1 })],
          homeCwd: null,
        };
      if (method === "terminal.kill") return { killed: true };
      throw new Error(`Unexpected RPC ${method}`);
    });
    await expect(
      buildAgentSendCommand(options(recoveryOptions))(makeCtx()),
    ).rejects.toMatchObject({
      message: expect.stringContaining("no message was sent"),
    });
    expect(pinnedRpcMock.mock.calls.map(([method]) => method)).not.toContain(
      "agent.sendMessage",
    );
  });

  it("converges when published endpoint changes while the old terminal list still succeeds", async () => {
    const first = { hostId: "host-1", websocketUrl: "ws://127.0.0.1:1/rpc" };
    const second = { hostId: "host-2", websocketUrl: "ws://127.0.0.1:2/rpc" };
    resolveEndpointMock.mockResolvedValueOnce(first).mockResolvedValue(second);
    pinnedRpcMock.mockImplementation(async (method) => {
      if (method === "agent.list")
        return {
          caller: { agentId: "sender-1", canSendMessages: true },
          scope: "user",
          agents: [receiver({})],
        };
      if (method === "terminal.list")
        return { sessions: [session({})], homeCwd: null };
      if (method === "agent.sendMessage") return { responseId: null };
      throw new Error(`Unexpected RPC ${method}`);
    });
    await buildAgentSendCommand(options(recoveryOptions))(makeCtx());
    expect(
      pinnedRpcMock.mock.calls.filter(([method]) => method === "agent.list"),
    ).toHaveLength(2);
    expect(
      pinnedRpcMock.mock.calls.find(
        ([method]) => method === "agent.sendMessage",
      )?.[2],
    ).toEqual(second);
  });

  it("converges once onto a replacement Host without an unnecessary kill", async () => {
    const first = { hostId: "host-1", websocketUrl: "ws://127.0.0.1:1/rpc" };
    const second = { hostId: "host-2", websocketUrl: "ws://127.0.0.1:2/rpc" };
    let created = false;
    resolveEndpointMock.mockResolvedValueOnce(first).mockResolvedValue(second);
    pinnedRpcMock.mockImplementation(async (method, _params, endpoint) => {
      if (endpoint.hostId === "host-1" && method === "terminal.list")
        throw new Error("rolled");
      if (method === "agent.list")
        return {
          caller: { agentId: "sender-1", canSendMessages: true },
          scope: "user",
          agents: [receiver({})],
        };
      if (method === "terminal.list")
        return { sessions: created ? [session({})] : [], homeCwd: null };
      if (method === "agent.tui.prepareLaunch")
        return {
          harnessId: "claude",
          harnessSessionId: "hs-1",
          terminalShellCommand: "claude",
          terminalShellArgs: [],
          hostId: endpoint.hostId,
          workingDirectory: "/repo",
          workspaceFolders: [],
          worktreeBusyPaths: [],
        };
      if (method === "terminal.create") {
        created = true;
        return { session: session({}) };
      }
      if (method === "agent.sendMessage") return { responseId: null };
      throw new Error(`Unexpected RPC ${method}`);
    });
    await buildAgentSendCommand(options(recoveryOptions))(makeCtx());
    expect(
      pinnedRpcMock.mock.calls.filter(([method]) => method === "terminal.kill"),
    ).toHaveLength(0);
    expect(
      pinnedRpcMock.mock.calls.find(
        ([method]) => method === "agent.sendMessage",
      )?.[2],
    ).toEqual(second);
  });

  it("adopts C when transitional B is published but unavailable during preflight", async () => {
    const a = { hostId: "host-a", websocketUrl: "ws://127.0.0.1:1/rpc" };
    const b = { hostId: "host-b", websocketUrl: "ws://127.0.0.1:2/rpc" };
    const c = { hostId: "host-c", websocketUrl: "ws://127.0.0.1:3/rpc" };
    let created = false;
    resolveEndpointMock
      .mockResolvedValueOnce(a)
      .mockResolvedValueOnce(b)
      .mockRejectedValueOnce(
        cliError({
          code: CLI_ERROR_CODES.HOST_NOT_RUNNING,
          message: "metadata not published",
          details: null,
          exitCode: 1,
        }),
      )
      .mockResolvedValue(c);
    pinnedRpcMock.mockImplementation(async (method, _params, endpoint) => {
      if (endpoint.hostId === "host-a" && method === "terminal.list")
        throw new Error("rolled");
      if (endpoint.hostId === "host-b" && method === "agent.list")
        throw cliError({
          code: CLI_ERROR_CODES.HOST_NOT_RUNNING,
          message: "not ready",
          details: null,
          exitCode: 1,
        });
      if (method === "agent.list")
        return {
          caller: { agentId: "sender-1", canSendMessages: true },
          scope: "user",
          agents: [receiver({})],
        };
      if (method === "terminal.list")
        return { sessions: created ? [session({})] : [], homeCwd: null };
      if (method === "agent.tui.prepareLaunch")
        return {
          harnessId: "claude",
          harnessSessionId: "hs-1",
          terminalShellCommand: "claude",
          terminalShellArgs: [],
          hostId: endpoint.hostId,
          workingDirectory: "/repo",
          workspaceFolders: [],
          worktreeBusyPaths: [],
        };
      if (method === "terminal.create") {
        created = true;
        return { session: session({}) };
      }
      if (method === "agent.sendMessage") return { responseId: null };
      throw new Error(`Unexpected RPC ${method}`);
    });
    await buildAgentSendCommand(options(recoveryOptions))(makeCtx());
    expect(
      pinnedRpcMock.mock.calls.filter(
        ([method]) => method === "agent.sendMessage",
      ),
    ).toHaveLength(1);
    expect(
      pinnedRpcMock.mock.calls.find(
        ([method]) => method === "agent.sendMessage",
      )?.[2],
    ).toEqual(c);
  });

  it("fails without sending after a second Host roll", async () => {
    const first = { hostId: "host-1", websocketUrl: "ws://127.0.0.1:1/rpc" };
    const second = { hostId: "host-2", websocketUrl: "ws://127.0.0.1:2/rpc" };
    resolveEndpointMock.mockResolvedValueOnce(first).mockResolvedValue(second);
    pinnedRpcMock.mockImplementation(async (method) => {
      if (method === "agent.list")
        return {
          caller: { agentId: "sender-1", canSendMessages: true },
          scope: "user",
          agents: [receiver({})],
        };
      if (method === "terminal.list") throw new Error("rolled");
      throw new Error(`Unexpected RPC ${method}`);
    });
    await expect(
      buildAgentSendCommand(options(recoveryOptions))(makeCtx()),
    ).rejects.toMatchObject({
      message: expect.stringContaining("no message was sent"),
    });
    expect(pinnedRpcMock.mock.calls.map(([method]) => method)).not.toContain(
      "agent.sendMessage",
    );
  });

  it("rechecks replacement authorization before terminal mutation", async () => {
    const first = { hostId: "host-1", websocketUrl: "ws://127.0.0.1:1/rpc" };
    const second = { hostId: "host-2", websocketUrl: "ws://127.0.0.1:2/rpc" };
    resolveEndpointMock.mockResolvedValueOnce(first).mockResolvedValue(second);
    pinnedRpcMock.mockImplementation(async (method, _params, endpoint) => {
      if (endpoint.hostId === "host-1" && method === "terminal.list")
        throw new Error("rolled");
      if (method === "agent.list")
        return {
          caller: {
            agentId: "sender-1",
            canSendMessages: endpoint.hostId !== "host-2",
          },
          scope: "user",
          agents: [receiver({})],
        };
      throw new Error(`Unexpected RPC ${method}`);
    });
    await expect(
      buildAgentSendCommand(options(recoveryOptions))(makeCtx()),
    ).rejects.toMatchObject({ code: CLI_ERROR_CODES.FORBIDDEN });
    expect(
      pinnedRpcMock.mock.calls
        .filter(([_method, _params, endpoint]) => endpoint.hostId === "host-2")
        .map(([method]) => method),
    ).toEqual(["agent.list"]);
  });

  it("fails immediately before adopting a third replacement endpoint", async () => {
    const a = { hostId: "host-a", websocketUrl: "ws://127.0.0.1:1/rpc" };
    const b = { hostId: "host-b", websocketUrl: "ws://127.0.0.1:2/rpc" };
    const c = { hostId: "host-c", websocketUrl: "ws://127.0.0.1:3/rpc" };
    const d = { hostId: "host-d", websocketUrl: "ws://127.0.0.1:4/rpc" };
    resolveEndpointMock
      .mockResolvedValueOnce(a)
      .mockResolvedValueOnce(b)
      .mockResolvedValueOnce(c)
      .mockResolvedValue(d);
    pinnedRpcMock.mockImplementation(async (method, _params, endpoint) => {
      if (endpoint.hostId === "host-a" && method === "terminal.list") {
        throw new Error("rolled");
      }
      if (method === "agent.list") {
        if (endpoint.hostId === "host-b" || endpoint.hostId === "host-c") {
          throw cliError({
            code: CLI_ERROR_CODES.HOST_NOT_RUNNING,
            message: "transitional host unavailable",
            details: null,
            exitCode: 1,
          });
        }
        return {
          caller: { agentId: "sender-1", canSendMessages: true },
          scope: "user",
          agents: [receiver({})],
        };
      }
      throw new Error(`Unexpected RPC ${method}`);
    });
    await expect(
      buildAgentSendCommand(options(recoveryOptions))(makeCtx()),
    ).rejects.toMatchObject({
      message: expect.stringContaining("no message was sent"),
    });
    expect(
      pinnedRpcMock.mock.calls.filter(
        ([_method, _params, endpoint]) => endpoint.hostId === "host-d",
      ),
    ).toHaveLength(0);
    expect(pinnedRpcMock.mock.calls.map(([method]) => method)).not.toContain(
      "agent.sendMessage",
    );
  });

  it("accepts killed false after an exited session is proven absent", async () => {
    const endpoint = { hostId: "host-1", websocketUrl: "ws://127.0.0.1:1/rpc" };
    let terminalState: "exited" | "absent" | "running" = "exited";
    resolveEndpointMock.mockResolvedValue(endpoint);
    pinnedRpcMock.mockImplementation(async (method) => {
      if (method === "agent.list")
        return {
          caller: { agentId: "sender-1", canSendMessages: true },
          scope: "user",
          agents: [receiver({})],
        };
      if (method === "terminal.list") {
        const sessions =
          terminalState === "exited"
            ? [session({ status: "exited", exitCode: 1 })]
            : terminalState === "running"
              ? [session({})]
              : [];
        return { sessions, homeCwd: null };
      }
      if (method === "terminal.kill") {
        terminalState = "absent";
        return { killed: false };
      }
      if (method === "agent.tui.prepareLaunch")
        return {
          harnessId: "claude",
          harnessSessionId: "hs",
          terminalShellCommand: "claude",
          terminalShellArgs: [],
          hostId: "host-1",
          workingDirectory: "/repo",
          workspaceFolders: [],
          worktreeBusyPaths: [],
        };
      if (method === "terminal.create") {
        terminalState = "running";
        return { session: session({}) };
      }
      if (method === "agent.sendMessage") return { responseId: null };
      throw new Error(`Unexpected RPC ${method}`);
    });
    await buildAgentSendCommand(options(recoveryOptions))(makeCtx());
    expect(
      pinnedRpcMock.mock.calls.filter(([method]) => method === "terminal.kill"),
    ).toHaveLength(1);
    expect(
      pinnedRpcMock.mock.calls.filter(
        ([method]) => method === "terminal.create",
      ),
    ).toHaveLength(1);
    expect(
      pinnedRpcMock.mock.calls.filter(
        ([method]) => method === "agent.sendMessage",
      ),
    ).toHaveLength(1);
  });

  it("registers the recovery flags on agent send", () => {
    const agent = buildProgram().commands.find(
      (command) => command.name() === "agent",
    );
    const send = agent?.commands.find((command) => command.name() === "send");
    const flags = send?.options.map((option) => option.long);
    expect(flags).toEqual(
      expect.arrayContaining([
        "--ensure-tui-running",
        "--via-tui",
        "--tui-model",
        "--tui-agent-mode",
        "--tui-profile",
        "--tui-harness-session-id",
        "--tui-reasoning-effort",
        "--tui-terminal-agent-args",
      ]),
    );
    expect(flags).not.toContain("--restart-tui");
  });
});
