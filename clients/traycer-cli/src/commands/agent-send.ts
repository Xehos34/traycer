import {
  listAgentsRequestSchema,
  listAgentsResponseSchema,
  sendAgentMessageRequestSchema,
  sendAgentMessageResponseSchema,
} from "@traycer/protocol/host/agent/shared";
import {
  prepareTuiLaunchRequestSchema,
  prepareTuiLaunchResponseSchema,
} from "@traycer/protocol/host/agent/tui/unary-schemas";
import {
  createTerminalRequestSchemaV20,
  createTerminalResponseSchemaV20,
  killTerminalRequestSchema,
  killTerminalResponseSchema,
  listTerminalsRequestSchemaV20,
  listTerminalsResponseSchemaV21,
} from "@traycer/protocol/host/terminal/unary-schemas";
import { hostStreamRpcRegistry } from "@traycer/protocol/host/registry";
import { MutableBearerLease } from "../../../shared/auth/bearer-source";
import { TerminalStreamClient } from "../../../shared/host-transport/terminal-stream-client";
import { DEFAULT_DIAL_TIMEOUT_MS } from "../../../shared/host-transport/transport-config";
import { createWhatwgStreamWebSocketFactory } from "../../../shared/host-transport/whatwg-stream-ws-factory";
import { WsStreamClient } from "../../../shared/host-transport/ws-stream-client";
import {
  callHostRpc,
  callHostRpcAtEndpoint,
  parseHostResponse,
  parseUserInput,
  resolveEndpoint,
  toAgentCliError,
} from "../internal/host-rpc";
import { resolveEpicId, resolveSenderAgentId } from "../internal/agent-context";
import { parseConcreteProfileSelection } from "../internal/profile-selection";
import { resolveHostAuth } from "../internal/host-auth";
import {
  cliError,
  CLI_ERROR_CODES,
  CliError,
  type CliErrorCode,
} from "../runner/errors";
import type { CommandFn } from "../runner/runner";
import type { HostTransportEndpoint } from "../../../shared/host-transport/host-messenger";

const RECOVERY_POLL_MS = 500;
const RECOVERY_STABILITY_MS = 5_000;
const RECOVERY_TRANSITION_MS = 5_000;
const RECOVERY_REPLACEMENT_MS = 30_000;
const RECOVERY_OVERALL_MS = 90_000;
const MAX_ENDPOINT_REPLACEMENTS = 2;
const MAX_LAUNCH_ATTEMPTS = 3;
const TUI_WRITE_ACK_TIMEOUT_MS = 10_000;
const TUI_ENTER_AFTER_PASTE_MS = 100;

export function encodeTuiPaste(message: string): string {
  const normalized = message.replace(/\r\n?/g, "\n");
  if (/[\x00-\x08\x0b-\x1f\x7f-\x9f]/.test(normalized)) {
    throw cliError({
      code: CLI_ERROR_CODES.INVALID_ARGUMENT,
      message:
        "traycer: --via-tui message contains terminal control characters.",
      details: null,
      exitCode: 1,
    });
  }
  const commandCandidate = normalized.trimStart();
  if (commandCandidate.length === 0) {
    throw cliError({
      code: CLI_ERROR_CODES.INVALID_ARGUMENT,
      message: "traycer: --via-tui message cannot be blank.",
      details: null,
      exitCode: 1,
    });
  }
  const containsCommandSigil = normalized.split("\n").some((line) => {
    const candidate = line.trimStart();
    return candidate.startsWith("/") || candidate.startsWith("!");
  });
  if (containsCommandSigil) {
    throw cliError({
      code: CLI_ERROR_CODES.INVALID_ARGUMENT,
      message:
        "traycer: --via-tui message cannot contain a line starting with a Claude command sigil ('/' or '!').",
      details: null,
      exitCode: 1,
    });
  }
  return `\u001b[200~${normalized}\u001b[201~`;
}

function directTuiError(message: string, code: CliErrorCode): CliError {
  return cliError({
    code,
    message,
    details: null,
    exitCode: 1,
  });
}

function isClaudeProcessName(value: string | null | undefined): boolean {
  if (typeof value !== "string") return false;
  const basename = value.trim().replaceAll("\\", "/").split("/").at(-1);
  return (
    basename?.toLowerCase() === "claude" ||
    basename?.toLowerCase() === "claude.exe"
  );
}

export function createDirectTuiDeliveryState(input: {
  readonly sessionId: string;
  readonly pasteActionId: string;
  readonly enterActionId: string;
  readonly paste: string;
  readonly allowIdleClaudeSnapshot?: boolean;
  readonly send: (clientActionId: string, data: string) => void;
  readonly close: () => void;
  readonly succeed: () => void;
  readonly fail: (error: CliError) => void;
}): {
  readonly onSnapshot: (frame: {
    sessionId: string;
    session: { status: string; activeProcessName?: string | null };
  }) => void;
  readonly onActionAck: (frame: {
    sessionId: string;
    clientActionId: string;
    action: string;
    status: string;
  }) => void;
  readonly onExit: () => void;
  readonly onStatus: (status: string) => void;
  readonly onTimeout: () => void;
} {
  let settled = false;
  let pasteAttempted = false;
  let enterAttempted = false;
  const finish = (error: CliError | null) => {
    if (settled) return;
    settled = true;
    input.close();
    if (error === null) input.succeed();
    else input.fail(error);
  };
  const fail = (message: string, code: CliErrorCode) =>
    finish(directTuiError(message, code));
  return {
    onSnapshot: (frame) => {
      if (pasteAttempted || settled) return;
      const name = frame.session.activeProcessName;
      const isVerifiedIdleClaude =
        name === null && input.allowIdleClaudeSnapshot === true;
      if (
        frame.sessionId !== input.sessionId ||
        frame.session.status !== "running" ||
        (!isVerifiedIdleClaude && !isClaudeProcessName(name))
      ) {
        fail(
          "traycer: --via-tui requires a running Claude terminal snapshot.",
          CLI_ERROR_CODES.HOST_NOT_RUNNING,
        );
        return;
      }
      pasteAttempted = true;
      input.send(input.pasteActionId, input.paste);
    },
    onActionAck: (frame) => {
      if (
        settled ||
        frame.sessionId !== input.sessionId ||
        frame.action !== "write"
      )
        return;
      if (
        frame.clientActionId === input.pasteActionId &&
        pasteAttempted &&
        !enterAttempted
      ) {
        if (frame.status !== "accepted") {
          const wasRejected = frame.status === "rejected";
          fail(
            wasRejected
              ? "traycer: Host rejected direct TUI paste input."
              : "traycer: Host returned an unknown acknowledgement after direct TUI paste input.",
            wasRejected
              ? CLI_ERROR_CODES.HOST_UNSUPPORTED
              : CLI_ERROR_CODES.TUI_INPUT_AMBIGUOUS,
          );
          return;
        }
        enterAttempted = true;
        input.send(input.enterActionId, "\r");
        return;
      }
      if (frame.clientActionId !== input.enterActionId || !enterAttempted)
        return;
      if (frame.status === "accepted") finish(null);
      else
        fail(
          "traycer: Host rejected direct TUI submit input.",
          CLI_ERROR_CODES.TUI_INPUT_AMBIGUOUS,
        );
    },
    onExit: () => {
      fail(
        "traycer: TUI exited before direct input was acknowledged.",
        pasteAttempted
          ? CLI_ERROR_CODES.TUI_INPUT_AMBIGUOUS
          : CLI_ERROR_CODES.HOST_NOT_RUNNING,
      );
    },
    onStatus: (status) => {
      if (status === "closed" || (pasteAttempted && status === "reconnecting"))
        fail(
          "traycer: direct TUI input acknowledgement was not received.",
          pasteAttempted
            ? CLI_ERROR_CODES.TUI_INPUT_AMBIGUOUS
            : CLI_ERROR_CODES.HOST_NOT_RUNNING,
        );
    },
    onTimeout: () => {
      fail(
        "traycer: direct TUI input acknowledgement timed out.",
        pasteAttempted
          ? CLI_ERROR_CODES.TUI_INPUT_AMBIGUOUS
          : CLI_ERROR_CODES.HOST_NOT_RUNNING,
      );
    },
  };
}

async function deliverViaTui(
  endpoint: HostTransportEndpoint,
  sessionId: string,
  paste: string,
  allowIdleClaudeSnapshot: boolean,
): Promise<void> {
  const auth = await resolveHostAuth();
  if (auth === null) {
    throw cliError({
      code: CLI_ERROR_CODES.AUTH_REJECTED,
      message: "traycer: not signed in.",
      details: null,
      exitCode: 1,
    });
  }
  const lease = new MutableBearerLease(auth.token, auth.userId);
  const client = new WsStreamClient({
    registry: hostStreamRpcRegistry,
    endpoint: () => endpoint,
    bearer: () => lease,
    auth: null,
    webSocketFactory: createWhatwgStreamWebSocketFactory(),
    dialTimeoutMs: DEFAULT_DIAL_TIMEOUT_MS,
    openAckTimeoutMs: TUI_WRITE_ACK_TIMEOUT_MS,
    pingIntervalMs: 25_000,
    pongTimeoutMs: 60_000,
    initialBackoffMs: 500,
    maxBackoffMs: 500,
  });
  try {
    await new Promise<void>((resolve, reject) => {
      let timer: NodeJS.Timeout | null = null;
      let enterTimer: NodeJS.Timeout | null = null;
      let stream: TerminalStreamClient | null = null;
      let settled = false;
      const close = () => {
        if (settled) return;
        settled = true;
        if (timer !== null) clearTimeout(timer);
        if (enterTimer !== null) clearTimeout(enterTimer);
        stream?.close();
      };
      const actionIdBase = crypto.randomUUID();
      const pasteActionId = `${actionIdBase}:paste`;
      const enterActionId = `${actionIdBase}:enter`;
      const state = createDirectTuiDeliveryState({
        sessionId,
        pasteActionId,
        enterActionId,
        paste,
        allowIdleClaudeSnapshot,
        send: (clientActionId, data) => {
          const dispatch = () =>
            stream?.sendAction({
              kind: "write",
              hasBinaryPayload: false,
              sessionId,
              clientActionId,
              data,
            });
          if (clientActionId === enterActionId) {
            enterTimer = setTimeout(dispatch, TUI_ENTER_AFTER_PASTE_MS);
          } else {
            dispatch();
          }
        },
        close,
        succeed: resolve,
        fail: reject,
      });
      timer = setTimeout(state.onTimeout, TUI_WRITE_ACK_TIMEOUT_MS);
      stream = new TerminalStreamClient({
        wsStreamClient: client,
        sessionId,
        cols: 80,
        rows: 24,
        callbacks: {
          onSnapshot: state.onSnapshot,
          onData: () => undefined,
          onResized: () => undefined,
          onExit: state.onExit,
          onActionAck: state.onActionAck,
          onSessionUpdated: () => undefined,
          onConnectionStatus: state.onStatus,
        },
      });
    });
  } finally {
    lease.rotate("");
  }
}

class EndpointChangedError extends Error {
  readonly replacement: HostTransportEndpoint;

  constructor(replacement: HostTransportEndpoint) {
    super("Host endpoint changed during TUI recovery.");
    this.replacement = replacement;
  }
}

function waitForRecoveryPoll(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, RECOVERY_POLL_MS);
  });
}

function recoveryDidNotSend(): CliError {
  return cliError({
    code: CLI_ERROR_CODES.HOST_NOT_RUNNING,
    message:
      "traycer: TUI recovery did not stabilize after a Host generation change or timeout; no message was sent.",
    details: null,
    exitCode: 1,
  });
}

function isSameEndpoint(
  left: HostTransportEndpoint,
  right: HostTransportEndpoint,
): boolean {
  return (
    left.hostId === right.hostId && left.websocketUrl === right.websocketUrl
  );
}

async function assertPinnedEndpoint(
  endpoint: HostTransportEndpoint,
): Promise<void> {
  const published = await resolveEndpoint();
  if (!isSameEndpoint(endpoint, published)) {
    throw new EndpointChangedError(published);
  }
}

/**
 * `traycer agent send` - hand a prompt to another agent
 * (`agent.sendMessage`).
 *
 *   - `--expect-reply` opens (or reuses) a thread keyed on the
 *     (sender, receiver) pair; the host returns a `responseId` the
 *     receiver echoes back on its final reply.
 *   - `--response-id <id>` on a send with `--expect-reply` omitted is
 *     the final reply that closes that thread; omit both for a
 *     one-shot, no-reply message.
 */
export function buildAgentSendCommand(opts: {
  readonly epicId: string | null;
  readonly senderAgentId: string | null;
  readonly to: string;
  readonly message: string;
  readonly expectReply: boolean;
  readonly responseId: string | null;
  readonly ensureTuiRunning: boolean;
  readonly tuiModel: string | null;
  readonly tuiReasoningEffort: string | null;
  readonly tuiAgentMode: string | null;
  readonly tuiProfile: string | null;
  readonly tuiTerminalAgentArgs: string | null;
  readonly tuiHarnessSessionId: string | null;
  readonly viaTui: boolean;
}): CommandFn {
  return async () => {
    const recoveryRequested = opts.ensureTuiRunning;
    const epicId = resolveEpicId(opts.epicId);
    const senderAgentId = resolveSenderAgentId(opts.senderAgentId);
    let recoveryPrefix = "";

    if (opts.viaTui && !recoveryRequested) {
      throw cliError({
        code: CLI_ERROR_CODES.INVALID_ARGUMENT,
        message: "traycer: --via-tui requires --ensure-tui-running.",
        details: null,
        exitCode: 1,
      });
    }
    if (opts.viaTui && (opts.expectReply || opts.responseId !== null)) {
      throw cliError({
        code: CLI_ERROR_CODES.INVALID_ARGUMENT,
        message:
          "traycer: --via-tui is incompatible with --expect-reply and --response-id.",
        details: null,
        exitCode: 1,
      });
    }
    const directTuiPaste = opts.viaTui ? encodeTuiPaste(opts.message) : null;

    const recoveryOnlyOptionProvided =
      opts.tuiModel !== null ||
      opts.tuiReasoningEffort !== null ||
      opts.tuiAgentMode !== null ||
      opts.tuiProfile !== null ||
      opts.tuiTerminalAgentArgs !== null ||
      opts.tuiHarnessSessionId !== null;
    if (!recoveryRequested && recoveryOnlyOptionProvided) {
      throw cliError({
        code: CLI_ERROR_CODES.INVALID_ARGUMENT,
        message: "traycer: TUI recovery options require --ensure-tui-running.",
        details: null,
        exitCode: 1,
      });
    }
    if (recoveryRequested) {
      if (
        opts.tuiModel === null ||
        opts.tuiModel.trim().length === 0 ||
        opts.tuiAgentMode === null ||
        opts.tuiProfile === null
      ) {
        throw cliError({
          code: CLI_ERROR_CODES.INVALID_ARGUMENT,
          message:
            "traycer: --tui-model, --tui-agent-mode, and --tui-profile are required with --ensure-tui-running.",
          details: null,
          exitCode: 1,
        });
      }
      if (opts.tuiAgentMode !== "regular" && opts.tuiAgentMode !== "epic") {
        throw cliError({
          code: CLI_ERROR_CODES.INVALID_ARGUMENT,
          message: "traycer: --tui-agent-mode must be 'regular' or 'epic'.",
          details: null,
          exitCode: 1,
        });
      }
      const profileSelection = parseConcreteProfileSelection(opts.tuiProfile);
      const profileId =
        profileSelection.kind === "ambient" ? null : profileSelection.profileId;
      const scope = { kind: "epic" as const, epicId };
      let endpoint = await resolveEndpoint();
      let launchAttempts = 0;
      let replacementCount = 0;
      let sendAttempted = false;
      let replacementPreflightPending = false;
      const recoveryDeadline = Date.now() + RECOVERY_OVERALL_MS;

      for (;;) {
        try {
          if (Date.now() >= recoveryDeadline) throw recoveryDidNotSend();
          const agents = parseHostResponse(
            listAgentsResponseSchema,
            await toAgentCliError(
              callHostRpcAtEndpoint(
                "agent.list",
                parseUserInput(listAgentsRequestSchema, {
                  epicId,
                  senderAgentId,
                  scope: "user",
                }),
                endpoint,
              ),
            ),
          );
          replacementPreflightPending = false;
          if (!agents.caller.canSendMessages) {
            throw cliError({
              code: CLI_ERROR_CODES.FORBIDDEN,
              message: "traycer: this sender cannot send messages in the epic.",
              details: null,
              exitCode: 1,
            });
          }
          const receiver = agents.agents.find((agent) => agent.id === opts.to);
          if (receiver === undefined) {
            throw cliError({
              code: CLI_ERROR_CODES.NOT_FOUND,
              message: `traycer: receiver agent '${opts.to}' was not found.`,
              details: null,
              exitCode: 1,
            });
          }
          if (!receiver.isLocal) {
            throw cliError({
              code: CLI_ERROR_CODES.AGENT_NOT_LOCAL,
              message: `traycer: receiver agent '${opts.to}' is not local to this host.`,
              details: null,
              exitCode: 1,
            });
          }
          if (
            receiver.surface !== "tui" ||
            receiver.harnessId !== "claude" ||
            !receiver.capabilities.sendMessage
          ) {
            throw cliError({
              code: CLI_ERROR_CODES.INVALID_ARGUMENT,
              message:
                "traycer: TUI recovery requires a local Claude TUI receiver that accepts messages.",
              details: null,
              exitCode: 1,
            });
          }
          if (opts.viaTui && receiver.active) {
            throw cliError({
              code: CLI_ERROR_CODES.INVALID_ARGUMENT,
              message: "traycer: --via-tui only targets an idle Claude TUI.",
              details: null,
              exitCode: 1,
            });
          }

          const listTerminals = async () =>
            parseHostResponse(
              listTerminalsResponseSchemaV21,
              await toAgentCliError(
                callHostRpcAtEndpoint(
                  "terminal.list",
                  parseUserInput(listTerminalsRequestSchemaV20, { scope }),
                  endpoint,
                ),
              ),
            );
          const matchingSession = (await listTerminals()).sessions.find(
            (session) =>
              session.sessionId === opts.to &&
              session.sessionKind === "terminal-agent",
          );
          await assertPinnedEndpoint(endpoint);
          let started = false;
          let killedTarget = false;
          if (
            matchingSession !== undefined &&
            matchingSession.status === "exited"
          ) {
            parseHostResponse(
              killTerminalResponseSchema,
              await toAgentCliError(
                callHostRpcAtEndpoint(
                  "terminal.kill",
                  parseUserInput(killTerminalRequestSchema, {
                    sessionId: matchingSession.sessionId,
                  }),
                  endpoint,
                ),
              ),
            );
            killedTarget = true;
            const evictionDeadline = Date.now() + RECOVERY_TRANSITION_MS;
            for (;;) {
              const remaining = (await listTerminals()).sessions.find(
                (session) =>
                  session.sessionId === opts.to &&
                  session.sessionKind === "terminal-agent",
              );
              await assertPinnedEndpoint(endpoint);
              if (remaining === undefined) break;
              if (Date.now() >= evictionDeadline) throw recoveryDidNotSend();
              await waitForRecoveryPoll();
            }
          }
          const reusable =
            matchingSession !== undefined &&
            matchingSession.status === "running" &&
            !killedTarget;
          if (!reusable) {
            launchAttempts += 1;
            if (launchAttempts > MAX_LAUNCH_ATTEMPTS)
              throw recoveryDidNotSend();
            const prepared = parseHostResponse(
              prepareTuiLaunchResponseSchema,
              await toAgentCliError(
                callHostRpcAtEndpoint(
                  "agent.tui.prepareLaunch",
                  parseUserInput(prepareTuiLaunchRequestSchema, {
                    harnessId: "claude",
                    epicId,
                    model: opts.tuiModel,
                    reasoningEffort: opts.tuiReasoningEffort,
                    agentMode: opts.tuiAgentMode,
                    tuiAgentId: opts.to,
                    harnessSessionId: opts.tuiHarnessSessionId,
                    terminalAgentArgs: opts.tuiTerminalAgentArgs,
                    forkSourceHarnessSessionId: null,
                    profileId,
                  }),
                  endpoint,
                ),
              ),
            );
            await assertPinnedEndpoint(endpoint);
            if (
              prepared.terminalShellCommand === null ||
              prepared.terminalShellCommand.trim().length === 0 ||
              prepared.terminalShellArgs === null
            ) {
              throw cliError({
                code: CLI_ERROR_CODES.INVALID_ARGUMENT,
                message:
                  "traycer: host prepared an invalid TUI terminal command.",
                details: null,
                exitCode: 1,
              });
            }
            const created = parseHostResponse(
              createTerminalResponseSchemaV20,
              await toAgentCliError(
                callHostRpcAtEndpoint(
                  "terminal.create",
                  parseUserInput(createTerminalRequestSchemaV20, {
                    scope,
                    sessionKind: "terminal-agent",
                    tuiHarnessId: "claude",
                    cwd: prepared.workingDirectory,
                    shellCommand: prepared.terminalShellCommand,
                    shellArgs: prepared.terminalShellArgs,
                    cols: 80,
                    rows: 24,
                    desiredSessionId: opts.to,
                    worktreeBusyPaths: prepared.worktreeBusyPaths,
                  }),
                  endpoint,
                ),
              ),
            );
            if (
              created.session.sessionId !== opts.to ||
              created.session.status !== "running"
            ) {
              throw recoveryDidNotSend();
            }
            started = true;
          }
          if (Date.now() + RECOVERY_STABILITY_MS > recoveryDeadline) {
            throw recoveryDidNotSend();
          }
          const stableUntil = Date.now() + RECOVERY_STABILITY_MS;
          while (Date.now() < stableUntil) {
            const live = (await listTerminals()).sessions.find(
              (session) =>
                session.sessionId === opts.to &&
                session.sessionKind === "terminal-agent",
            );
            await assertPinnedEndpoint(endpoint);
            if (live === undefined || live.status !== "running") {
              throw recoveryDidNotSend();
            }
            await waitForRecoveryPoll();
          }
          const finalLive = (await listTerminals()).sessions.find(
            (session) =>
              session.sessionId === opts.to &&
              session.sessionKind === "terminal-agent",
          );
          await assertPinnedEndpoint(endpoint);
          if (finalLive === undefined || finalLive.status !== "running") {
            throw recoveryDidNotSend();
          }
          recoveryPrefix = reusable
            ? "TUI already running; "
            : started
              ? "started TUI and "
              : "";
          if (opts.viaTui) {
            if (directTuiPaste === null) {
              throw cliError({
                code: CLI_ERROR_CODES.UNEXPECTED,
                message: "traycer: direct TUI input was not prepared.",
                details: null,
                exitCode: 1,
              });
            }
            if (!isClaudeProcessName(finalLive.shellCommand)) {
              throw cliError({
                code: CLI_ERROR_CODES.HOST_UNSUPPORTED,
                message:
                  "traycer: --via-tui requires a terminal session launched with Claude.",
                details: null,
                exitCode: 1,
              });
            }
            sendAttempted = true;
            await deliverViaTui(endpoint, opts.to, directTuiPaste, true);
            return {
              data: { responseId: null },
              human: `${recoveryPrefix}TUI accepted direct input for ${opts.to}`,
              exitCode: 0,
            };
          }
          const request = parseUserInput(sendAgentMessageRequestSchema, {
            senderAgentId,
            epicId,
            receiverAgentId: opts.to,
            prompt: opts.message,
            responseId: opts.responseId,
            expectReply: opts.expectReply,
          });
          sendAttempted = true;
          const result = await toAgentCliError(
            callHostRpcAtEndpoint("agent.sendMessage", request, endpoint),
          );
          const { responseId } = parseHostResponse(
            sendAgentMessageResponseSchema,
            result,
          );
          const human =
            responseId === null
              ? `${recoveryPrefix}sent to ${opts.to}`
              : `${recoveryPrefix}sent to ${opts.to} (responseId: ${responseId})`;
          return { data: { responseId }, human, exitCode: 0 };
        } catch (error) {
          if (sendAttempted) throw error;
          if (
            replacementPreflightPending &&
            error instanceof CliError &&
            (error.code === CLI_ERROR_CODES.HOST_NOT_RUNNING ||
              error.code === CLI_ERROR_CODES.UNEXPECTED)
          ) {
            let candidate: HostTransportEndpoint | null = null;
            try {
              candidate = await resolveEndpoint();
            } catch (candidateError) {
              if (
                candidateError instanceof CliError &&
                candidateError.code !== CLI_ERROR_CODES.HOST_NOT_RUNNING &&
                candidateError.code !== CLI_ERROR_CODES.UNEXPECTED
              ) {
                throw candidateError;
              }
            }
            if (candidate !== null && !isSameEndpoint(endpoint, candidate)) {
              if (replacementCount >= MAX_ENDPOINT_REPLACEMENTS) {
                throw recoveryDidNotSend();
              }
              endpoint = candidate;
              replacementCount += 1;
            }
            await waitForRecoveryPoll();
            continue;
          }
          if (
            error instanceof CliError &&
            error.code !== CLI_ERROR_CODES.HOST_NOT_RUNNING &&
            error.code !== CLI_ERROR_CODES.UNEXPECTED
          ) {
            throw error;
          }
          if (replacementCount >= MAX_ENDPOINT_REPLACEMENTS) {
            if (error instanceof CliError) throw error;
            throw recoveryDidNotSend();
          }
          let replacement: HostTransportEndpoint | null =
            error instanceof EndpointChangedError ? error.replacement : null;
          const replacementDeadline = Math.min(
            recoveryDeadline,
            Date.now() + RECOVERY_REPLACEMENT_MS,
          );
          while (replacement === null && Date.now() < replacementDeadline) {
            try {
              const candidate = await resolveEndpoint();
              if (!isSameEndpoint(endpoint, candidate)) {
                replacement = candidate;
                break;
              }
            } catch {
              // The replacement Host may not have published pid metadata yet.
            }
            await waitForRecoveryPoll();
          }
          if (replacement === null) {
            if (error instanceof CliError) throw error;
            throw recoveryDidNotSend();
          }
          endpoint = replacement;
          replacementCount += 1;
          replacementPreflightPending = true;
        }
      }
    }
    const request = parseUserInput(sendAgentMessageRequestSchema, {
      senderAgentId,
      epicId,
      receiverAgentId: opts.to,
      prompt: opts.message,
      responseId: opts.responseId,
      expectReply: opts.expectReply,
    });
    const result = await toAgentCliError(
      callHostRpc("agent.sendMessage", request),
    );
    const { responseId } = parseHostResponse(
      sendAgentMessageResponseSchema,
      result,
    );
    const human =
      responseId === null
        ? `${recoveryPrefix}sent to ${opts.to}`
        : `${recoveryPrefix}sent to ${opts.to} (responseId: ${responseId})`;
    return { data: { responseId }, human, exitCode: 0 };
  };
}
