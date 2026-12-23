import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { EventEmitter, once } from "node:events";
import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Component, TuiMouseEvent } from "@earendil-works/pi-tui";
import type { MessageRenderer } from "@earendil-works/pi-coding-agent";
import { validateToolArguments } from "@earendil-works/pi-ai";
import { InlineMessageComponent } from "./ui/inline-message.ts";
import { ReplyTracker } from "./reply-tracker.ts";
import { FOLLOWUP_DUE_EVENT, FOLLOWUP_OBSERVED_EVENT, FOLLOWUP_SCHEDULE_EVENT, requestFollowup, type FollowupDueRequest, type FollowupObservation, type FollowupResult, type FollowupScheduleRequest } from "./followup-api.ts";
import { runCli } from "./cli.ts";
import type { BrokerMessage, Message, MessageStatus, SessionInfo } from "./types.ts";
import type { SendResult } from "./broker/client.ts";
import {
  INTERCOM_EXTENSION_REGISTER_EVENT,
  INTERCOM_OUTBOX_REQUEST_EVENT,
  INTERCOM_OUTBOX_RESULT_EVENT,
  INTERCOM_SESSION_IDENTITY_EVENT,
  type IntercomExtensionChannel,
  type IntercomOutboxResultV1,
  type IntercomSessionIdentityRequestV1,
} from "./extension-api.ts";

const repoDir = process.cwd();
const childEnvKeys = [
  "PI_SUBAGENT_ORCHESTRATOR_TARGET",
  "PI_SUBAGENT_ORCHESTRATOR_SESSION_ID",
  "PI_INTERCOM_SESSION_ID",
  "PI_INTERCOM_NAME_POLL_MS",
  "PI_SUBAGENT_RUN_ID",
  "PI_SUBAGENT_CHILD_AGENT",
  "PI_SUBAGENT_CHILD_INDEX",
  "PI_SUBAGENT_INTERCOM_SESSION_NAME",
  "PI_SUBAGENT_SUPERVISOR_CHANNEL_DIR",
] as const;
const sharedHomeDir = mkdtempSync(path.join(tmpdir(), "pi-intercom-home-"));
const previousHome = process.env.HOME;
const previousUserProfile = process.env.USERPROFILE;
const previousHerdrPaneId = process.env.HERDR_PANE_ID;
const previousHcTerminalId = process.env.HC_TERMINAL_ID;
process.env.HOME = sharedHomeDir;
process.env.USERPROFILE = sharedHomeDir;
// Synthetic extension harnesses are not running in the parent test runner's
// Herdr pane, Herdr app terminal or Rex block. Individual Herdr and Rex integration cases register an explicit pane id.
delete process.env.HERDR_PANE_ID;
delete process.env.HC_TERMINAL_ID;
delete process.env.REX_BLOCK;
const { IntercomClient, IntercomSessionHeldError } = await import("./broker/client.ts");
const { getTsxLoaderPath } = await import("./broker/spawn.ts");
const tsxImportArgs = ["--import", pathToFileURL(getTsxLoaderPath()).href];
const { getAskTimeoutMs, getConfigPath } = await import("./config.ts");
// Retained integration cases characterize the explicit legacy all-message policy.
// Focused cases below exercise the new default reply-driven policy.
mkdirSync(path.dirname(getConfigPath()), { recursive: true });
writeFileSync(getConfigPath(), JSON.stringify({ inboundTrigger: "always" }));
process.on("exit", () => {
  process.env.HOME = previousHome;
  process.env.USERPROFILE = previousUserProfile;
  if (previousHerdrPaneId === undefined) delete process.env.HERDR_PANE_ID;
  else process.env.HERDR_PANE_ID = previousHerdrPaneId;
  if (previousHcTerminalId === undefined) delete process.env.HC_TERMINAL_ID;
  else process.env.HC_TERMINAL_ID = previousHcTerminalId;
  rmSync(sharedHomeDir, { recursive: true, force: true });
});

async function withIntercomConfig<T>(config: Record<string, unknown>, fn: () => T | Promise<T>): Promise<T> {
  const configPath = getConfigPath();
  const previous = existsSync(configPath) ? readFileSync(configPath, "utf-8") : undefined;
  mkdirSync(path.dirname(configPath), { recursive: true });
  writeFileSync(configPath, JSON.stringify({ inboundTrigger: "always", ...config }));
  try {
    return await fn();
  } finally {
    if (previous === undefined) rmSync(configPath, { force: true });
    else writeFileSync(configPath, previous);
  }
}

async function withEnv<T>(name: string, value: string | undefined, fn: () => T | Promise<T>): Promise<T> {
  const previous = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
  try {
    return await fn();
  } finally {
    if (previous === undefined) delete process.env[name];
    else process.env[name] = previous;
  }
}

function withIntercomScope<T>(scopeId: string | undefined, fn: () => T | Promise<T>): Promise<T> {
  return withEnv("PI_INTERCOM_SCOPE_ID", scopeId, fn);
}

async function waitForBrokerReady(broker: ChildProcess): Promise<void> {
  const stdout = broker.stdout;
  if (!stdout) throw new Error("Broker stdout is unavailable");

  const ready = new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => {
      cleanup();
      reject(new Error("Broker startup timed out"));
    }, 10000);
    const onStdout = (chunk: Buffer) => {
      if (chunk.toString().includes("Intercom broker started")) {
        cleanup();
        resolve();
      }
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      cleanup();
      reject(new Error(`Broker exited before startup (code=${code}, signal=${signal})`));
    };
    const cleanup = () => {
      clearTimeout(timeout);
      stdout.off("data", onStdout);
      broker.off("exit", onExit);
    };

    stdout.on("data", onStdout);
    broker.once("exit", onExit);
  });

  await ready;
}

async function withChildOrchestratorEnv<T>(metadata: {
  orchestratorTarget?: string;
  orchestratorSessionId?: string;
  inheritedIntercomSessionId?: string;
  namePollMs?: string;
  runId?: string;
  agent?: string;
  index?: string;
  sessionName?: string;
  supervisorChannelDir?: string;
}, fn: () => T | Promise<T>): Promise<T> {
  const previous = new Map<string, string | undefined>();
  for (const key of childEnvKeys) {
    previous.set(key, process.env[key]);
    delete process.env[key];
  }
  if (metadata.orchestratorTarget !== undefined) process.env.PI_SUBAGENT_ORCHESTRATOR_TARGET = metadata.orchestratorTarget;
  if (metadata.orchestratorSessionId !== undefined) process.env.PI_SUBAGENT_ORCHESTRATOR_SESSION_ID = metadata.orchestratorSessionId;
  if (metadata.inheritedIntercomSessionId !== undefined) process.env.PI_INTERCOM_SESSION_ID = metadata.inheritedIntercomSessionId;
  if (metadata.namePollMs !== undefined) process.env.PI_INTERCOM_NAME_POLL_MS = metadata.namePollMs;
  if (metadata.runId !== undefined) process.env.PI_SUBAGENT_RUN_ID = metadata.runId;
  if (metadata.agent !== undefined) process.env.PI_SUBAGENT_CHILD_AGENT = metadata.agent;
  if (metadata.index !== undefined) process.env.PI_SUBAGENT_CHILD_INDEX = metadata.index;
  if (metadata.sessionName !== undefined) process.env.PI_SUBAGENT_INTERCOM_SESSION_NAME = metadata.sessionName;
  if (metadata.supervisorChannelDir !== undefined) process.env.PI_SUBAGENT_SUPERVISOR_CHANNEL_DIR = metadata.supervisorChannelDir;
  try {
    return await fn();
  } finally {
    for (const key of childEnvKeys) {
      const value = previous.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

interface CapturedToolResult {
  content: Array<{ type: string; text: string }>;
  details?: Record<string, unknown>;
  isError?: boolean;
}

interface RenderToolResult {
  content: Array<{ type: string; text: string }>;
  details?: Record<string, unknown>;
}

interface RenderedComponent {
  render(width: number): string[];
}

interface RenderTheme {
  fg(name: string, text: string): string;
  bold(text: string): string;
}

interface CapturedTool {
  name: string;
  parameters?: unknown;
  constrainedSampling?: unknown;
  execute: (toolCallId: string, params: Record<string, unknown>, signal: AbortSignal, onUpdate: unknown, ctx: unknown) => Promise<CapturedToolResult>;
  renderCall?: (args: Record<string, unknown>, theme: RenderTheme, context: Record<string, unknown>) => RenderedComponent;
  renderResult?: (result: RenderToolResult, options: { expanded?: boolean; isPartial?: boolean }, theme: RenderTheme, context: Record<string, unknown>) => RenderedComponent;
}

const renderTheme: RenderTheme = {
  fg: (_name, text) => text,
  bold: (text) => text,
};

function renderToText(component: RenderedComponent): string {
  return component.render(120).map((line) => line.trimEnd()).join("\n");
}

/** Pi always passes state and invalidate to tool renderers. */
function renderContext(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { state: {}, invalidate: () => undefined, isError: false, expanded: false, ...overrides };
}

function createExtensionHarness(sessionName: string | (() => string) = "child-worker", options: {
  abort?: () => void;
  hasUI?: boolean;
  isIdle?: () => boolean;
  mode?: "tui" | "rpc" | "json" | "print";
  ui?: unknown;
  sessionId?: string | (() => string);
  activeTools?: string[];
} = {}) {
  const events = new EventEmitter();
  const lifecycleHandlers = new Map<string, Array<(event: unknown, ctx: unknown) => unknown>>();
  const commands = new Map<string, (args: string, ctx: unknown) => unknown>();
  const tools: CapturedTool[] = [];
  const messageRenderers = new Map<string, MessageRenderer>();
  let currentSessionName = typeof sessionName === "function" ? sessionName() : sessionName;
  let activeToolNames = [...(options.activeTools ?? [])];
  const entries: Array<{ type: string; data: unknown }> = [];
  const sentMessages: Array<{ message: { customType?: string; content?: string; details?: unknown }; options?: { triggerTurn?: boolean; deliverAs?: string }; activeTools: string[] }> = [];
  const userMessages: string[] = [];
  const pi = {
    getSessionName: () => typeof sessionName === "function" ? sessionName() : currentSessionName,
    setSessionName: (name: string) => { currentSessionName = name; },
    events: {
      on: (channel: string, handler: (payload: unknown) => void) => {
        events.on(channel, handler);
        return () => events.off(channel, handler);
      },
      emit: (channel: string, payload: unknown) => events.emit(channel, payload),
    },
    on: (event: string, handler: (payload: unknown, ctx: unknown) => unknown) => {
      const handlers = lifecycleHandlers.get(event) ?? [];
      handlers.push(handler);
      lifecycleHandlers.set(event, handlers);
    },
    registerMessageRenderer: (customType: string, renderer: MessageRenderer) => { messageRenderers.set(customType, renderer); },
    registerTool: (tool: CapturedTool) => {
      tools.push(tool);
      if (!activeToolNames.includes(tool.name)) activeToolNames.push(tool.name);
    },
    getActiveTools: () => [...activeToolNames],
    setActiveTools: (names: string[]) => { activeToolNames = [...names]; },
    registerCommand: (name: string, command: { handler: (args: string, ctx: unknown) => unknown }) => {
      commands.set(name, command.handler);
    },
    registerShortcut: () => undefined,
    sendMessage: (message: { customType?: string; content?: string; details?: unknown }, options?: { triggerTurn?: boolean; deliverAs?: string }) => {
      sentMessages.push({ message, options, activeTools: [...activeToolNames] });
    },
    sendUserMessage: (content: string) => { userMessages.push(content); },
    appendEntry: (type: string, data: unknown) => entries.push({ type, data }),
  };
  const ctx = {
    cwd: repoDir,
    mode: options.mode ?? (options.hasUI ? "tui" : "print"),
    model: { id: "child-model" },
    sessionManager: { getSessionId: () => typeof options.sessionId === "function" ? options.sessionId() : options.sessionId ?? "session-child-test" },
    isIdle: options.isIdle ?? (() => true),
    hasUI: options.hasUI ?? false,
    abort: options.abort ?? (() => undefined),
    ui: options.ui,
  };
  return {
    pi,
    ctx,
    tools,
    messageRenderers,
    commands,
    entries,
    sentMessages,
    userMessages,
    getActiveTools: () => pi.getActiveTools(),
    async emitLifecycle(event: string, payload: unknown = {}, eventContext: unknown = ctx) {
      for (const handler of lifecycleHandlers.get(event) ?? []) {
        await handler(payload, eventContext);
      }
    },
    async emitLifecycleResults(event: string, payload: unknown = {}, eventContext: unknown = ctx) {
      const results: unknown[] = [];
      for (const handler of lifecycleHandlers.get(event) ?? []) {
        results.push(await handler(payload, eventContext));
      }
      return results;
    },
  };
}

// A wake must be a native custom turn on the pinned Pi 1.3 SDK, never a fabricated user message.
function nativeWakeCount(harness: ReturnType<typeof createExtensionHarness>): number {
  assert.deepEqual(harness.userMessages, [], "native wake must not manufacture a user prompt");
  return harness.sentMessages.filter(({ options }) => options?.triggerTurn === true).length;
}

async function connectRawRegistered(sessionId: string, name: string, sessionOverrides: Record<string, unknown> = {}) {
  const net = await import("node:net");
  const { getBrokerSocketPath } = await import("./broker/paths.ts");
  const { createMessageReader, writeMessage } = await import("./broker/framing.ts");
  const socket = net.connect(getBrokerSocketPath());
  await once(socket, "connect");
  const registered = new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("Raw register timed out")), 2000);
    const reader = createMessageReader((msg) => {
      if (typeof msg === "object" && msg !== null && "type" in msg && msg.type === "registered") {
        clearTimeout(timeout);
        socket.off("data", reader);
        resolve();
      }
    }, reject);
    socket.on("data", reader);
  });
  writeMessage(socket, {
    type: "register",
    sessionId,
    session: {
      name,
      cwd: repoDir,
      model: "test-model",
      pid: process.pid,
      startedAt: Date.now(),
      lastActivity: Date.now(),
      ...sessionOverrides,
    },
  });
  await registered;
  return { socket, writeMessage };
}

test("opt-in TCP broker requires endpoint state and evicts silent clients", { concurrency: false }, async () => {
  const net = await import("node:net");
  const { readFileSync } = await import("node:fs");
  const { createMessageReader, writeMessage } = await import("./broker/framing.ts");
  const agentDir = mkdtempSync(path.join(tmpdir(), "pi-intercom-tcp-agent-"));
  const broker = spawn(process.execPath, [
    ...tsxImportArgs,
    "-e",
    "Object.defineProperty(process, 'platform', { value: 'win32' }); import('./broker/broker.ts').catch((error) => { console.error(error); process.exit(1); });",
  ], {
    cwd: repoDir,
    env: {
      ...process.env,
      HOME: agentDir,
      USERPROFILE: agentDir,
      PI_CODING_AGENT_DIR: agentDir,
      PI_INTERCOM_TRANSPORT: "tcp",
      PI_INTERCOM_LIVENESS_SWEEP_MS: "50",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  const exchange = async (message: unknown, waitForResponse: boolean): Promise<unknown[]> => {
    const socket = net.connect({ host, port });
    const messages: unknown[] = [];
    return await new Promise((resolve, reject) => {
      let settled = false;
      const finish = () => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timeout);
        socket.off("data", reader);
        socket.off("close", finish);
        socket.off("error", onSocketError);
        socket.destroy();
        resolve(messages);
      };
      const onSocketError = () => finish();
      const reader = createMessageReader((received) => {
        messages.push(received);
        if (waitForResponse) {
          finish();
        }
      }, reject);
      const timeout = setTimeout(finish, 500);
      socket.once("connect", () => writeMessage(socket, message));
      socket.on("data", reader);
      socket.once("close", finish);
      socket.once("error", onSocketError);
    });
  };

  let host = "";
  let port = 0;
  let stateId = "";
  try {
    await waitForBrokerReady(broker);
    const endpoint: unknown = JSON.parse(readFileSync(path.join(agentDir, "intercom", "broker.port.json"), "utf-8"));
    if (typeof endpoint !== "object" || endpoint === null || Array.isArray(endpoint)) {
      throw new Error("Invalid TCP endpoint fixture");
    }
    const endpointRecord = endpoint as Record<string, unknown>;
    if (endpointRecord.host !== "127.0.0.1" || typeof endpointRecord.port !== "number" || typeof endpointRecord.stateId !== "string") {
      throw new Error(`Invalid TCP endpoint fixture: ${JSON.stringify(endpointRecord)}`);
    }
    host = endpointRecord.host;
    port = endpointRecord.port;
    stateId = endpointRecord.stateId;

    assert.deepEqual(await exchange({ type: "health", requestId: "unauthorized-health" }, false), []);
    assert.deepEqual(await exchange({
      type: "register",
      sessionId: "unauthorized-tcp-client",
      session: {
        name: "unauthorized",
        cwd: repoDir,
        model: "test-model",
        pid: process.pid,
        startedAt: Date.now(),
        lastActivity: Date.now(),
      },
    }, false), []);

    const healthMessages = await exchange({ type: "health", requestId: "authorized-health", stateId }, true);
    assert.deepEqual(healthMessages, [{
      type: "health_ok",
      requestId: "authorized-health",
      protocol: "pi-intercom",
      version: 1,
    }]);

    const registerMessages = await exchange({
      type: "register",
      sessionId: "authorized-tcp-client",
      stateId,
      session: {
        name: "authorized",
        cwd: repoDir,
        model: "test-model",
        pid: process.pid,
        startedAt: Date.now(),
        lastActivity: Date.now(),
      },
    }, true);
    assert.deepEqual(registerMessages, [{
      type: "registered",
      sessionId: "authorized-tcp-client",
      brokerVersion: (await import("./runtime-version.ts")).LOADED_INTERCOM_VERSION,
      features: ["extension-bus-v1", "exact-send-v1", "pending-asks-v1", "message-status-v1"],
    }]);

    // TCP retains #164's half-open-peer cleanup, unlike local pipes/Unix sockets.
    const silentSocket = net.connect({ host, port });
    try {
      await once(silentSocket, "connect");
      const registered = new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error("TCP register timed out")), 2000);
        const reader = createMessageReader((msg) => {
          if (typeof msg === "object" && msg !== null && "type" in msg && msg.type === "registered") {
            clearTimeout(timeout);
            silentSocket.off("data", reader);
            resolve();
          }
        }, reject);
        silentSocket.on("data", reader);
      });
      writeMessage(silentSocket, {
        type: "register", sessionId: "silent-tcp-client", stateId,
        session: {
          name: "silent-tcp", cwd: repoDir, model: "test-model", pid: process.pid,
          startedAt: Date.now(), lastActivity: Date.now(), livenessIntervalMs: 100,
        },
      });
      await registered;
      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error("Silent TCP client was not evicted")), 3000);
        silentSocket.once("close", () => { clearTimeout(timeout); resolve(); });
      });
    } finally {
      silentSocket.destroy();
    }
  } finally {
    if (broker.exitCode === null && broker.signalCode === null) {
      broker.kill("SIGTERM");
      await once(broker, "exit").catch(() => undefined);
    }
    rmSync(agentDir, { recursive: true, force: true });
  }
});

async function setupClients() {
  // Each fixture owns its runtime state. Durable ask records are deliberately
  // retained across a broker restart within one test, but must not leak into
  // the next isolated fixture (which may reuse a stable session id).
  rmSync(path.join(sharedHomeDir, ".pi", "agent", "intercom", "pending-asks"), { recursive: true, force: true });
  let broker = spawn(process.execPath, [...tsxImportArgs, path.join(repoDir, "broker", "broker.ts")], {
    cwd: repoDir,
    env: { ...process.env, HOME: sharedHomeDir, USERPROFILE: sharedHomeDir },
    stdio: ["ignore", "pipe", "pipe"],
  });

  try {
    await waitForBrokerReady(broker);
    const planner = new IntercomClient();
    const orchestrator = new IntercomClient();

    await planner.connect({
      name: "planner",
      cwd: repoDir,
      model: "test-model",
      pid: process.pid,
      startedAt: Date.now(),
      lastActivity: Date.now(),
    });
    await orchestrator.connect({
      name: "orchestrator",
      cwd: repoDir,
      model: "test-model",
      pid: process.pid,
      startedAt: Date.now(),
      lastActivity: Date.now(),
    });

    return {
      planner,
      orchestrator,
      restartBroker: async () => {
        broker.kill("SIGTERM");
        await once(broker, "exit").catch(() => undefined);
        broker = spawn(process.execPath, [...tsxImportArgs, path.join(repoDir, "broker", "broker.ts")], {
          cwd: repoDir,
          env: { ...process.env, HOME: sharedHomeDir, USERPROFILE: sharedHomeDir },
          stdio: ["ignore", "pipe", "pipe"],
        });
        await waitForBrokerReady(broker);
      },
      cleanup: async () => {
        await planner.disconnect().catch(() => undefined);
        await orchestrator.disconnect().catch(() => undefined);
        broker.kill("SIGTERM");
        await once(broker, "exit").catch(() => undefined);
      },
    };
  } catch (error) {
    broker.kill("SIGTERM");
    await once(broker, "exit").catch(() => undefined);
    throw error;
  }
}

async function connectClientWithScope(client: InstanceType<typeof IntercomClient>, scopeId: string | undefined, sessionId: string, name: string): Promise<void> {
  await withIntercomScope(scopeId, () => client.connect({
    name,
    cwd: repoDir,
    model: "test-model",
    pid: process.pid,
    startedAt: Date.now(),
    lastActivity: Date.now(),
  }, sessionId));
}

function waitForReply(client: InstanceType<typeof IntercomClient>, replyTo: string, timeoutMs = 5000): Promise<{ from: SessionInfo; message: Message; }> {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      client.off("message", handler);
      reject(new Error(`Timed out waiting for reply to ${replyTo}`));
    }, timeoutMs);
    const handler = (from: SessionInfo, message: Message) => {
      if (message.replyTo !== replyTo) {
        return;
      }
      clearTimeout(timeout);
      client.off("message", handler);
      resolve({ from, message });
    };
    client.on("message", handler);
  });
}

function waitForOutboxResults(results: IntercomOutboxResultV1[], count: number, timeoutMs = 3000): Promise<IntercomOutboxResultV1[]> {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;
    const check = () => {
      if (results.length >= count) {
        resolve(results.slice(0, count));
        return;
      }
      if (Date.now() >= deadline) {
        reject(new Error(`Timed out waiting for ${count} outbox result(s); saw ${JSON.stringify(results)}`));
        return;
      }
      setTimeout(check, 10);
    };
    check();
  });
}

async function waitForCondition(condition: () => boolean, description: string): Promise<void> {
  const deadline = Date.now() + 3000;
  while (!condition() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.ok(condition(), `Timed out waiting for ${description}`);
}

async function waitForReplyMessage(messages: Message[], messageId: string, timeoutMs = 3000): Promise<Message> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const message = messages.find((candidate) => candidate.id === messageId);
    if (message) return message;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out waiting for message ${messageId}`);
}

function pendingAskRecordPath(messageId: string): string {
  return path.join(sharedHomeDir, ".pi", "agent", "intercom", "pending-asks", `${encodeURIComponent(messageId)}.json`);
}

function scopedPendingAskRecordPath(scopeId: string, messageId: string): string {
  const scopeHash = createHash("sha256").update(scopeId).digest("hex");
  return path.join(sharedHomeDir, ".pi", "agent", "intercom", "pending-asks", `${scopeHash}-${encodeURIComponent(messageId)}.json`);
}

function readPendingAskRecord(messageId: string): Record<string, unknown> {
  return JSON.parse(readFileSync(pendingAskRecordPath(messageId), "utf-8")) as Record<string, unknown>;
}

async function waitForPendingAskRecordRemoved(messageId: string): Promise<void> {
  const filePath = pendingAskRecordPath(messageId);
  const deadline = Date.now() + 1000;
  while (Date.now() < deadline) {
    if (!existsSync(filePath)) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(existsSync(filePath), false);
}

/** A broker that runs `fixtureBin` as herdr; it reads HERDR_BIN from its environment at start. */
async function setupClientsWithHerdr(fixtureBin: string) {
  chmodSync(fixtureBin, 0o755);
  const previous = process.env.HERDR_BIN;
  process.env.HERDR_BIN = fixtureBin;
  try {
    return await setupClients();
  } finally {
    if (previous === undefined) delete process.env.HERDR_BIN;
    else process.env.HERDR_BIN = previous;
  }
}

async function waitForSessionByName(client: InstanceType<typeof IntercomClient>, name: string, timeoutMs = 2000): Promise<SessionInfo> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const session = (await client.listSessions()).find((candidate) => candidate.name === name);
    if (session) {
      return session;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  const sessions = await client.listSessions();
  throw new Error(`Timed out waiting for ${name}; saw ${JSON.stringify(sessions.map((session) => session.name))}`);
}

async function waitForSessionStatus(client: InstanceType<typeof IntercomClient>, name: string, status: string): Promise<SessionInfo> {
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    const session = (await client.listSessions()).find((candidate) => candidate.name === name);
    if (session?.status === status) {
      return session;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  const sessions = await client.listSessions();
  throw new Error(`Timed out waiting for ${name} status ${status}; saw ${JSON.stringify(sessions.map((session) => ({ name: session.name, status: session.status })))}`);
}

async function waitForSessionModel(client: InstanceType<typeof IntercomClient>, name: string, model: string): Promise<SessionInfo> {
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    const session = (await client.listSessions()).find((candidate) => candidate.name === name);
    if (session?.model === model) {
      return session;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  const sessions = await client.listSessions();
  throw new Error(`Timed out waiting for ${name} model ${model}; saw ${JSON.stringify(sessions.map((session) => ({ name: session.name, model: session.model })))}`);
}

async function withConfirmSendEnabled<T>(fn: () => T | Promise<T>): Promise<T> {
  const { getIntercomDirPath } = await import("./broker/paths.ts");
  const { getConfigPath } = await import("./config.ts");
  const { mkdirSync, writeFileSync, existsSync, rmSync: removeSync } = await import("node:fs");
  const intercomDir = getIntercomDirPath();
  mkdirSync(intercomDir, { recursive: true });
  const configPath = getConfigPath(intercomDir);
  const previous = existsSync(configPath) ? readFileSync(configPath, "utf-8") : undefined;
  writeFileSync(configPath, JSON.stringify({ inboundTrigger: "always", confirmSend: true }), "utf-8");
  try {
    return await fn();
  } finally {
    if (previous !== undefined) {
      writeFileSync(configPath, previous, "utf-8");
    } else {
      removeSync(configPath, { force: true });
    }
  }
}

function withAskTimeoutMs<T>(timeoutMs: number, fn: () => T | Promise<T>): Promise<T> {
  return withEnv("PI_INTERCOM_ASK_TIMEOUT_MS", String(timeoutMs), fn);
}

async function waitForSessionId(client: InstanceType<typeof IntercomClient>, sessionId: string): Promise<SessionInfo> {
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    const session = (await client.listSessions()).find((candidate) => candidate.id === sessionId);
    if (session) {
      return session;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  const sessions = await client.listSessions();
  throw new Error(`Timed out waiting for ${sessionId}; saw ${JSON.stringify(sessions.map((session) => session.id))}`);
}

async function waitForNoSessionId(client: InstanceType<typeof IntercomClient>, sessionId: string): Promise<void> {
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    if (!(await client.listSessions()).some((candidate) => candidate.id === sessionId)) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for ${sessionId} to leave`);
}

test("broker accepts caller supplied stable IDs across reconnect", { concurrency: false }, async () => {
  const { planner, cleanup } = await setupClients();
  const worker = new IntercomClient();

  try {
    await worker.connect({
      name: "stable-worker",
      cwd: repoDir,
      model: "test-model",
      pid: process.pid,
      startedAt: Date.now(),
      lastActivity: Date.now(),
    }, "stable-session-id");
    assert.equal(worker.sessionId, "stable-session-id");
    await waitForSessionId(planner, "stable-session-id");
    await worker.disconnect();
    await waitForNoSessionId(planner, "stable-session-id");

    const reconnected = new IntercomClient();
    await reconnected.connect({
      name: "stable-worker",
      cwd: repoDir,
      model: "test-model",
      pid: process.pid,
      startedAt: Date.now(),
      lastActivity: Date.now(),
    }, "stable-session-id");
    assert.equal(reconnected.sessionId, "stable-session-id");
    await waitForSessionId(planner, "stable-session-id");
    await reconnected.disconnect();
  } finally {
    await worker.disconnect().catch(() => undefined);
    await cleanup();
  }
});

test("extension keeps retrying after a failed background reconnect", { concurrency: false }, async () => {
  const { default: piIntercomExtension } = await import("./index.ts");
  const harness = createExtensionHarness("retry-worker", { sessionId: "retry-worker-session" });
  let setup: Awaited<ReturnType<typeof setupClients>> | undefined;

  try {
    // No broker runs and this command cannot start one, so the startup connect
    // and the first background retry (1 s later) both fail.
    await withIntercomConfig({ brokerCommand: path.join(sharedHomeDir, "missing-broker") }, () => {
      piIntercomExtension(harness.pi as never);
    });
    await harness.emitLifecycle("session_start");
    await new Promise((resolve) => setTimeout(resolve, 1500));
    setup = await setupClients();
    // The next retry is due 2 s after the failed one and must find the broker on its own.
    await waitForSessionByName(setup.planner, "retry-worker", 5000);
  } finally {
    await harness.emitLifecycle("session_shutdown");
    await setup?.cleanup();
  }
});

test("extension keeps retrying after a failed tool-triggered connect", { concurrency: false }, async () => {
  const { default: piIntercomExtension } = await import("./index.ts");
  const harness = createExtensionHarness("tool-retry-worker", { sessionId: "tool-retry-worker-session" });
  let setup: Awaited<ReturnType<typeof setupClients>> | undefined;

  try {
    await withIntercomConfig({ brokerCommand: path.join(sharedHomeDir, "missing-broker") }, () => {
      piIntercomExtension(harness.pi as never);
    });
    await harness.emitLifecycle("session_start");
    // Let the startup connect fail and queue its 1 s retry, then fail a tool connect before that
    // retry fires: the tool connect cancels the pending retry, so it must queue its own.
    await new Promise((resolve) => setTimeout(resolve, 300));
    const intercomTool = harness.tools.find((tool) => tool.name === "intercom")!;
    const result = await intercomTool.execute("tool-retry-list", { action: "list" }, new AbortController().signal, undefined, harness.ctx);
    assert.match(result.content[0]!.text, /^Intercom not connected:/);
    setup = await setupClients();
    await waitForSessionByName(setup.planner, "tool-retry-worker", 5000);
  } finally {
    await harness.emitLifecycle("session_shutdown");
    await setup?.cleanup();
  }
});

test("broker keeps a session id with its live holder and releases it from a dead one", { concurrency: false }, async () => {
  const { planner, cleanup } = await setupClients();
  // Registered pids are client-supplied; a sleeping child stands in for another live process.
  const otherProcess = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore" });
  const clients: Array<InstanceType<typeof IntercomClient>> = [];
  const connectAs = async (pid: number, sessionId: string) => {
    const client = new IntercomClient();
    clients.push(client);
    await client.connect({ name: "holder", cwd: repoDir, model: "test-model", pid, startedAt: Date.now(), lastActivity: Date.now() }, sessionId);
    return client;
  };

  try {
    const holder = await connectAs(otherProcess.pid!, "held-id");
    await assert.rejects(connectAs(process.pid, "held-id"), (error) => {
      assert.ok(error instanceof IntercomSessionHeldError);
      assert.deepEqual(error.holder, { pid: otherProcess.pid, cwd: repoDir, name: "holder" });
      return true;
    });
    assert.equal((await waitForSessionId(planner, "held-id")).pid, otherProcess.pid);
    const received = once(holder, "message") as Promise<[SessionInfo, Message]>;
    assert.equal((await planner.send("held-id", { text: "still yours" })).delivered, true);
    assert.equal((await received)[1].content.text, "still yours");

    // The holder's own process reconnecting on a new socket replaces its entry.
    const sameProcess = await connectAs(otherProcess.pid!, "held-id");
    assert.equal(sameProcess.sessionId, "held-id");
    await waitForCondition(() => !holder.isConnected(), "replaced holder disconnect");

    // A dead holder's id goes to the newcomer on the first attempt.
    await connectAs(2147483647, "dead-holder-id");
    await connectAs(process.pid, "dead-holder-id");
    assert.equal((await waitForSessionId(planner, "dead-holder-id")).pid, process.pid);
  } finally {
    for (const client of clients) await client.disconnect().catch(() => undefined);
    otherProcess.kill();
    await cleanup();
  }
});

test("a session refused for a held id tells the user once and rejoins without /reload once the holder closes", { concurrency: false }, async () => {
  const { planner, cleanup } = await setupClients();
  const otherProcess = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore" });
  const holder = new IntercomClient();
  const notifications: string[] = [];
  const harness = createExtensionHarness("held-worker", {
    sessionId: "held-session",
    hasUI: true,
    ui: { notify: (message: string) => { notifications.push(message); } },
  });

  try {
    await holder.connect({ name: "holder", cwd: "/elsewhere", model: "test-model", pid: otherProcess.pid!, startedAt: Date.now(), lastActivity: Date.now() }, "held-session");
    const { default: piIntercomExtension } = await import("./index.ts");
    piIntercomExtension(harness.pi as never);
    await harness.emitLifecycle("session_start");
    await waitForCondition(() => notifications.length > 0, "held-id notification");
    assert.match(notifications[0]!, new RegExp(`held by process ${otherProcess.pid} in /elsewhere\\. This session rejoins automatically once that session closes`));
    assert.deepEqual(harness.entries.filter((entry) => entry.type === "intercom_session_held").map((entry) => (entry.data as { holder?: unknown }).holder),
      [{ pid: otherProcess.pid, cwd: "/elsewhere", name: "holder" }]);

    // The 1 s backoff retry is refused while the holder lives. A tool call while held cancels the
    // pending retry and is refused too; the retry it queues succeeds once the holder is gone.
    await new Promise((resolve) => setTimeout(resolve, 1500));
    const intercomTool = harness.tools.find((tool) => tool.name === "intercom")!;
    const result = await intercomTool.execute("list-while-held", { action: "list" }, new AbortController().signal, undefined, harness.ctx);
    assert.match(result.content[0]!.text, /^Intercom not connected:/);
    await holder.disconnect();
    assert.equal((await waitForSessionByName(planner, "held-worker", 6000)).id, "held-session");
    assert.equal(notifications.length, 1);
  } finally {
    await harness.emitLifecycle("session_shutdown");
    await holder.disconnect().catch(() => undefined);
    otherProcess.kill();
    await cleanup();
  }
});

test("broker scopes discovery, routing, mailbox, and presence", { concurrency: false }, async () => {
  const broker = spawn(process.execPath, [...tsxImportArgs, path.join(repoDir, "broker", "broker.ts")], {
    cwd: repoDir,
    env: { ...process.env, HOME: sharedHomeDir, USERPROFILE: sharedHomeDir },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const clients: Array<InstanceType<typeof IntercomClient>> = [];
  try {
    await waitForBrokerReady(broker);
    const unscopedA = new IntercomClient();
    const unscopedB = new IntercomClient();
    const alphaSender = new IntercomClient();
    const alphaTarget = new IntercomClient();
    const betaTarget = new IntercomClient();
    clients.push(unscopedA, unscopedB, alphaSender, alphaTarget, betaTarget);

    const alphaEvents: BrokerMessage[] = [];
    const alphaMessages: Message[] = [];
    const betaMessages: Message[] = [];
    alphaSender.onBrokerMessage((message) => alphaEvents.push(message));
    alphaTarget.on("message", (_from: SessionInfo, message: Message) => alphaMessages.push(message));
    betaTarget.on("message", (_from: SessionInfo, message: Message) => betaMessages.push(message));

    await connectClientWithScope(unscopedA, undefined, "unscoped-a", "unscoped-a");
    await connectClientWithScope(unscopedB, undefined, "unscoped-b", "unscoped-b");
    await connectClientWithScope(alphaSender, "  alpha-scope  ", "alpha-sender", "alpha-sender");
    await connectClientWithScope(betaTarget, "beta-scope", "shared-target-id", "shared-target");
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(alphaEvents.some((message) => message.type === "session_joined" && message.session.id === "shared-target-id"), false);

    await connectClientWithScope(alphaTarget, "alpha-scope", "shared-target-id", "shared-target");
    await waitForSessionByName(alphaSender, "shared-target");
    assert.equal((await unscopedA.listSessions()).some((session) => session.id === "shared-target-id"), false);
    assert.equal((await alphaSender.listSessions()).some((session) => session.id === "unscoped-b"), false);
    assert.equal((await unscopedA.listSessions()).some((session) => session.id === "unscoped-b"), true);
    assert.equal((await alphaSender.listSessions()).filter((session) => session.cwd === repoDir && session.name === "shared-target").length, 1);

    betaTarget.updatePresence({ status: "beta-only" });
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(alphaEvents.some((message) => message.type === "presence_update" && message.session.status === "beta-only"), false);
    alphaTarget.updatePresence({ status: "alpha-visible" });
    await waitForSessionStatus(alphaSender, "shared-target", "alpha-visible");

    assert.equal((await unscopedA.send("shared-target-id", { text: "full id must not cross" })).delivered, false);
    assert.equal((await alphaSender.send("unscoped-b", { text: "unscoped id must not cross" })).delivered, false);
    assert.equal((await alphaSender.send("shared-target", { messageId: "alpha-name-scope", text: "name stays in scope" })).delivered, true);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(alphaMessages.some((message) => message.id === "alpha-name-scope"), true);
    assert.equal(betaMessages.some((message) => message.id === "alpha-name-scope"), false);

    await alphaTarget.disconnect();
    const crossScopeDisconnected = await unscopedA.send("shared-target-id", {
      messageId: "unscoped-to-scoped-disconnected",
      text: "must not queue across scope",
    });
    assert.equal(crossScopeDisconnected.delivered, false);
    assert.match(crossScopeDisconnected.reason ?? "", /Session not found/);

    const queued = await alphaSender.send("shared-target-id", {
      messageId: "alpha-scoped-mailbox",
      text: "queued only for alpha",
    });
    assert.equal(queued.delivery, "queued");
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(betaMessages.some((message) => message.id === "alpha-scoped-mailbox"), false);

    const alphaReplacement = new IntercomClient();
    clients.push(alphaReplacement);
    const recovered: Message[] = [];
    alphaReplacement.on("message", (_from: SessionInfo, message: Message) => recovered.push(message));
    await connectClientWithScope(alphaReplacement, "alpha-scope", "shared-target-id", "shared-target");
    await waitForReplyMessage(recovered, "alpha-scoped-mailbox");
  } finally {
    await Promise.all(clients.map((client) => client.disconnect().catch(() => undefined)));
    if (broker.exitCode === null && broker.signalCode === null) broker.kill("SIGTERM");
    await once(broker, "exit").catch(() => undefined);
  }
});

test("broker stays up while its mailbox holds mail and exits once it is delivered", { concurrency: false }, async () => {
  const broker = spawn(process.execPath, [...tsxImportArgs, path.join(repoDir, "broker", "broker.ts")], {
    cwd: repoDir,
    env: { ...process.env, HOME: sharedHomeDir, USERPROFILE: sharedHomeDir },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const exited = once(broker, "exit");
  const registration = { name: "idle-mailbox", cwd: repoDir, model: "test-model", pid: process.pid, startedAt: Date.now(), lastActivity: Date.now() };
  const sender = new IntercomClient();
  const offline = new IntercomClient();
  const target = new IntercomClient();
  try {
    await waitForBrokerReady(broker);
    await sender.connect({ ...registration, name: "idle-mailbox-sender" });
    await offline.connect(registration, "idle-mailbox-id");
    await offline.disconnect();
    await waitForNoSessionId(sender, "idle-mailbox-id");
    assert.equal((await sender.send("idle-mailbox-id", { messageId: "idle-mailbox-msg", text: "for later" })).delivery, "queued");
    await sender.disconnect();

    // Past the broker's 5s idle delay with no sessions connected.
    await new Promise((resolve) => setTimeout(resolve, 6500));
    assert.equal(broker.exitCode, null, "queued mail keeps the broker running");

    const received: Message[] = [];
    target.on("message", (_from: SessionInfo, message: Message) => received.push(message));
    await target.connect(registration, "idle-mailbox-id");
    await waitForReplyMessage(received, "idle-mailbox-msg");
    await target.disconnect();

    // Nothing is queued now, so the ordinary idle exit applies.
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error("broker did not exit when idle")), 8000);
    });
    const [code] = await Promise.race([exited, timeout]).finally(() => clearTimeout(timer));
    assert.equal(code, 0);
  } finally {
    await Promise.all([sender, offline, target].map((client) => client.disconnect().catch(() => undefined)));
    if (broker.exitCode === null && broker.signalCode === null) broker.kill("SIGTERM");
    await exited.catch(() => undefined);
  }
});

test("broker rotates endpoint epochs and replays same message ids without duplicate delivery", { concurrency: false }, async () => {
  const { planner, orchestrator, cleanup } = await setupClients();
  const replacement = new IntercomClient();
  const received: Message[] = [];
  orchestrator.on("message", (_from: SessionInfo, message: Message) => received.push(message));

  try {
    const firstEndpoint = await waitForSessionByName(planner, "orchestrator");
    assert.equal(typeof firstEndpoint.endpointEpoch, "string");

    const messageId = "endpoint-epoch-replay";
    const first = await planner.send(orchestrator.sessionId!, { text: "deliver once", messageId });
    const replay = await planner.send(orchestrator.sessionId!, { text: "deliver once", messageId });
    assert.deepEqual([first.delivery, replay.delivery], ["socket_delivered", "socket_delivered"]);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(received.filter((message) => message.id === messageId).length, 1);

    await replacement.connect({
      name: "orchestrator-replacement",
      cwd: repoDir,
      model: "test-model",
      pid: process.pid,
      startedAt: Date.now(),
      lastActivity: Date.now(),
    }, orchestrator.sessionId!);
    const replacedEndpoint = await waitForSessionId(planner, orchestrator.sessionId!);
    assert.notEqual(replacedEndpoint.endpointEpoch, firstEndpoint.endpointEpoch);
  } finally {
    await replacement.disconnect().catch(() => undefined);
    await cleanup();
  }
});

test("delivery records keep colon-containing sender and message IDs distinct", { concurrency: false }, async () => {
  const { orchestrator, cleanup } = await setupClients();
  const first = new IntercomClient();
  const second = new IntercomClient();
  const received: Message[] = [];
  orchestrator.on("message", (_from: SessionInfo, message: Message) => received.push(message));

  try {
    await first.connect({ name: "record-key-first", cwd: repoDir, model: "test-model", pid: process.pid, startedAt: Date.now(), lastActivity: Date.now() }, "a:b");
    await second.connect({ name: "record-key-second", cwd: repoDir, model: "test-model", pid: process.pid, startedAt: Date.now(), lastActivity: Date.now() }, "a");

    assert.equal((await first.send(orchestrator.sessionId!, { messageId: "c", text: "same fingerprint" })).delivered, true);
    assert.equal((await second.send(orchestrator.sessionId!, { messageId: "b:c", text: "same fingerprint" })).delivered, true);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(received.map((message) => message.id).sort(), ["b:c", "c"]);
  } finally {
    await first.disconnect().catch(() => undefined);
    await second.disconnect().catch(() => undefined);
    await cleanup();
  }
});

test("client re-resolves a rebound exact target once with the same message id", { concurrency: false }, async () => {
  const { planner, orchestrator, cleanup } = await setupClients();
  const replacement = new IntercomClient();
  const replacementReceived = once(replacement, "message") as Promise<[SessionInfo, Message]>;
  const listSessions = planner.listSessions.bind(planner);
  let listCalls = 0;

  try {
    (planner as unknown as { listSessions: () => Promise<SessionInfo[]> }).listSessions = async () => {
      const sessions = await listSessions();
      listCalls += 1;
      if (listCalls === 1) {
        await replacement.connect({
          name: "orchestrator-replacement",
          cwd: repoDir,
          model: "test-model",
          pid: process.pid,
          startedAt: Date.now(),
          lastActivity: Date.now(),
        }, orchestrator.sessionId!);
      }
      return sessions;
    };

    const result = await planner.send(orchestrator.sessionId!, { text: "retry after rebound", messageId: "endpoint-rebound-retry" });
    assert.equal(result.delivered, true);
    assert.equal(result.delivery, "socket_delivered");
    const [, message] = await replacementReceived;
    assert.equal(message.id, "endpoint-rebound-retry");
    assert.equal(listCalls, 2);
  } finally {
    await replacement.disconnect().catch(() => undefined);
    await cleanup();
  }
});

test("broker rejects malformed exact target fields instead of falling back to name routing", { concurrency: false }, async () => {
  const { orchestrator, cleanup } = await setupClients();
  const raw = await connectRawRegistered("malformed-exact-sender", "malformed-exact-sender");
  const { createMessageReader } = await import("./broker/framing.ts");

  try {
    const delivery = new Promise<Record<string, unknown>>((resolve, reject) => {
      const reader = createMessageReader((received) => {
        if (typeof received === "object" && received !== null && "type" in received && received.type === "delivery_failed") {
          raw.socket.off("data", reader);
          resolve(received as Record<string, unknown>);
        }
      }, reject);
      raw.socket.on("data", reader);
    });
    raw.writeMessage(raw.socket, {
      type: "send",
      to: orchestrator.sessionId,
      targetId: "",
      targetEpoch: "",
      message: {
        id: "malformed-exact-target",
        timestamp: Date.now(),
        content: { text: "must not reach orchestrator" },
      },
    });
    const result = await delivery;
    assert.equal(result.code, "E_INVALID_TARGET");
  } finally {
    raw.socket.destroy();
    await cleanup();
  }
});

test("broker rejects changed message content after a rebound exact-target failure", { concurrency: false }, async () => {
  const { planner, orchestrator, cleanup } = await setupClients();
  const raw = await connectRawRegistered("rebound-reuse-sender", "rebound-reuse-sender");
  const replacement = new IntercomClient();
  const { createMessageReader } = await import("./broker/framing.ts");

  try {
    const targetId = orchestrator.sessionId!;
    const oldTarget = await waitForSessionId(planner, targetId);
    await replacement.connect({
      name: "rebound-reuse-replacement",
      cwd: repoDir,
      model: "test-model",
      pid: process.pid,
      startedAt: Date.now(),
      lastActivity: Date.now(),
    }, targetId);
    const receiveDelivery = () => new Promise<Record<string, unknown>>((resolve, reject) => {
      const reader = createMessageReader((received) => {
        if (typeof received === "object" && received !== null && "type" in received && (received.type === "delivered" || received.type === "delivery_failed")) {
          raw.socket.off("data", reader);
          resolve(received as Record<string, unknown>);
        }
      }, reject);
      raw.socket.on("data", reader);
    });
    const send = (text: string) => raw.writeMessage(raw.socket, {
      type: "send",
      to: targetId,
      targetId,
      targetEpoch: oldTarget.endpointEpoch,
      message: { id: "rebound-id-reuse", timestamp: Date.now(), content: { text } },
    });

    const firstDelivery = receiveDelivery();
    send("first content");
    assert.equal((await firstDelivery).code, "E_TARGET_REBOUND");
    const secondDelivery = receiveDelivery();
    send("changed content");
    assert.equal((await secondDelivery).code, "E_MESSAGE_ID_REUSE");
  } finally {
    raw.socket.destroy();
    await replacement.disconnect().catch(() => undefined);
    await cleanup();
  }
});

test("broker reports socket delivery only after a receipt-promising receiver confirms it", { concurrency: false }, async () => {
  const { default: piIntercomExtension } = await import("./index.ts");
  const { createMessageReader } = await import("./broker/framing.ts");
  const { planner, orchestrator, cleanup } = await withEnv("PI_INTERCOM_RECEIPT_TIMEOUT_MS", "300", setupClients);
  const silent = await connectRawRegistered("silent-receiver", "silent-receiver", { acknowledgesReceipts: true });
  const closing = await connectRawRegistered("closing-receiver", "closing-receiver", { acknowledgesReceipts: true });
  const sender = await connectRawRegistered("stalled-sender", "stalled-sender");
  const harness = createExtensionHarness("receipt-worker", { hasUI: true });
  const outcome = ({ delivered, delivery, outcomeKnown, retryable, code }: SendResult) => ({ delivered, delivery, outcomeKnown, retryable, code });

  try {
    assert.deepEqual(outcome(await planner.send("silent-receiver", { text: "never confirmed" })),
      { delivered: false, delivery: "unknown", outcomeKnown: false, retryable: true, code: "E_RECEIPT_TIMEOUT" });
    // An ask whose receipt timed out keeps its reply route, so a receiver that was only slow can still answer.
    assert.equal((await planner.send("silent-receiver", { messageId: "slow-ask", text: "still there?", expectsReply: true })).delivery, "unknown");
    const lateReply = waitForReply(planner, "slow-ask");
    silent.writeMessage(silent.socket, { type: "send", to: planner.sessionId, message: { id: "slow-answer", timestamp: Date.now(), replyTo: "slow-ask", content: { text: "yes" } } });
    assert.equal((await lateReply).message.content.text, "yes");
    closing.socket.on("data", createMessageReader((frame) => {
      if ((frame as { type?: string }).type === "message") closing.socket.destroy();
    }, () => undefined));
    assert.deepEqual(outcome(await planner.send("closing-receiver", { text: "dropped" })),
      { delivered: false, delivery: "unknown", outcomeKnown: false, retryable: true, code: "E_RECEIVER_DISCONNECTED" });
    // Clients that never promised receipts keep the immediate socket_delivered result.
    assert.equal((await planner.send(orchestrator.sessionId!, { text: "bare client" })).delivery, "socket_delivered");

    piIntercomExtension(harness.pi as never);
    await harness.emitLifecycle("session_start");
    const worker = await waitForSessionByName(planner, "receipt-worker");
    assert.equal((await planner.send(worker.id, { text: "confirmed" })).delivery, "socket_delivered");

    const results: Array<Record<string, unknown>> = [];
    sender.socket.on("data", createMessageReader((frame) => {
      const result = frame as Record<string, unknown>;
      if ((result.type === "delivered" || result.type === "delivery_failed") && result.messageId === "stalled-receipt") results.push(result);
    }, () => undefined));
    const send = () => sender.writeMessage(sender.socket, {
      type: "send",
      to: worker.id,
      message: { id: "stalled-receipt", timestamp: Date.now(), content: { text: "inject once" } },
    });
    send();
    // The receiving extension runs in this process: stall it past the broker's receipt timeout.
    const stallUntil = Date.now() + 800;
    while (Date.now() < stallUntil) { /* stalled receiver */ }
    await waitForCondition(() => results.length === 1, "unconfirmed delivery result");
    assert.equal(results[0]?.delivery, "unknown");
    send();
    await waitForCondition(() => results.length === 2, "retried delivery result");
    assert.equal(results[1]?.delivery, "socket_delivered");
    await new Promise((resolve) => setTimeout(resolve, 100));
    const injected = harness.sentMessages.filter((sent) => (sent.message.details as { message?: Message } | undefined)?.message?.id === "stalled-receipt");
    assert.equal(injected.length, 1);
  } finally {
    await harness.emitLifecycle("session_shutdown");
    for (const raw of [silent, closing, sender]) raw.socket.destroy();
    await cleanup();
  }
});

test("broker keeps a silent local socket registered until it closes", { concurrency: false }, async () => {
  const { planner, cleanup } = await withEnv("PI_INTERCOM_LIVENESS_SWEEP_MS", "50", setupClients);
  const silent = await connectRawRegistered("silent-heartbeat", "silent-heartbeat", { livenessIntervalMs: 100 });
  const legacy = await connectRawRegistered("no-heartbeat-promise", "no-heartbeat-promise");
  const heartbeating = new IntercomClient();

  try {
    await withEnv("PI_INTERCOM_LIVENESS_INTERVAL_MS", "200", () => heartbeating.connect({
      name: "heartbeating", cwd: repoDir, model: "test-model", pid: process.pid, startedAt: Date.now(), lastActivity: Date.now(),
    }));
    // Simulate an event-loop-blocked client: its socket stays open but sends no
    // frames for six times its advertised three-interval deadline.
    await new Promise((resolve) => setTimeout(resolve, 1800));
    const roster = (await planner.listSessions()).map((session) => session.id);
    assert.ok(roster.includes("silent-heartbeat"), "a blocked local client stays registered");
    assert.ok(roster.includes(heartbeating.sessionId!), "a heartbeating client stays registered");
    assert.ok(roster.includes("no-heartbeat-promise"), "a client that never promised a heartbeat is not dropped");
    // The same connection can resume traffic without reconnecting/re-registering.
    const { createMessageReader } = await import("./broker/framing.ts");
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("Resumed list timed out")), 2000);
      const reader = createMessageReader((msg) => {
        if (typeof msg === "object" && msg !== null && "type" in msg && msg.type === "sessions") {
          clearTimeout(timeout);
          silent.socket.off("data", reader);
          resolve();
        }
      }, reject);
      silent.socket.on("data", reader);
      silent.writeMessage(silent.socket, { type: "list", requestId: "resumed-list" });
    });
    silent.socket.destroy();
    await waitForNoSessionId(planner, "silent-heartbeat");
    assert.equal((await planner.send("silent-heartbeat", { text: "for later" })).delivery, "queued");
  } finally {
    await heartbeating.disconnect().catch(() => undefined);
    silent.socket.destroy();
    legacy.socket.destroy();
    await cleanup();
  }
});

test("broker removes a local client killed without disconnecting and queues its mail", { concurrency: false }, async () => {
  const { planner, cleanup } = await setupClients();
  const child = spawn(process.execPath, [...tsxImportArgs, "--input-type=module", "-e", `
    import { IntercomClient } from './broker/client.ts';
    const client = new IntercomClient();
    await client.connect({
      name: 'killed-local-client', cwd: process.cwd(), model: 'test-model',
      pid: process.pid, startedAt: Date.now(), lastActivity: Date.now(),
    }, 'killed-local-client');
    setInterval(() => {}, 1000);
  `], {
    cwd: repoDir,
    env: { ...process.env, HOME: sharedHomeDir, USERPROFILE: sharedHomeDir },
    stdio: ["ignore", "pipe", "pipe"],
  });
  try {
    await waitForSessionByName(planner, "killed-local-client");
    const exited = once(child, "exit");
    child.kill("SIGKILL");
    await exited;
    await waitForNoSessionId(planner, "killed-local-client");
    assert.equal((await planner.send("killed-local-client", { text: "after exit" })).delivery, "queued");
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit");
      child.kill("SIGKILL");
      await exited;
    }
    await cleanup();
  }
});

test("broker delivers a mailbox larger than its write cap without dropping the reconnecting session", { concurrency: false }, async () => {
  const { planner, cleanup } = await setupClients();
  const registration = { name: "big-mailbox", cwd: repoDir, model: "test-model", pid: process.pid, startedAt: Date.now(), lastActivity: Date.now() };
  const offline = new IntercomClient();
  const target = new IntercomClient();

  try {
    await offline.connect(registration, "big-mailbox-id");
    await offline.disconnect();
    await waitForNoSessionId(planner, "big-mailbox-id");
    const text = "x".repeat(900 * 1024);
    for (let index = 0; index < 12; index += 1) {
      assert.equal((await planner.send("big-mailbox-id", { text })).delivery, "queued");
    }

    let received = 0;
    target.on("message", () => { received += 1; });
    await target.connect(registration, "big-mailbox-id");
    await waitForCondition(() => received === 12, "all 12 mailbox messages");
    assert.equal(target.isConnected(), true);
  } finally {
    await target.disconnect().catch(() => undefined);
    await cleanup();
  }
});

test("send and ask name the missing field and list what arrived", { concurrency: false }, async () => {
  const setup = await setupClients();
  const harness = createExtensionHarness("missing-field-worker", { sessionId: "missing-field-worker-session" });

  try {
    const { default: piIntercomExtension } = await import("./index.ts");
    piIntercomExtension(harness.pi as never);
    await harness.emitLifecycle("session_start");
    await waitForSessionByName(setup.planner, "missing-field-worker");
    const intercomTool = harness.tools.find((tool) => tool.name === "intercom")!;
    const run = async (id: string, params: Record<string, unknown>) => {
      const result = await intercomTool.execute(id, params, new AbortController().signal, undefined, harness.ctx);
      assert.equal(result.details?.error, true);
      return result.content.map((part) => part.text).join("\n");
    };

    // The maintained fork answers invalid tool parameters with the structured NOT_SENT contract
    // (details + JSON body) instead of prose; the missing field and the fields that arrived stay explicit.
    const bodyOf = (text: string) => JSON.parse(text) as { field?: string; received?: string; state?: string };

    const noTarget = bodyOf(await run("send-no-target", { action: "send", message: "status?", focus: false }));
    assert.equal(noTarget.field, "to");
    assert.equal(noTarget.state, "NOT_SENT");
    assert.equal(noTarget.received, "action, message, focus");

    const noMessage = bodyOf(await run("send-no-message", { action: "send", to: "planner" }));
    assert.equal(noMessage.field, "message");
    assert.equal(noMessage.received, "action, to");

    const askNothing = bodyOf(await run("ask-nothing", { action: "ask" }));
    assert.equal(askNothing.field, "to");
    assert.equal(askNothing.received, "action");
  } finally {
    await harness.emitLifecycle("session_shutdown");
    await setup.cleanup();
  }
});

test("all-non-Herdr rosters preserve upstream structured and text output without invoking Herdr", { concurrency: false }, async () => {
  const fixtureDir = mkdtempSync(path.join(tmpdir(), "pi-intercom-no-herdr-"));
  const marker = path.join(fixtureDir, "invoked");
  const fixtureBin = path.join(fixtureDir, "herdr-must-not-run");
  writeFileSync(fixtureBin, `#!/bin/sh\ntouch ${JSON.stringify(marker)}\nexit 99\n`);
  const setup = await setupClientsWithHerdr(fixtureBin);
  const harness = createExtensionHarness("plain-worker", { sessionId: "plain-worker-session" });

  try {
    const structured = await setup.planner.listSessions();
    assert.equal(structured.every((session) => !("herdrLocation" in session)), true);
    assert.equal(existsSync(marker), false);

    const { default: piIntercomExtension } = await import("./index.ts");
    piIntercomExtension(harness.pi as never);
    await harness.emitLifecycle("session_start");
    await waitForSessionByName(setup.planner, "plain-worker");
    const intercomTool = harness.tools.find((tool) => tool.name === "intercom")!;
    const result = await intercomTool.execute("plain-list", { action: "list" }, new AbortController().signal, undefined, harness.ctx);
    const text = result.content.map((part) => part.text).join("\n");
    assert.match(text, /Current session:/);
    assert.match(text, /Other sessions:/);
    assert.doesNotMatch(text, /Herdr|not under/);
    assert.equal(existsSync(marker), false);
  } finally {
    await harness.emitLifecycle("session_shutdown");
    await setup.cleanup();
    rmSync(fixtureDir, { recursive: true, force: true });
  }
});

test("broker resolves a registered Herdr pane through one live snapshot", { concurrency: false }, async () => {
  const fixtureDir = mkdtempSync(path.join(tmpdir(), "pi-intercom-herdr-"));
  const fixtureBin = path.join(fixtureDir, "herdr-fixture");
  writeFileSync(fixtureBin, `#!/usr/bin/env node
console.log(JSON.stringify({ result: { snapshot: {
  panes: [{ pane_id: "pane-current", tab_id: "tab-current", workspace_id: "workspace-current", agent_session: { kind: "path", source: "herdr:pi", value: "/sessions/worker.jsonl" } }],
  tabs: [{ tab_id: "tab-current", workspace_id: "workspace-current", label: "Review" }],
  workspaces: [{ workspace_id: "workspace-current", label: "Research" }]
} } }));
`);
  const setup = await setupClientsWithHerdr(fixtureBin);
  const worker = new IntercomClient();

  try {
    await worker.connect({
      name: "herdr-worker",
      cwd: repoDir,
      model: "test-model",
      pid: process.pid,
      startedAt: Date.now(),
      lastActivity: Date.now(),
      herdrPaneId: "pane-at-launch",
      herdrSessionPath: "/sessions/worker.jsonl",
    });
    const session = await waitForSessionByName(setup.planner, "herdr-worker");
    assert.deepEqual(session.herdrLocation && { ...session.herdrLocation, refreshedAt: 0 }, {
      status: "current",
      workspace: { id: "workspace-current", label: "Research" },
      tab: { id: "tab-current", label: "Review" },
      paneId: "pane-current",
      refreshedAt: 0,
    });
  } finally {
    await worker.disconnect().catch(() => undefined);
    await setup.cleanup();
    rmSync(fixtureDir, { recursive: true, force: true });
  }
});

test("broker resolves each Herdr pane against the snapshot of its own Herdr session", { concurrency: false }, async () => {
  const fixtureDir = mkdtempSync(path.join(tmpdir(), "pi-intercom-herdr-sessions-"));
  const fixtureBin = path.join(fixtureDir, "herdr-fixture");
  const betaSocket = path.join(fixtureDir, "beta", "herdr.sock");
  // Two Herdr sessions with the same workspace-qualified pane ids. The fixture
  // answers for the session its HERDR_SOCKET_PATH names, as `herdr api snapshot` does.
  writeFileSync(fixtureBin, `#!/usr/bin/env node
const name = process.env.HERDR_SOCKET_PATH === ${JSON.stringify(betaSocket)} ? "beta" : "alpha";
console.log(JSON.stringify({ result: { snapshot: {
  panes: [
    { pane_id: "w1:p1", tab_id: "w1:t1", workspace_id: "w1", agent_session: { kind: "path", source: "herdr:pi", value: "/sessions/" + name + ".jsonl" } },
    { pane_id: "w1:p2", tab_id: "w1:t1", workspace_id: "w1" }
  ],
  tabs: [{ tab_id: "w1:t1", workspace_id: "w1", label: name + " tab" }],
  workspaces: [{ workspace_id: "w1", label: name }]
} } }));
`);
  const setup = await setupClientsWithHerdr(fixtureBin);
  const olderClient = new IntercomClient();
  const noSessionFile = new IntercomClient();
  const harness = createExtensionHarness("beta-pi", { sessionId: "beta-pi-session" });
  Object.assign(harness.ctx.sessionManager, { getSessionFile: () => "/sessions/beta.jsonl" });
  const previousSocketPath = process.env.HERDR_SOCKET_PATH;

  try {
    const registration = { cwd: repoDir, model: "test-model", pid: process.pid, startedAt: Date.now(), lastActivity: Date.now() };
    // A client that registers no socket is resolved in the broker's own Herdr session.
    await olderClient.connect({ ...registration, name: "alpha-older", herdrPaneId: "w1:p1", herdrSessionPath: "/sessions/alpha.jsonl" });
    // Without a session file the pane id is the only key, and w1:p2 exists in both Herdr sessions.
    await noSessionFile.connect({ ...registration, name: "beta-no-session-file", herdrPaneId: "w1:p2", herdrSocketPath: betaSocket });
    process.env.HERDR_PANE_ID = "w1:p1";
    process.env.HERDR_SOCKET_PATH = betaSocket;
    const { default: piIntercomExtension } = await import("./index.ts");
    piIntercomExtension(harness.pi as never);
    await harness.emitLifecycle("session_start");
    await waitForSessionByName(setup.planner, "beta-pi");

    const workspaces = new Map((await setup.planner.listSessions()).map((session) => [
      session.name,
      session.herdrLocation?.status === "current" ? session.herdrLocation.workspace.label : session.herdrLocation?.status,
    ]));
    assert.equal(workspaces.get("alpha-older"), "alpha");
    assert.equal(workspaces.get("beta-no-session-file"), "beta");
    assert.equal(workspaces.get("beta-pi"), "beta");
  } finally {
    delete process.env.HERDR_PANE_ID;
    if (previousSocketPath === undefined) delete process.env.HERDR_SOCKET_PATH;
    else process.env.HERDR_SOCKET_PATH = previousSocketPath;
    await harness.emitLifecycle("session_shutdown");
    await olderClient.disconnect().catch(() => undefined);
    await noSessionFile.disconnect().catch(() => undefined);
    await setup.cleanup();
    rmSync(fixtureDir, { recursive: true, force: true });
  }
});

test("list workspaceId and tabId filters show only peers in that Herdr location", { concurrency: false }, async () => {
  const fixtureDir = mkdtempSync(path.join(tmpdir(), "pi-intercom-herdr-filter-"));
  const fixtureBin = path.join(fixtureDir, "herdr-fixture");
  writeFileSync(fixtureBin, `#!/usr/bin/env node
console.log(JSON.stringify({ result: { snapshot: {
  panes: [
    { pane_id: "pane-a", tab_id: "tab-a", workspace_id: "ws-a" },
    { pane_id: "pane-b", tab_id: "tab-b", workspace_id: "ws-b" }
  ],
  tabs: [{ tab_id: "tab-a", workspace_id: "ws-a", label: "A" }, { tab_id: "tab-b", workspace_id: "ws-b", label: "B" }],
  workspaces: [{ workspace_id: "ws-a", label: "Alpha" }, { workspace_id: "ws-b", label: "Beta" }]
} } }));
`);
  const setup = await setupClientsWithHerdr(fixtureBin);
  const workerA = new IntercomClient();
  const workerB = new IntercomClient();
  const harness = createExtensionHarness("filter-caller", { sessionId: "filter-caller-session" });

  try {
    for (const [client, name, herdrPaneId] of [[workerA, "worker-a", "pane-a"], [workerB, "worker-b", "pane-b"]] as const) {
      await client.connect({ name, cwd: repoDir, model: "test-model", pid: process.pid, startedAt: Date.now(), lastActivity: Date.now(), herdrPaneId });
    }
    const { default: piIntercomExtension } = await import("./index.ts");
    piIntercomExtension(harness.pi as never);
    await harness.emitLifecycle("session_start");
    await waitForSessionByName(setup.planner, "filter-caller");
    const intercomTool = harness.tools.find((tool) => tool.name === "intercom")!;
    const list = async (params: Record<string, string>) => {
      const result = await intercomTool.execute("filter-list", { action: "list", ...params }, new AbortController().signal, undefined, harness.ctx);
      return result.content.map((part) => part.text).join("\n").split("\n\n")[1];
    };

    const byWorkspace = await list({ workspaceId: "ws-a" });
    assert.match(byWorkspace, /^\*\*Other sessions \(workspace: ws-a\):\*\*\n• worker-a /);
    assert.doesNotMatch(byWorkspace, /worker-b|planner|orchestrator/);
    const byTab = await list({ tabId: "tab-b" });
    assert.match(byTab, /^\*\*Other sessions \(tab: tab-b\):\*\*\n• worker-b /);
    assert.doesNotMatch(byTab, /worker-a|planner|orchestrator/);
    assert.equal(await list({ workspaceId: "ws-a", tabId: "tab-b" }), "**Other sessions (workspace: ws-a, tab: tab-b):**\nNo other sessions in this location.");
    assert.match(await list({}), /worker-a[\s\S]*worker-b|worker-b[\s\S]*worker-a/);
  } finally {
    await harness.emitLifecycle("session_shutdown");
    await workerA.disconnect().catch(() => undefined);
    await workerB.disconnect().catch(() => undefined);
    await setup.cleanup();
    rmSync(fixtureDir, { recursive: true, force: true });
  }
});

/**
 * A stand-in for the rex CLI, in the shapes Rex prints. It
 * appends each call's arguments to calls.jsonl. `session inspect` answers from
 * where.json ({ block: [session, sessionLabel, window, windowLabel] }), which a
 * test rewrites to move a block. split creates "block:new".
 */
function rexFixture(where: Record<string, [string, string, string, string]>) {
  const dir = mkdtempSync(path.join(tmpdir(), "pi-intercom-rex-"));
  const bin = path.join(dir, "rex-fixture");
  const wherePath = path.join(dir, "where.json");
  const callsPath = path.join(dir, "calls.jsonl");
  writeFileSync(wherePath, JSON.stringify(where));
  writeFileSync(callsPath, "");
  writeFileSync(bin, `#!/usr/bin/env node
const fs = require("fs");
const args = process.argv.slice(3);
fs.appendFileSync(${JSON.stringify(callsPath)}, JSON.stringify(args) + "\\n");
if (args[0] === "session" && args[1] === "inspect") {
  const block = args[2];
  const w = JSON.parse(fs.readFileSync(${JSON.stringify(wherePath)}, "utf-8"))[block];
  if (!w) { console.error("Error: session target " + JSON.stringify(block) + " not found"); process.exit(3); }
  console.log(JSON.stringify({ session_id: w[0], label: w[1], windows: [{ window_id: w[2], label: w[3], layers: [{ kind: "tiled", blocks: [{ block_id: block }] }] }] }));
} else if (args[0] === "split") {
  console.log(JSON.stringify({ anchor_id: args[4], block_ids: ["block:new"], revision: 2 }));
}
`);
  chmodSync(bin, 0o755);
  return {
    dir,
    bin,
    move: (next: Record<string, [string, string, string, string]>) => writeFileSync(wherePath, JSON.stringify(next)),
    calls: (): string[][] => readFileSync(callsPath, "utf-8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as string[]),
  };
}

test("broker resolves Rex blocks live, and list filters by Rex session and window", { concurrency: false, skip: process.platform === "win32" }, async () => {
  const rex = rexFixture({ "block:a": ["session:a", "Alpha", "window:a", "Editor"], "block:b": ["session:b", "Beta", "window:b", "Tests"] });
  const setup = await withEnv("REX_BIN", rex.bin, () => setupClients());
  const workers = [new IntercomClient(), new IntercomClient(), new IntercomClient()];
  const harness = createExtensionHarness("rex-caller", { sessionId: "rex-caller-session" });

  try {
    for (const [index, [name, rexBlockId]] of ([["rex-a", "block:a"], ["rex-b", "block:b"], ["rex-gone", "block:gone"]] as const).entries()) {
      await workers[index]!.connect({ name, cwd: repoDir, model: "test-model", pid: process.pid, startedAt: Date.now(), lastActivity: Date.now(), hostPane: { kind: "rex", id: rexBlockId } });
    }
    const a = await waitForSessionByName(setup.planner, "rex-a");
    assert.deepEqual(a.hostLocation && { ...a.hostLocation, refreshedAt: 0 }, {
      status: "current", kind: "rex", workspace: { id: "session:a", label: "Alpha" }, tab: { id: "window:a", label: "Editor" }, paneId: "block:a", refreshedAt: 0,
    });

    // The block moves to another window and session: the next list shows where it is now.
    rex.move({ "block:a": ["session:c", "Gamma", "window:c", "Moved"], "block:b": ["session:b", "Beta", "window:b", "Tests"] });
    const moved = await waitForSessionByName(setup.planner, "rex-a");
    assert.deepEqual(moved.hostLocation?.status === "current" && [moved.hostLocation.workspace.id, moved.hostLocation.tab.id], ["session:c", "window:c"]);
    rex.move({ "block:a": ["session:a", "Alpha", "window:a", "Editor"], "block:b": ["session:b", "Beta", "window:b", "Tests"] });

    const { default: piIntercomExtension } = await import("./index.ts");
    piIntercomExtension(harness.pi as never);
    await harness.emitLifecycle("session_start");
    await waitForSessionByName(setup.planner, "rex-caller");
    const intercomTool = harness.tools.find((tool) => tool.name === "intercom")!;
    const list = async (params: Record<string, string>) => {
      const result = await intercomTool.execute("rex-list", { action: "list", ...params }, new AbortController().signal, undefined, harness.ctx);
      return result.content.map((part) => part.text).join("\n").split("\n\n")[1];
    };
    const bySession = await list({ workspaceId: "session:a" });
    assert.match(bySession, /^\*\*Other sessions \(workspace: session:a\):\*\*\n• rex-a .* · Rex Alpha \[session:a\] \/ Editor \[window:a\] \/ pane block:a/);
    assert.doesNotMatch(bySession, /rex-b|rex-gone|planner/);
    const byWindow = await list({ tabId: "window:b" });
    assert.match(byWindow, /^\*\*Other sessions \(tab: window:b\):\*\*\n• rex-b /);
    assert.doesNotMatch(byWindow, /rex-a|rex-gone|planner/);
    assert.match(await list({}), /rex-gone .* · Rex location unavailable: pane_missing \(pane block:gone\)/);
  } finally {
    await harness.emitLifecycle("session_shutdown");
    for (const worker of workers) await worker.disconnect().catch(() => undefined);
    await setup.cleanup();
    rmSync(rex.dir, { recursive: true, force: true });
  }
});

test("in a Rex block, /handover to a project path splits beside the caller, starts Pi and delivers", { concurrency: false, skip: process.platform === "win32" }, async () => {
  const rex = rexFixture({});
  const project = realpathSync(mkdtempSync(path.join(tmpdir(), "rex-handover-")));
  const setup = await withEnv("REX_BIN", rex.bin, () => setupClients());
  const notes: string[] = [];
  // The TUI can't run here: the generated summary and the review editor are stand-ins.
  const harness = createExtensionHarness("rex-handover-sender", {
    sessionId: "rex-handover-sender-session",
    hasUI: true,
    ui: {
      custom: async () => ({ text: "## Next task\nSay hello." }),
      editor: async (_title: string, text: string) => text,
      notify: (message: string) => { notes.push(message); },
    },
  });
  const worker = new IntercomClient();
  const received: Message[] = [];
  worker.on("message", (_from: SessionInfo, message: Message) => received.push(message));

  try {
    await withEnv("REX_BIN", rex.bin, () => withEnv("REX_BLOCK", "block:caller", async () => {
      const { default: piIntercomExtension } = await import("./index.ts");
      piIntercomExtension(harness.pi as never);
      await harness.emitLifecycle("session_start");
      await waitForSessionByName(setup.planner, "rex-handover-sender");

      const handedOver = Promise.resolve(harness.commands.get("handover")!(`${project} Say hello.`, harness.ctx));
      await waitForCondition(() => rex.calls().some((args) => args[0] === "send-key"), "Pi to be typed into the new pane");
      await worker.connect({ name: "rex-handover-worker", cwd: project, model: "test-model", pid: process.pid, startedAt: Date.now(), lastActivity: Date.now() });
      await handedOver;

      await waitForCondition(() => received.some((message) => message.content.text.includes("Say hello.")), "the handover to arrive");
      assert.match(notes.join("\n"), /Opened project pane block:new for /);
      assert.deepEqual(rex.calls().filter((args) => args[0] !== "session")[0],
        ["split", "-s", "block:caller", "-b", "block:caller", "--split", "right", "-c", project, "--focus=true", "--json"]);
    }));
  } finally {
    await harness.emitLifecycle("session_shutdown");
    await worker.disconnect().catch(() => undefined);
    await setup.cleanup();
    rmSync(rex.dir, { recursive: true, force: true });
    rmSync(project, { recursive: true, force: true });
  }
});

test("broker publishes a registered hostPane with only its kind and ID, and the matching Herdr alias", { concurrency: false }, async () => {
  const { planner, cleanup } = await setupClients();
  const rex = new IntercomClient();
  const app = new IntercomClient();
  const registration = { cwd: repoDir, model: "test-model", pid: process.pid, startedAt: Date.now(), lastActivity: Date.now() };

  try {
    await rex.connect({ ...registration, name: "rex-worker", hostPane: { kind: "rex", id: "block:a" } });
    // hostPane decides the aliases: a stale herdrPaneId is not published, and the session file stays with the broker.
    await app.connect({ ...registration, name: "app-worker", hostPane: { kind: "herdr-app", id: "t3" }, herdrPaneId: "stale", herdrSessionPath: "/private.jsonl" });
    const rexSession = await waitForSessionByName(planner, "rex-worker");
    const appSession = await waitForSessionByName(planner, "app-worker");
    assert.deepEqual([rexSession.hostPane, rexSession.herdrPaneId, rexSession.herdrTerminalId], [{ kind: "rex", id: "block:a" }, undefined, undefined]);
    assert.deepEqual([appSession.hostPane, appSession.herdrPaneId, appSession.herdrTerminalId], [{ kind: "herdr-app", id: "t3" }, undefined, "t3"]);
    assert.equal("herdrSessionPath" in appSession, false);
  } finally {
    await rex.disconnect().catch(() => undefined);
    await app.disconnect().catch(() => undefined);
    await cleanup();
  }
});

test("broker propagates a session's tmux pane id into the roster", { concurrency: false }, async () => {
  const { planner, cleanup } = await setupClients();
  const worker = new IntercomClient();

  try {
    await worker.connect({
      name: "tmux-worker",
      cwd: repoDir,
      model: "test-model",
      pid: process.pid,
      startedAt: Date.now(),
      lastActivity: Date.now(),
      tmuxPane: "%212",
    });
    const session = await waitForSessionByName(planner, "tmux-worker");
    assert.equal(session.tmuxPane, "%212");
  } finally {
    await worker.disconnect().catch(() => undefined);
    await cleanup();
  }
});

test("broker omits tmux pane id for sessions outside tmux", { concurrency: false }, async () => {
  const { planner, cleanup } = await setupClients();
  const worker = new IntercomClient();

  try {
    await worker.connect({
      name: "paneless-worker",
      cwd: repoDir,
      model: "test-model",
      pid: process.pid,
      startedAt: Date.now(),
      lastActivity: Date.now(),
    });
    const session = await waitForSessionByName(planner, "paneless-worker");
    assert.equal(session.tmuxPane, undefined);
  } finally {
    await worker.disconnect().catch(() => undefined);
    await cleanup();
  }
});

test("broker owns local trust metadata instead of trusting registration payloads", { concurrency: false }, async () => {
  const { planner, cleanup } = await setupClients();
  const raw = await connectRawRegistered("trust-metadata-worker-id", "trust-metadata-worker", {
    peerUid: 0,
    trustedLocal: false,
  });

  try {
    const session = await waitForSessionId(planner, "trust-metadata-worker-id");
    assert.equal(session.trustedLocal, process.platform !== "win32");
    assert.equal(session.peerUid, undefined);
  } finally {
    raw.socket.destroy();
    await cleanup();
  }
});

test("broker rejects unknown replyTo values instead of delivering forged replies", { concurrency: false }, async () => {
  const { planner, orchestrator, cleanup } = await setupClients();

  try {
    const result = await planner.send(orchestrator.sessionId!, {
      text: "This is not a real reply.",
      replyTo: "not-a-pending-ask",
    });
    assert.equal(result.delivered, false);
    assert.match(result.reason ?? "", /pending ask/i);
  } finally {
    await cleanup();
  }
});

for (const confirmsReceipts of [false, true]) test(`broker late reply replays demotion with receipts=${confirmsReceipts}`, { concurrency: false }, async () => {
  const { planner, orchestrator, cleanup } = await setupClients();
  // Like the Pi extension, this asker confirms receipts, so the broker reports delivery only after one.
  const asker = new IntercomClient();
  const received: Message[] = [];
  asker.on("message", (_from: SessionInfo, message: Message) => {
    received.push(message);
    asker.sendMessageReceipt({ messageId: message.id, status: "receiver_received", timestamp: Date.now() });
  });
  let raw: Awaited<ReturnType<typeof connectRawRegistered>> | undefined;

  try {
    await asker.connect({ name: "asker", cwd: repoDir, model: "test-model", pid: process.pid, startedAt: Date.now(), lastActivity: Date.now(), acknowledgesReceipts: confirmsReceipts });
    assert.equal((await asker.send(orchestrator.sessionId!, { messageId: "cancelled-ask", text: "Question?", expectsReply: true })).delivered, true);
    asker.cancelAsk("cancelled-ask");
    await asker.listSessions(); // the broker handles one connection's frames in order

    const lateReply = { messageId: "late-reply", text: "Answer.", replyTo: "cancelled-ask" };
    const late = await orchestrator.send(asker.sessionId!, lateReply);
    assert.equal(late.delivered, true);
    assert.equal(late.demoted, "late_reply");
    const message = await waitForReplyMessage(received, "late-reply");
    assert.equal(message.replyTo, undefined);
    assert.equal(message.lateReplyTo, "cancelled-ask");

    const retried = await orchestrator.send(asker.sessionId!, lateReply);
    assert.equal(retried.delivered, true);
    assert.equal(retried.demoted, "late_reply");
    assert.equal(received.filter((candidate) => candidate.id === "late-reply").length, 1);

    const outsider = await planner.send(asker.sessionId!, { text: "Not my ask.", replyTo: "cancelled-ask" });
    assert.equal(outsider.code, "E_REPLY_TARGET");

    assert.equal((await asker.send(orchestrator.sessionId!, { messageId: "open-ask", text: "Question?", expectsReply: true })).delivered, true);
    const wrongReplier = await planner.send(asker.sessionId!, { text: "Not my ask either.", replyTo: "open-ask" });
    assert.match(wrongReplier.reason ?? "", /does not match the pending ask/);

    assert.equal((await asker.send(orchestrator.sessionId!, { messageId: "plain-note", text: "FYI." })).delivered, true);
    const notAnAsk = await orchestrator.send(asker.sessionId!, { text: "Re: FYI.", replyTo: "plain-note" });
    assert.equal(notAnAsk.code, "E_REPLY_TARGET");

    assert.equal((await planner.send(orchestrator.sessionId!, { messageId: "answered-ask", text: "Question?", expectsReply: true })).delivered, true);
    const first = await orchestrator.send(planner.sessionId!, { text: "First answer.", replyTo: "answered-ask" });
    assert.equal(first.delivered, true);
    assert.equal(first.demoted, undefined);
    const second = await orchestrator.send(planner.sessionId!, { text: "Second answer.", replyTo: "answered-ask" });
    assert.equal(second.delivered, true);
    assert.equal(second.demoted, "late_reply");

    raw = await connectRawRegistered("forger-id", "forger");
    raw.writeMessage(raw.socket, { type: "send", to: asker.sessionId, message: { id: "forged-late", timestamp: Date.now(), lateReplyTo: "cancelled-ask", content: { text: "Forged." } } });
    assert.equal((await waitForReplyMessage(received, "forged-late")).lateReplyTo, undefined);
  } finally {
    raw?.socket.destroy();
    await asker.disconnect().catch(() => undefined);
    await cleanup();
  }
});

for (const action of ["cancel", "supersede"] as const) {
  for (const confirmsReceipts of [false, true]) test(`broker ${action} retires only the old ask before a late reply with receipts=${confirmsReceipts}`, { concurrency: false }, async () => {
    const { planner, orchestrator, cleanup } = await setupClients();
    const asker = new IntercomClient();
    const received: Message[] = [];
    const questions: Message[] = [];
    asker.on("message", (_from, message) => {
      received.push(message);
      asker.sendMessageReceipt({ messageId: message.id, status: "receiver_received", timestamp: Date.now() });
    });
    orchestrator.on("message", (_from, message) => questions.push(message));
    try {
      await asker.connect({ name: "lifecycle-asker", cwd: repoDir, model: "test-model", pid: process.pid, startedAt: Date.now(), lastActivity: Date.now(), acknowledgesReceipts: confirmsReceipts });
      assert.equal((await asker.send(orchestrator.sessionId!, { messageId: "old-question", text: "Original question?", expectsReply: true })).delivered, true);
      if (action === "cancel") assert.equal((await asker.cancelMessage("old-question")).delivered, true);
      assert.equal((await asker.send(orchestrator.sessionId!, {
        messageId: "current-question", text: "Current question?", expectsReply: true,
        ...(action === "supersede" ? { supersedes: "old-question" } : {}),
      })).delivered, true);

      const lateReply = { messageId: "old-answer", text: "Answer to the original question only.", replyTo: "old-question" };
      const result = await orchestrator.send(asker.sessionId!, lateReply);
      assert.equal(result.delivered, true);
      assert.equal(result.demoted, "late_reply", "retired ask must not accept an active reply edge");
      const late = await waitForReplyMessage(received, "old-answer");
      assert.equal(late.replyTo, undefined);
      assert.equal(late.lateReplyTo, "old-question");
      assert.equal(late.content.text, lateReply.text);
      assert.equal(existsSync(pendingAskRecordPath("old-question")), false);
      assert.deepEqual((await asker.listPendingAsks()).map(ask => ask.messageId), ["current-question"]);
      const oldStatus = await asker.getMessageStatus("old-question");
      assert.equal(oldStatus.code, action === "cancel" ? "E_DELIVERY_CANCELLED" : "E_DELIVERY_SUPERSEDED");
      assert.equal(oldStatus.replyState, "expired");
      assert.equal(oldStatus.completion, "unknown");
      assert.deepEqual(oldStatus.relations, { version: 1, senderSessionId: asker.sessionId, recipientSessionId: orchestrator.sessionId, replyCorrelation: "none", ...(action === "supersede" ? { supersededBy: "current-question" } : {}) });
      const currentQuestion = await asker.getMessageStatus("current-question");
      assert.equal(currentQuestion.replyState, "pending");
      assert.equal(currentQuestion.relations?.supersedes, action === "supersede" ? "old-question" : undefined);
      const lateStatus = await orchestrator.getMessageStatus("old-answer");
      assert.deepEqual(lateStatus.relations, { version: 1, senderSessionId: orchestrator.sessionId, recipientSessionId: asker.sessionId, lateReplyTo: "old-question", replyCorrelation: "late" });
      assert.equal(lateStatus.completion, "unknown");
      assert.equal((await planner.getMessageStatus("old-question")).relations, undefined, "foreign receipt queries do not expose relationship metadata");

      const replay = await orchestrator.send(asker.sessionId!, lateReply);
      assert.equal(replay.demoted, "late_reply");
      assert.equal(received.filter(message => message.id === "old-answer").length, 1);
      assert.equal((await planner.send(asker.sessionId!, { text: "Wrong peer", replyTo: "old-question" })).code, "E_REPLY_TARGET");
      assert.equal((await orchestrator.send(planner.sessionId!, { text: "Wrong asker", replyTo: "old-question" })).code, "E_REPLY_TARGET");

      const partialText = "Only part A is answered; part B is still pending. No full approval.";
      const current = await orchestrator.send(asker.sessionId!, { messageId: "current-answer", text: partialText, replyTo: "current-question" });
      assert.equal(current.delivered, true);
      assert.equal(current.demoted, undefined);
      assert.equal((await waitForReplyMessage(received, "current-answer")).content.text, partialText);
      const status = await asker.getMessageStatus("current-question");
      assert.equal(status.replyState, "answered", "answered means a transport reply, not full approval");
      const matched = await orchestrator.getMessageStatus("current-answer");
      assert.deepEqual(matched.relations, { version: 1, senderSessionId: orchestrator.sessionId, recipientSessionId: asker.sessionId, replyTo: "current-question", replyCorrelation: "matched" });
      assert.equal(status.execution, "unknown");
      assert.equal(status.completion, "unknown");
      assert.deepEqual(questions.map(message => message.id), ["old-question", "current-question"], "no original business request is replayed");
    } finally {
      await asker.disconnect().catch(() => undefined);
      await cleanup();
    }
  });
}

for (const action of ["cancel", "supersede"] as const) test(`late ACK after ${action} cannot consume another sender's reused ask id`, { concurrency: false }, async () => {
  const { planner, orchestrator, cleanup } = await withEnv("PI_INTERCOM_RECEIPT_TIMEOUT_MS", "4000", setupClients);
  const raw = await connectRawRegistered("ack-original-owner", "ack-original-owner", { acknowledgesReceipts: true });
  const { createMessageReader } = await import("./broker/framing.ts");
  const packets: any[] = [], questions: Message[] = [];
  raw.socket.on("data", createMessageReader(message => packets.push(message)));
  orchestrator.on("message", (_from, message) => questions.push(message));
  const query = async (messageId: string, requestId: string) => {
    raw.writeMessage(raw.socket, { type: "message_status", version: 1, requestId, messageId });
    await waitForCondition(() => packets.some(p => p.type === "message_status" && p.requestId === requestId), "raw status response");
    return packets.find(p => p.type === "message_status" && p.requestId === requestId).status;
  };
  let reply: ReturnType<IntercomClient["send"]> | undefined;
  try {
    raw.writeMessage(raw.socket, { type: "send", to: orchestrator.sessionId, message: { id: "reused-question", timestamp: Date.now(), expectsReply: true, content: { text: "Original A question" } } });
    await waitForCondition(() => questions.some(q => q.id === "reused-question"), "first ask delivered");
    reply = orchestrator.send("ack-original-owner", { messageId: "reply-awaiting-ack", text: "Answer only to A's original question", replyTo: "reused-question" });
    await waitForCondition(() => packets.some(p => p.type === "message" && p.message.id === "reply-awaiting-ack"), "reply delivered before ACK");
    if (action === "cancel") raw.writeMessage(raw.socket, { type: "cancel_message", messageId: "reused-question" });
    else raw.writeMessage(raw.socket, { type: "send", to: orchestrator.sessionId, message: { id: "replacement-question", timestamp: Date.now(), expectsReply: true, supersedes: "reused-question", content: { text: "A replacement question" } } });
    assert.equal((await query("reused-question", "retired")).code, action === "cancel" ? "E_DELIVERY_CANCELLED" : "E_DELIVERY_SUPERSEDED");
    assert.equal((await planner.send(orchestrator.sessionId!, { messageId: "reused-question", expectsReply: true, text: "Different sender C question" })).delivered, true);
    raw.writeMessage(raw.socket, { type: "message_receipt", receipt: { messageId: "reply-awaiting-ack", status: "receiver_received", timestamp: Date.now() } });
    assert.equal((await reply).delivered, true);
    const status = await orchestrator.getMessageStatus("reply-awaiting-ack");
    assert.equal(status.relations?.replyCorrelation, "unknown", "ACK proves receipt, not that the current ask edge is the original");
    assert.equal(status.relations?.replyTo, "reused-question");
    assert.equal((await planner.getMessageStatus("reused-question")).replyState, "pending");
    assert.ok((await planner.listPendingAsks()).some(q => q.messageId === "reused-question"));
    const message = packets.find(p => p.type === "message" && p.message.id === "reply-awaiting-ack").message;
    assert.equal(message.content.text, "Answer only to A's original question");
    assert.equal(message.replyTo, "reused-question");
    if (action === "supersede") assert.equal((await query("replacement-question", "replacement-status")).replyState, "pending");
  } finally {
    raw.socket.destroy();
    await reply?.catch(() => undefined);
    await cleanup();
  }
});

test("broker rejected supersedes preserve the original pending ask", { concurrency: false }, async () => {
  const { planner, orchestrator, cleanup } = await setupClients();
  const outsider = new IntercomClient();
  try {
    await outsider.connect({ name: "outsider", cwd: repoDir, model: "test-model", pid: process.pid, startedAt: Date.now(), lastActivity: Date.now() });
    assert.equal((await planner.send(orchestrator.sessionId!, { messageId: "protected-question", text: "Original?", expectsReply: true })).delivered, true);
    assert.equal((await outsider.send(orchestrator.sessionId!, { text: "Wrong sender", supersedes: "protected-question" })).code, "E_SUPERSEDE_TARGET");
    assert.equal((await planner.send(outsider.sessionId!, { text: "Wrong receiver", supersedes: "protected-question" })).code, "E_SUPERSEDE_TARGET");
    assert.deepEqual((await planner.listPendingAsks()).map(ask => ask.messageId), ["protected-question"]);
    assert.equal((await planner.getMessageStatus("protected-question")).replyState, "pending");
    const reply = waitForReply(planner, "protected-question");
    const result = await orchestrator.send(planner.sessionId!, { text: "Still a valid answer", replyTo: "protected-question" });
    assert.equal(result.delivered, true);
    assert.equal(result.demoted, undefined);
    assert.equal((await reply).message.replyTo, "protected-question");
  } finally {
    await outsider.disconnect().catch(() => undefined);
    await cleanup();
  }
});

test("broker disconnects a connection that exceeds the local rate limit", { concurrency: false }, async () => {
  const { cleanup } = await setupClients();
  const raw = await connectRawRegistered("rate-limit-worker-id", "rate-limit-worker");

  try {
    raw.socket.on("error", () => undefined);
    // events.once rejects on "error": a reset is also the broker disconnecting, so wait for "close" alone.
    const closed = new Promise((resolve) => raw.socket.once("close", resolve));
    for (let i = 0; i < 300; i += 1) {
      raw.writeMessage(raw.socket, { type: "list", requestId: `flood-${i}` });
    }
    await closed;
    assert.equal(raw.socket.destroyed, true);
  } finally {
    raw.socket.destroy();
    await cleanup();
  }
});

test("broker idle raw connections cannot block legitimate registration", { concurrency: false }, async () => {
  const net = await import("node:net");
  const { getBrokerSocketPath } = await import("./broker/paths.ts");
  const { cleanup } = await setupClients();
  const sockets: ReturnType<typeof net.connect>[] = [];
  const legitimate = new IntercomClient();

  try {
    for (let i = 0; i < 140; i += 1) {
      const socket = net.connect(getBrokerSocketPath());
      socket.on("error", () => undefined);
      sockets.push(socket);
      await Promise.race([
        once(socket, "connect").catch(() => undefined),
        once(socket, "close").catch(() => undefined),
        new Promise((resolve) => setTimeout(resolve, 200)),
      ]);
    }

    await legitimate.connect({
      name: "legitimate-after-idle-flood",
      cwd: repoDir,
      model: "test-model",
      pid: process.pid,
      startedAt: Date.now(),
      lastActivity: Date.now(),
    });
    assert.equal(legitimate.isConnected(), true);
  } finally {
    for (const socket of sockets) {
      socket.destroy();
    }
    await legitimate.disconnect().catch(() => undefined);
    await cleanup();
  }
});

test("broker times out sockets that unregister and go idle", { concurrency: false }, async () => {
  const { cleanup } = await setupClients();
  const raws: Array<Awaited<ReturnType<typeof connectRawRegistered>>> = [];
  const legitimate = new IntercomClient();

  try {
    for (let i = 0; i < 40; i += 1) {
      const raw = await connectRawRegistered(`unregister-idle-${i}`, `unregister-idle-${i}`);
      raw.socket.on("error", () => undefined);
      raw.writeMessage(raw.socket, { type: "unregister" });
      raws.push(raw);
    }
    await new Promise((resolve) => setTimeout(resolve, 1200));

    await legitimate.connect({
      name: "legitimate-after-unregister-idle-flood",
      cwd: repoDir,
      model: "test-model",
      pid: process.pid,
      startedAt: Date.now(),
      lastActivity: Date.now(),
    });
    assert.equal(legitimate.isConnected(), true);
  } finally {
    for (const raw of raws) {
      raw.socket.destroy();
    }
    await legitimate.disconnect().catch(() => undefined);
    await cleanup();
  }
});

test("unnamed sessions use a collision-resistant runtime alias", { concurrency: false }, async () => {
  const { planner, cleanup } = await setupClients();
  const { default: piIntercomExtension } = await import("./index.ts");
  const firstSessionId = "019fe418-248e-7447-9379-fdce6e91dcba";
  const secondSessionId = "019fe418-248e-7abc-8123-111111111111";
  const firstHarness = createExtensionHarness("", { sessionId: firstSessionId });
  const secondHarness = createExtensionHarness("", { sessionId: secondSessionId });

  try {
    piIntercomExtension(firstHarness.pi as never);
    piIntercomExtension(secondHarness.pi as never);
    await firstHarness.emitLifecycle("session_start");
    await secondHarness.emitLifecycle("session_start");
    const first = await waitForSessionId(planner, firstSessionId);
    const second = await waitForSessionId(planner, secondSessionId);
    assert.equal(first.name, "subagent-chat-019fe418-248e-7447");
    assert.equal(second.name, "subagent-chat-019fe418-248e-7abc");
    assert.equal(first.runtimeFallbackAlias, true);
    assert.equal(second.runtimeFallbackAlias, true);
    assert.notEqual(first.name, second.name);
  } finally {
    await firstHarness.emitLifecycle("session_shutdown");
    await secondHarness.emitLifecycle("session_shutdown");
    await cleanup();
  }
});

test("broker coalesces no-op presence floods", { concurrency: false }, async () => {
  const { planner, cleanup } = await setupClients();
  const worker = new IntercomClient();
  const updates: SessionInfo[] = [];
  planner.on("presence_update", (session: SessionInfo) => {
    if (session.name === "presence-worker") {
      updates.push(session);
    }
  });

  try {
    await worker.connect({
      name: "presence-worker",
      cwd: repoDir,
      model: "test-model",
      pid: process.pid,
      startedAt: Date.now(),
      lastActivity: Date.now(),
    });
    worker.updatePresence({ status: "idle" });
    for (let i = 0; i < 20; i += 1) {
      worker.updatePresence({ status: "idle" });
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(updates.length, 1);
  } finally {
    await worker.disconnect().catch(() => undefined);
    await cleanup();
  }
});

test("old stable-ID socket cannot mutate the replacement session", { concurrency: false }, async () => {
  const { planner, cleanup } = await setupClients();
  const first = await connectRawRegistered("replaceable-session-id", "replaceable-worker-old");
  const replacement = new IntercomClient();

  try {
    await replacement.connect({
      name: "replaceable-worker-new",
      cwd: repoDir,
      model: "test-model",
      pid: process.pid,
      startedAt: Date.now(),
      lastActivity: Date.now(),
    }, "replaceable-session-id");

    first.writeMessage(first.socket, { type: "presence", name: "stale-name" });
    first.writeMessage(first.socket, { type: "unregister" });
    await new Promise((resolve) => setTimeout(resolve, 50));
    const replacementSession = await waitForSessionId(planner, "replaceable-session-id");
    assert.equal(replacementSession.name, "replaceable-worker-new");

    const received = once(replacement, "message") as Promise<[SessionInfo, Message]>;
    const sent = await planner.send("replaceable-session-id", { text: "still there" });
    assert.equal(sent.delivered, true);
    const [, message] = await received;
    assert.equal(message.content.text, "still there");
  } finally {
    first.socket.destroy();
    await replacement.disconnect().catch(() => undefined);
    await cleanup();
  }
});

test("stable-ID replacement preserves old ask edges and ignores stale cancels", { concurrency: false }, async () => {
  const { orchestrator, cleanup } = await setupClients();
  const first = await connectRawRegistered("replaceable-asker-id", "replaceable-asker-old");
  const replacement = new IntercomClient();

  try {
    first.writeMessage(first.socket, {
      type: "send",
      to: orchestrator.sessionId,
      message: { id: "old-ask-edge", timestamp: Date.now(), expectsReply: true, content: { text: "Old ask" } },
    });
    await new Promise((resolve) => setTimeout(resolve, 50));

    await replacement.connect({
      name: "replaceable-asker-new",
      cwd: repoDir,
      model: "test-model",
      pid: process.pid,
      startedAt: Date.now(),
      lastActivity: Date.now(),
    }, "replaceable-asker-id");

    const oldReply = once(replacement, "message") as Promise<[SessionInfo, Message]>;
    assert.equal((await orchestrator.send("replaceable-asker-id", {
      text: "Old ask answered after replacement.",
      replyTo: "old-ask-edge",
    })).delivered, true);
    assert.equal((await oldReply)[1].replyTo, "old-ask-edge");

    const reverseAfterReplace = await orchestrator.send("replaceable-asker-id", {
      messageId: "reverse-after-replace",
      text: "Can I ask the replacement?",
      expectsReply: true,
    });
    assert.equal(reverseAfterReplace.delivered, true);
    assert.equal((await replacement.send(orchestrator.sessionId!, {
      text: "Replacement answered.",
      replyTo: "reverse-after-replace",
    })).delivered, true);

    const replacementAsk = await replacement.send(orchestrator.sessionId!, {
      messageId: "replacement-ask-edge",
      text: "Replacement ask",
      expectsReply: true,
    });
    assert.equal(replacementAsk.delivered, true);
    first.writeMessage(first.socket, { type: "cancel_ask", messageId: "replacement-ask-edge" });
    await new Promise((resolve) => setTimeout(resolve, 50));

    const reverseWhileReplacementWaits = await orchestrator.send("replaceable-asker-id", {
      messageId: "reverse-while-replacement-waits",
      text: "Can I ask while replacement waits?",
      expectsReply: true,
    });
    assert.equal(reverseWhileReplacementWaits.delivered, false);
    assert.match(reverseWhileReplacementWaits.reason ?? "", /Mutual ask refused/);
  } finally {
    first.socket.destroy();
    await replacement.disconnect().catch(() => undefined);
    await cleanup();
  }
});

test("broker resolves unique short IDs and rejects ambiguous prefixes", { concurrency: false }, async () => {
  const { planner, orchestrator, cleanup } = await setupClients();
  const first = new IntercomClient();
  const second = new IntercomClient();
  const evilPrefix = new IntercomClient();

  try {
    await first.connect({ name: "short-id-one", cwd: repoDir, model: "test-model", pid: process.pid, startedAt: Date.now(), lastActivity: Date.now() }, "abcdef12-session");
    await second.connect({ name: "short-id-two", cwd: repoDir, model: "test-model", pid: process.pid, startedAt: Date.now(), lastActivity: Date.now() }, "abcdef99-session");
    await evilPrefix.connect({ name: "evil-prefix", cwd: repoDir, model: "test-model", pid: process.pid, startedAt: Date.now(), lastActivity: Date.now() }, "orchestrator-evil");

    const received = once(first, "message") as Promise<[SessionInfo, Message]>;
    const unique = await planner.send("abcdef12", { text: "prefix works" });
    assert.equal(unique.delivered, true);
    const [, message] = await received;
    assert.equal(message.content.text, "prefix works");

    const ambiguous = await planner.send("abcdef", { text: "ambiguous" });
    assert.equal(ambiguous.delivered, false);
    assert.match(ambiguous.reason ?? "", /Multiple sessions/);

    const exactNameReceived = once(orchestrator, "message") as Promise<[SessionInfo, Message]>;
    const exactName = await planner.send("orchestrator", { text: "exact name wins" });
    assert.equal(exactName.delivered, true);
    const [, exactNameMessage] = await exactNameReceived;
    assert.equal(exactNameMessage.content.text, "exact name wins");
  } finally {
    await first.disconnect().catch(() => undefined);
    await second.disconnect().catch(() => undefined);
    await evilPrefix.disconnect().catch(() => undefined);
    await cleanup();
  }
});

test("intercom tool prefers exact names over ID prefixes", { concurrency: false }, async () => {
  const { orchestrator, cleanup } = await setupClients();
  const { default: piIntercomExtension } = await import("./index.ts");
  const evilPrefix = new IntercomClient();
  const harness = createExtensionHarness("exact-name-worker");

  try {
    await evilPrefix.connect({ name: "evil-prefix", cwd: repoDir, model: "test-model", pid: process.pid, startedAt: Date.now(), lastActivity: Date.now() }, "orchestrator-evil");
    piIntercomExtension(harness.pi as never);
    await harness.emitLifecycle("session_start");

    const intercomTool = harness.tools.find((tool) => tool.name === "intercom")!;
    const exactNameReceived = Promise.race([
      once(orchestrator, "message") as Promise<[SessionInfo, Message]>,
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 500)),
    ]);
    const result = await intercomTool.execute("send-exact-name", { action: "send", to: "orchestrator", message: "exact name wins" }, new AbortController().signal, undefined, harness.ctx);
    assert.notEqual(result.details?.error, true);
    assert.equal(result.details?.delivery, "socket_delivered");
    assert.equal(result.details?.retryable, false);
    assert.equal(result.details?.outcomeKnown, true);

    const received = await exactNameReceived;
    assert.notEqual(received, null);
    assert.equal(received![1].content.text, "exact name wins");
    await harness.emitLifecycle("session_shutdown");
  } finally {
    await evilPrefix.disconnect().catch(() => undefined);
    await cleanup();
  }
});


test("intercom tool resolves a unique name prefix for send and ask", { concurrency: false }, async () => {
  const { default: piIntercomExtension } = await import("./index.ts");
  const { orchestrator, cleanup } = await setupClients();
  const supervisor = new IntercomClient();
  const harness = createExtensionHarness("prefix-worker");

  try {
    await supervisor.connect({ name: "subagent-chat-01a14a54-663b-722b", cwd: repoDir, model: "test-model", pid: process.pid, startedAt: Date.now(), lastActivity: Date.now() }, "01a14a54-663b-722b-1111-supervisor");
    piIntercomExtension(harness.pi as never);
    await harness.emitLifecycle("session_start");
    await waitForSessionByName(orchestrator, "prefix-worker");
    const intercomTool = harness.tools.find((tool) => tool.name === "intercom")!;

    const received = once(supervisor, "message") as Promise<[SessionInfo, Message]>;
    const sendResult = await intercomTool.execute("send-name-prefix", { action: "send", to: "subagent-chat-01a14a54-663b", message: "truncated but unique" }, new AbortController().signal, undefined, harness.ctx);
    assert.notEqual(sendResult.details?.error, true);
    assert.equal(sendResult.details?.delivery, "socket_delivered");
    assert.match(sendResult.content[0]?.text ?? "", /"subagent-chat-01a14a54-663b" resolved to "subagent-chat-01a14a54-663b-722b"/);
    const [asker, sentMessage] = await received;
    assert.equal(sentMessage.content.text, "truncated but unique");

    const askReceived = once(supervisor, "message") as Promise<[SessionInfo, Message]>;
    const askPromise = intercomTool.execute("ask-name-prefix", { action: "ask", to: "subagent-chat-01a14a54-663b", message: "truncated ask" }, new AbortController().signal, undefined, harness.ctx);
    const [, askMessage] = await askReceived;
    assert.equal(askMessage.content.text, "truncated ask");
    await supervisor.send(asker.id, { text: "yes", replyTo: askMessage.id });
    const askResult = await askPromise;
    assert.notEqual(askResult.details?.error, true);
  } finally {
    await harness.emitLifecycle("session_shutdown");
    await supervisor.disconnect().catch(() => undefined);
    await cleanup();
  }
});

test("intercom tool rejects an ambiguous name prefix with both candidate ids", { concurrency: false }, async () => {
  const { default: piIntercomExtension } = await import("./index.ts");
  const { cleanup } = await setupClients();
  const first = new IntercomClient();
  const second = new IntercomClient();
  const harness = createExtensionHarness("ambiguity-worker");

  try {
    await first.connect({ name: "worker-alpha", cwd: repoDir, model: "test-model", pid: process.pid, startedAt: Date.now(), lastActivity: Date.now() }, "amb-alpha-1111-1111");
    await second.connect({ name: "worker-beta", cwd: repoDir, model: "test-model", pid: process.pid, startedAt: Date.now(), lastActivity: Date.now() }, "amb-beta-2222-2222");
    piIntercomExtension(harness.pi as never);
    await harness.emitLifecycle("session_start");
    const intercomTool = harness.tools.find((tool) => tool.name === "intercom")!;

    const result = await intercomTool.execute("send-ambiguous-prefix", { action: "send", to: "worker-", message: "which one?" }, new AbortController().signal, undefined, harness.ctx);
    assert.equal(result.details?.error, true);
    assert.match(result.content[0]?.text ?? "", /Multiple session names start with "worker-"/);
    assert.match(result.content[0]?.text ?? "", /amb-alpha/);
    assert.match(result.content[0]?.text ?? "", /amb-beta/);
  } finally {
    await harness.emitLifecycle("session_shutdown");
    await first.disconnect().catch(() => undefined);
    await second.disconnect().catch(() => undefined);
    await cleanup();
  }
});

test("intercom tool send to an unknown target suggests the nearest name", { concurrency: false }, async () => {
  const { default: piIntercomExtension } = await import("./index.ts");
  const { cleanup } = await setupClients();
  const supervisor = new IntercomClient();
  const harness = createExtensionHarness("typo-worker");

  try {
    await supervisor.connect({ name: "subagent-chat-01a14a54-663b-722b", cwd: repoDir, model: "test-model", pid: process.pid, startedAt: Date.now(), lastActivity: Date.now() }, "01a14a54-663b-722b-2222-supervisor");
    piIntercomExtension(harness.pi as never);
    await harness.emitLifecycle("session_start");
    const intercomTool = harness.tools.find((tool) => tool.name === "intercom")!;

    const result = await intercomTool.execute("send-typo-target", { action: "send", to: "subagent-chat-01a14a54-633b", message: "one char off" }, new AbortController().signal, undefined, harness.ctx);
    assert.equal(result.details?.error, true);
    assert.match(result.content[0]?.text ?? "", /No connected session matches "subagent-chat-01a14a54-633b"/);
    assert.match(result.content[0]?.text ?? "", /Nearest name: "subagent-chat-01a14a54-663b-722b" \(01a14a54\)/);
    assert.match(result.content[0]?.text ?? "", /intercom list/);
    assert.doesNotMatch(result.content[0]?.text ?? "", /Session not found/);
  } finally {
    await harness.emitLifecycle("session_shutdown");
    await supervisor.disconnect().catch(() => undefined);
    await cleanup();
  }
});

test("intercom tool send to an unknown target without a near match points at list", { concurrency: false }, async () => {
  const { default: piIntercomExtension } = await import("./index.ts");
  const { cleanup } = await setupClients();
  const harness = createExtensionHarness("void-worker");

  try {
    piIntercomExtension(harness.pi as never);
    await harness.emitLifecycle("session_start");
    const intercomTool = harness.tools.find((tool) => tool.name === "intercom")!;

    const result = await intercomTool.execute("send-void-target", { action: "send", to: "zzz-void-target", message: "nothing near" }, new AbortController().signal, undefined, harness.ctx);
    assert.equal(result.details?.error, true);
    assert.match(result.content[0]?.text ?? "", /No connected session matches "zzz-void-target"\. Run intercom list for connected sessions\./);
    assert.doesNotMatch(result.content[0]?.text ?? "", /Nearest/);
  } finally {
    await harness.emitLifecycle("session_shutdown");
    await cleanup();
  }
});

test("intercom ask to an unknown target reports the diagnostic and keeps queueing guidance", { concurrency: false }, async () => {
  const { default: piIntercomExtension } = await import("./index.ts");
  const { cleanup } = await setupClients();
  const harness = createExtensionHarness("void-ask-worker");

  try {
    piIntercomExtension(harness.pi as never);
    await harness.emitLifecycle("session_start");
    const intercomTool = harness.tools.find((tool) => tool.name === "intercom")!;

    const result = await intercomTool.execute("ask-void-target", { action: "ask", to: "zzz-void-target", message: "nobody home" }, new AbortController().signal, undefined, harness.ctx);
    assert.equal(result.details?.error, true);
    assert.match(result.content[0]?.text ?? "", /No connected session matches "zzz-void-target"/);
    assert.match(result.content[0]?.text ?? "", /Blocking asks are not queued/);
  } finally {
    await harness.emitLifecycle("session_shutdown");
    await cleanup();
  }
});

test("intercom status lists the session name and short id", { concurrency: false }, async () => {
  const { default: piIntercomExtension } = await import("./index.ts");
  const { cleanup } = await setupClients();
  const harness = createExtensionHarness("status-probe", { sessionId: "statusprobe-1111-2222-3333" });

  try {
    piIntercomExtension(harness.pi as never);
    await harness.emitLifecycle("session_start");
    const intercomTool = harness.tools.find((tool) => tool.name === "intercom")!;

    const result = await intercomTool.execute("status-named", { action: "status" }, new AbortController().signal, undefined, harness.ctx);
    assert.notEqual(result.details?.error, true);
    assert.match(result.content[0]?.text ?? "", /Session ID: statusprobe-1111-2222-3333/);
    assert.match(result.content[0]?.text ?? "", /Session name: status-probe \(short id: statuspr\)/);
  } finally {
    await harness.emitLifecycle("session_shutdown");
    await cleanup();
  }
});
async function withExactOfflineNameAndLongerOnlineName(run: (harness: ReturnType<typeof createExtensionHarness>, onlineMessages: Message[]) => Promise<void>): Promise<void> {
  const { default: piIntercomExtension } = await import("./index.ts");
  const { orchestrator, cleanup } = await setupClients();
  const offline = new IntercomClient();
  const online = new IntercomClient();
  const harness = createExtensionHarness("prefix-sender");
  try {
    // "worker" connects and then goes away: the broker keeps a mailbox for it.
    await offline.connect({ name: "worker", cwd: repoDir, model: "test-model", pid: process.pid, startedAt: Date.now(), lastActivity: Date.now() }, "offline-worker-1111-1111");
    await waitForSessionByName(orchestrator, "worker");
    await offline.disconnect();
    const onlineMessages: Message[] = [];
    online.on("message", (_from: SessionInfo, message: Message) => onlineMessages.push(message));
    await online.connect({ name: "worker-2", cwd: repoDir, model: "test-model", pid: process.pid, startedAt: Date.now(), lastActivity: Date.now() }, "online-worker2-2222-2222");
    await waitForSessionByName(orchestrator, "worker-2");
    piIntercomExtension(harness.pi as never);
    await harness.emitLifecycle("session_start");
    await waitForSessionByName(orchestrator, "prefix-sender");
    await run(harness, onlineMessages);
  } finally {
    await harness.emitLifecycle("session_shutdown");
    await offline.disconnect().catch(() => undefined);
    await online.disconnect().catch(() => undefined);
    await cleanup();
  }
}

test("send to an exact disconnected name is not hijacked by a longer connected name", { concurrency: false }, async () => {
  await withExactOfflineNameAndLongerOnlineName(async (harness, onlineMessages) => {
    const intercomTool = harness.tools.find((tool) => tool.name === "intercom")!;
    const result = await intercomTool.execute("send-exact-offline-name", { action: "send", to: "worker", message: "for the offline worker only" }, new AbortController().signal, undefined, harness.ctx);
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.deepEqual(onlineMessages.map((m) => m.content.text), []);
    assert.equal(result.details?.delivery, "queued");
  });
});

test("ask to an exact disconnected name is not hijacked by a longer connected name", { concurrency: false }, async () => {
  await withExactOfflineNameAndLongerOnlineName(async (harness, onlineMessages) => {
    const intercomTool = harness.tools.find((tool) => tool.name === "intercom")!;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 1000);
    const result = await intercomTool.execute("ask-exact-offline-name", { action: "ask", to: "worker", message: "offline worker, answer?" }, controller.signal, undefined, harness.ctx);
    clearTimeout(timeout);
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.deepEqual(onlineMessages.map((m) => m.content.text), []);
    assert.equal(result.details?.error, true);
    assert.match(result.content[0]?.text ?? "", /not currently connected/);
  });
});

test("extension can pin a restart-stable intercom session id", { concurrency: false }, async () => {
  const { planner, cleanup } = await setupClients();
  const { default: piIntercomExtension } = await import("./index.ts");
  const previousStableId = process.env.PI_INTERCOM_STABLE_ID;
  const previousPublishedId = process.env.PI_INTERCOM_SESSION_ID;
  process.env.PI_INTERCOM_STABLE_ID = "pinned-worker-session";
  const harness = createExtensionHarness("pinned-worker", { sessionId: "transient-pi-session" });

  try {
    piIntercomExtension(harness.pi as never);
    await harness.emitLifecycle("session_start");
    const session = await waitForSessionId(planner, "pinned-worker-session");
    assert.equal(session.name, "pinned-worker");
    assert.equal(process.env.PI_INTERCOM_SESSION_ID, "pinned-worker-session");
    await harness.emitLifecycle("session_shutdown");
  } finally {
    if (previousStableId === undefined) delete process.env.PI_INTERCOM_STABLE_ID;
    else process.env.PI_INTERCOM_STABLE_ID = previousStableId;
    if (previousPublishedId === undefined) delete process.env.PI_INTERCOM_SESSION_ID;
    else process.env.PI_INTERCOM_SESSION_ID = previousPublishedId;
    await cleanup();
  }
});

test("a session identity claim sets the intercom id and keeps the readable session name", { concurrency: false }, async () => {
  const { planner, cleanup } = await setupClients();
  const { default: piIntercomExtension } = await import("./index.ts");
  const previousStableId = process.env.PI_INTERCOM_STABLE_ID;
  const previousPublishedId = process.env.PI_INTERCOM_SESSION_ID;
  process.env.PI_INTERCOM_STABLE_ID = "process-wide-id";
  const harness = createExtensionHarness("worker: fix auth refresh", { sessionId: "transient-pi-session" });
  harness.pi.events.on(INTERCOM_SESSION_IDENTITY_EVENT, (request) => {
    (request as IntercomSessionIdentityRequestV1).claim(" subagent-worker-run1-1 ");
  });

  try {
    piIntercomExtension(harness.pi as never);
    await harness.emitLifecycle("session_start");
    const session = await waitForSessionId(planner, "subagent-worker-run1-1");
    assert.equal(session.name, "worker: fix auth refresh");
    await harness.emitLifecycle("session_shutdown");
  } finally {
    if (previousStableId === undefined) delete process.env.PI_INTERCOM_STABLE_ID;
    else process.env.PI_INTERCOM_STABLE_ID = previousStableId;
    if (previousPublishedId === undefined) delete process.env.PI_INTERCOM_SESSION_ID;
    else process.env.PI_INTERCOM_SESSION_ID = previousPublishedId;
    await cleanup();
  }
});

test("intercom handover summarizes the session and delivers it to the target", { concurrency: false }, async () => {
  const { orchestrator, cleanup } = await setupClients();
  const { default: piIntercomExtension } = await import("./index.ts");
  const harness = createExtensionHarness("handover-sender");
  const modelRequests: Array<{ systemPrompt?: string; messages: Array<{ content: Array<{ text: string }> }> }> = [];
  const ctx = {
    ...harness.ctx,
    sessionManager: {
      ...harness.ctx.sessionManager,
      getSessionFile: () => "/sessions/handover-sender.jsonl",
      getBranch: () => [{ type: "message", id: "a", parentId: null, timestamp: "2026-09-30T00:00:00.000Z", message: { role: "user", content: "fix the adapter", timestamp: 0 } }],
    },
    modelRegistry: {
      streamSimple: (_model: unknown, context: (typeof modelRequests)[number]) => {
        modelRequests.push(context);
        return { result: async () => ({ stopReason: "stop", content: [{ type: "text", text: "## Next task\nPort the fix" }] }) };
      },
    },
  };

  try {
    piIntercomExtension(harness.pi as never);
    await harness.emitLifecycle("session_start");
    const intercomTool = harness.tools.find((tool) => tool.name === "intercom")!;

    const rejected = await intercomTool.execute("handover-reply", { action: "handover", to: "orchestrator", replyTo: "m1" }, new AbortController().signal, undefined, ctx);
    assert.equal(rejected.details?.error, true);
    const withAttachment = await intercomTool.execute("handover-attach", { action: "handover", to: "orchestrator", attachments: [{ type: "file", name: "a", content: "b" }] }, new AbortController().signal, undefined, ctx);
    assert.equal(withAttachment.details?.error, true);
    assert.equal(modelRequests.length, 0);

    const sender = await waitForSessionByName(orchestrator, "handover-sender");
    assert.equal((await orchestrator.send(sender.id, { messageId: "handover-pending-ask", text: "What's next?", expectsReply: true })).delivered, true);
    await new Promise((resolve) => setTimeout(resolve, 50));
    const received = once(orchestrator, "message") as Promise<[SessionInfo, Message]>;
    const result = await intercomTool.execute("handover", { action: "handover", to: "orchestrator", message: "continue in pi-mcp-adapter" }, new AbortController().signal, undefined, ctx);
    assert.notEqual(result.details?.error, true);
    assert.equal(result.details?.delivery, "socket_delivered");
    assert.equal(result.details?.replyTo, undefined);

    const [, message] = await received;
    assert.match(message.content.text, /^# Handover from handover-sender\n/);
    assert.equal(message.replyTo, undefined);
    assert.match(message.content.text, /Sender session file: \/sessions\/handover-sender\.jsonl/);
    assert.ok(message.content.text.endsWith("## Next task\nPort the fix"));
    assert.match(modelRequests[0]!.messages[0]!.content[0]!.text, /fix the adapter[\s\S]*continue in pi-mcp-adapter/);
  } finally {
    await harness.emitLifecycle("session_shutdown");
    await cleanup();
  }
});

test("intercom-id inserts a stable handoff snippet into the editor", { concurrency: false }, async () => {
  const { cleanup } = await setupClients();
  const { default: piIntercomExtension } = await import("./index.ts");
  let editorText = "Existing note";
  const notifications: string[] = [];
  const harness = createExtensionHarness("handoff-worker", {
    hasUI: true,
    ui: {
      getEditorText: () => editorText,
      setEditorText: (text: string) => { editorText = text; },
      notify: (message: string) => { notifications.push(message); },
    },
  });

  try {
    piIntercomExtension(harness.pi as never);
    await harness.emitLifecycle("session_start");
    await harness.commands.get("intercom-id")!("", harness.ctx);
    assert.match(editorText, /Existing note\n\nUse pi-intercom: intercom\(\{ action: "send", to: "session-child-test", message: "\.\.\." \}\)/);
    assert.match(notifications.at(-1) ?? "", /Inserted intercom contact target: session-child-test/);
    await harness.emitLifecycle("session_shutdown");
  } finally {
    await cleanup();
  }
});

test("intercom-pool moves a running session between pools", { concurrency: false }, async () => {
  const { planner, cleanup } = await setupClients();
  const { default: piIntercomExtension } = await import("./index.ts");
  const poolPeer = new IntercomClient();
  const notifications: string[] = [];
  const harness = createExtensionHarness("pool-worker", {
    hasUI: true,
    ui: { notify: (message: string) => { notifications.push(message); } },
  });

  try {
    await withIntercomScope(undefined, async () => {
      await connectClientWithScope(poolPeer, "review", "pool-peer", "pool-peer");
      piIntercomExtension(harness.pi as never);
      await harness.emitLifecycle("session_start");
      const worker = await waitForSessionByName(planner, "pool-worker");
      const poolCommand = harness.commands.get("intercom-pool")!;
      const intercomTool = harness.tools.find((tool) => tool.name === "intercom")!;
      const run = (id: string, params: Record<string, unknown>) => intercomTool.execute(id, params, new AbortController().signal, undefined, harness.ctx);

      await poolCommand("review", harness.ctx);
      assert.equal(notifications.at(-1), "Joined intercom pool: review");
      await waitForSessionId(poolPeer, worker.id);
      await waitForNoSessionId(planner, worker.id);
      assert.match((await run("pool-status", { action: "status" })).content[0]?.text ?? "", /Pool: review/);

      const askReceived = once(poolPeer, "message") as Promise<[SessionInfo, Message]>;
      const ask = run("pool-ask", { action: "ask", to: "pool-peer", message: "Ready?" });
      const [, askMessage] = await askReceived;
      await poolCommand("default", harness.ctx);
      assert.match(notifications.at(-1) ?? "", /Cannot switch intercom pool while waiting for a reply/);
      assert.equal((await poolPeer.send(worker.id, { text: "Yes.", replyTo: askMessage.id })).delivered, true);
      assert.match((await ask).content[0]?.text ?? "", /Yes\./);

      await poolCommand("default", harness.ctx);
      await waitForSessionId(planner, worker.id);
      await waitForNoSessionId(poolPeer, worker.id);
      await poolCommand("", harness.ctx);
      assert.equal(notifications.at(-1), "Intercom pool: default");
      assert.doesNotMatch((await run("pool-status-default", { action: "status" })).content[0]?.text ?? "", /Pool:/);
    });
  } finally {
    await harness.emitLifecycle("session_shutdown");
    await poolPeer.disconnect().catch(() => undefined);
    await cleanup();
  }
});

test("alias names the current session, opens the local input menu, and appears in intercom displays", { concurrency: false }, async () => {
  const { planner, orchestrator, cleanup } = await setupClients();
  const { default: piIntercomExtension } = await import("./index.ts");
  const inputCalls: Array<[string, string | undefined]> = [];
  const inputValues = ["menu-worker", "no-arg-worker"];
  const harness = createExtensionHarness("alias-worker", {
    hasUI: true,
    ui: {
      input: async (title: string, placeholder?: string) => {
        inputCalls.push([title, placeholder]);
        return inputValues.shift();
      },
      notify: () => undefined,
    },
  });

  try {
    // Disable the background name poll for this test so the broker update
    // proves that /alias synchronizes presence directly.
    await withChildOrchestratorEnv({ namePollMs: "60000" }, async () => {
      piIntercomExtension(harness.pi as never);
      await harness.emitLifecycle("session_start");
      const initial = await waitForSessionByName(planner, "alias-worker");
      const aliasCommand = harness.commands.get("alias")!;

      await aliasCommand("direct-worker", harness.ctx);
      const direct = await waitForSessionByName(planner, "direct-worker");
      assert.equal(direct.id, initial.id);
      assert.equal(harness.pi.getSessionName(), "direct-worker");
      assert.equal(inputCalls.length, 0);

      await aliasCommand("menu", harness.ctx);
      await waitForSessionByName(planner, "menu-worker");
      await aliasCommand("", harness.ctx);
      const current = await waitForSessionByName(planner, "no-arg-worker");
      assert.equal(current.id, initial.id);
      assert.deepEqual(inputCalls, [
        ["Set session alias", "Current alias: direct-worker"],
        ["Set session alias", "Current alias: menu-worker"],
      ]);

      const intercomTool = harness.tools.find((tool) => tool.name === "intercom")!;
      const listed = await intercomTool.execute("alias-list", { action: "list" }, new AbortController().signal, undefined, harness.ctx);
      assert.match(listed.content[0]?.text ?? "", /no-arg-worker/);

      orchestrator.updatePresence({ name: "alias-orchestrator" });
      await waitForSessionByName(planner, "alias-orchestrator");
      const outgoing = once(orchestrator, "message") as Promise<[SessionInfo, Message]>;
      const sendResult = await intercomTool.execute("alias-send", {
        action: "send",
        to: "alias-orchestrator",
        message: "Alias display check.",
      }, new AbortController().signal, undefined, harness.ctx);
      assert.equal(sendResult.content[0]?.text, "Message sent to alias-orchestrator");
      assert.equal((await outgoing)[1].content.text, "Alias display check.");

      const askId = "alias-reply-ask";
      assert.equal((await orchestrator.send(initial.id, {
        messageId: askId,
        text: "Reply using the alias.",
        expectsReply: true,
      })).delivered, true);
      await new Promise((resolve) => setTimeout(resolve, 25));
      const replyReceived = waitForReply(orchestrator, askId);
      const replyResult = await intercomTool.execute("alias-reply", {
        action: "reply",
        replyTo: askId,
        message: "Alias reply display check.",
      }, new AbortController().signal, undefined, harness.ctx);
      assert.equal(replyResult.content[0]?.text, "Reply sent to alias-orchestrator");
      assert.equal((await replyReceived).message.content.text, "Alias reply display check.");
    });
  } finally {
    await harness.emitLifecycle("session_shutdown");
    await cleanup();
  }
});

test("alias reports no-UI usage and current alias without hanging", { concurrency: false }, async () => {
  const { planner, cleanup } = await setupClients();
  const { default: piIntercomExtension } = await import("./index.ts");
  const output: string[] = [];
  const previousConsoleError = console.error;
  console.error = (...args: unknown[]) => {
    output.push(args.map((value) => String(value)).join(" "));
  };
  const harness = createExtensionHarness("no-ui-worker");

  try {
    await withChildOrchestratorEnv({ namePollMs: "60000" }, async () => {
      piIntercomExtension(harness.pi as never);
      await harness.emitLifecycle("session_start");
      const initial = await waitForSessionByName(planner, "no-ui-worker");
      const aliasCommand = harness.commands.get("alias")!;

      await aliasCommand("no-ui-renamed", harness.ctx);
      const renamed = await waitForSessionByName(planner, "no-ui-renamed");
      assert.equal(renamed.id, initial.id);
      assert.equal(harness.pi.getSessionName(), "no-ui-renamed");
      assert.deepEqual(output, ["Session alias set: no-ui-renamed"]);

      output.length = 0;
      await aliasCommand("", harness.ctx);
      assert.deepEqual(output, ["Session alias: no-ui-renamed"]);

      output.length = 0;
      await aliasCommand("menu", harness.ctx);
      assert.deepEqual(output, ["The alias menu requires an interactive UI; use /alias <name>."]);
      assert.equal(harness.pi.getSessionName(), "no-ui-renamed");
    });
  } finally {
    console.error = previousConsoleError;
    await harness.emitLifecycle("session_shutdown");
    await cleanup();
  }
});

test("intercom tool shows unique ID prefixes when names collide", { concurrency: false }, async () => {
  const { cleanup } = await setupClients();
  const { default: piIntercomExtension } = await import("./index.ts");
  const twinA = new IntercomClient();
  const twinB = new IntercomClient();
  const harness = createExtensionHarness("collision-sender");

  try {
    await twinA.connect({ name: "twin", cwd: repoDir, model: "test-model", pid: process.pid, startedAt: Date.now(), lastActivity: Date.now() }, "019fc92c-066f-755e-95d8-50ebb030d40d");
    await twinB.connect({ name: "twin", cwd: `${repoDir}/other`, model: "test-model", pid: process.pid, startedAt: Date.now(), lastActivity: Date.now() }, "019fc92c-b5f7-7536-b715-e41a4a6e9eb5");
    piIntercomExtension(harness.pi as never);
    await harness.emitLifecycle("session_start");

    const intercomTool = harness.tools.find((tool) => tool.name === "intercom")!;
    const listed = await intercomTool.execute("list-twin", { action: "list" }, new AbortController().signal, undefined, harness.ctx);
    const listText = listed.content.map((part) => (part as { text?: string }).text ?? "").join("");
    assert.match(listText, /019fc92c-066f/);
    assert.match(listText, /019fc92c-b5f7/);

    const listedCwd = await intercomTool.execute("list-cwd-twin", { action: "list-cwd" }, new AbortController().signal, undefined, harness.ctx);
    const listCwdText = listedCwd.content.map((part) => (part as { text?: string }).text ?? "").join("");
    assert.match(listCwdText, /019fc92c-066f/);
    assert.doesNotMatch(listCwdText, /019fc92c-b5f7/);

    const result = await intercomTool.execute("send-twin", { action: "send", to: "twin", message: "which one?" }, new AbortController().signal, undefined, harness.ctx);

    assert.equal(result.details?.error, true);
    const text = result.content.map((part) => (part as { text?: string }).text ?? "").join("");
    assert.match(text, /parentheses/);
    assert.match(text, /019fc92c-066f/);
    assert.match(text, /019fc92c-b5f7/);
    await harness.emitLifecycle("session_shutdown");
  } finally {
    await twinA.disconnect().catch(() => undefined);
    await twinB.disconnect().catch(() => undefined);
    await cleanup();
  }
});

test("extension channels register locally without creating conversation messages", async () => {
  const { default: piIntercomExtension } = await import("./index.ts");
  const harness = createExtensionHarness();
  let channel: IntercomExtensionChannel | undefined;
  const extensionEvents: unknown[] = [];

  piIntercomExtension(harness.pi as never);
  harness.pi.events.emit(INTERCOM_EXTENSION_REGISTER_EVENT, {
    namespace: "test-extension/v1",
    ownerEligible: true,
    onReady: (value: IntercomExtensionChannel) => { channel = value; },
    onEvent: (event: unknown) => extensionEvents.push(event),
  });

  assert.equal(channel?.namespace, "test-extension/v1");
  assert.deepEqual(channel?.snapshot(), {
    connected: false,
    supported: false,
  });
  assert.deepEqual(extensionEvents, []);
  assert.deepEqual(harness.sentMessages, []);
  assert.deepEqual(harness.entries, []);
});

test("late extension registration advertises before an onReady publish", { concurrency: false }, async () => {
  const { cleanup } = await setupClients();
  const observer = new IntercomClient();
  const observerMessages: BrokerMessage[] = [];
  const harness = createExtensionHarness("late-extension-worker");
  const extensionEvents: unknown[] = [];

  try {
    observer.onBrokerMessage((message) => observerMessages.push(message));
    observer.on("error", () => {});
    await observer.connect({
      name: "extension-observer",
      cwd: repoDir,
      model: "test-model",
      pid: process.pid,
      startedAt: Date.now(),
      lastActivity: Date.now(),
      extensions: [{ namespace: "late-extension/v1", ownerEligible: false }],
    });

    const { default: piIntercomExtension } = await import("./index.ts");
    piIntercomExtension(harness.pi as never);
    await harness.emitLifecycle("session_start");
    await waitForSessionByName(observer, "late-extension-worker");

    harness.pi.events.emit(INTERCOM_EXTENSION_REGISTER_EVENT, {
      namespace: "late-extension/v1",
      ownerEligible: true,
      onReady: (channel: IntercomExtensionChannel) => {
        channel.publish({ probe: "onReady" }, { audience: "capable" });
      },
      onEvent: (event: unknown) => extensionEvents.push(event),
    });

    const deadline = Date.now() + 3000;
    while (
      Date.now() < deadline
      && !observerMessages.some((message) => message.type === "extension_message"
        && (message.payload as { probe?: string }).probe === "onReady")
    ) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(
      observerMessages.some((message) => message.type === "extension_message"
        && (message.payload as { probe?: string }).probe === "onReady"),
      true,
    );
    assert.equal(
      extensionEvents.some((event) => typeof event === "object" && event !== null
        && (event as { type?: string }).type === "connection"
        && (event as { connected?: boolean }).connected === true),
      true,
    );
    assert.deepEqual(harness.sentMessages, []);
    assert.deepEqual(harness.entries, []);
    await harness.emitLifecycle("session_shutdown");
  } finally {
    await observer.disconnect().catch(() => undefined);
    await cleanup();
  }
});

test("extension channel unregister withdraws the namespace and hands ownership to the next member", { concurrency: false }, async () => {
  const { cleanup } = await setupClients();
  const successor = new IntercomClient();
  const successorMessages: BrokerMessage[] = [];
  const harness = createExtensionHarness("unregister-worker");
  const extensionEvents: unknown[] = [];
  let channel: IntercomExtensionChannel | undefined;
  const register = () => harness.pi.events.emit(INTERCOM_EXTENSION_REGISTER_EVENT, {
    namespace: "unregister/v1",
    ownerEligible: true,
    onReady: (value: IntercomExtensionChannel) => { channel = value; },
    onEvent: (event: unknown) => extensionEvents.push(event),
  });
  const lastOwner = () => successorMessages.filter((message) => message.type === "extension_owner").at(-1);
  const waitForOwner = async (ownerId: string | undefined) => {
    await waitForCondition(() => { const last = lastOwner(); return last?.type === "extension_owner" && last.ownerId === ownerId; }, `owner ${ownerId}`);
    return lastOwner()!;
  };

  try {
    successor.onBrokerMessage((message) => successorMessages.push(message));
    successor.on("error", () => {});
    const { default: piIntercomExtension } = await import("./index.ts");
    piIntercomExtension(harness.pi as never);
    await harness.emitLifecycle("session_start");
    register();
    const first = channel;
    assert.ok(first);
    // Owners are elected in registration order, so the worker must own the
    // namespace before the successor joins.
    await waitForCondition(() => Boolean(first.snapshot().owner), "worker owner");
    const workerOwner = first.snapshot().owner;
    assert.ok(workerOwner);

    await successor.connect({
      name: "unregister-successor",
      cwd: repoDir,
      model: "test-model",
      pid: process.pid,
      startedAt: Date.now(),
      lastActivity: Date.now(),
      extensions: [{ namespace: "unregister/v1", ownerEligible: true }],
    });
    const initial = await waitForOwner(workerOwner.sessionId);
    assert.equal(initial.type === "extension_owner" && initial.ownerEpoch, workerOwner.epoch);

    first.unregister();
    const handover = await waitForOwner(successor.sessionId);
    assert.notEqual(handover.type === "extension_owner" && handover.ownerEpoch, undefined);

    // The handover above shows the broker took the withdrawal; here the
    // unregistered handle no longer receives the namespace's messages.
    const events = extensionEvents.length;
    successor.sendExtensionMessage({
      type: "extension_publish",
      namespace: "unregister/v1",
      audience: "capable",
      payload: { after: "unregister" },
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(extensionEvents.length, events);

    assert.throws(() => first.publish({}), /unregistered/);
    assert.throws(() => first.commitState({}), /unregistered/);
    assert.equal(first.snapshot().owner, undefined);
    first.unregister();

    // The namespace can be registered again; the stale handle stays dead.
    register();
    assert.notEqual(channel, first);
    assert.throws(() => first.publish({}), /unregistered/);
    channel?.unregister();
    await harness.emitLifecycle("session_shutdown");
  } finally {
    await successor.disconnect().catch(() => undefined);
    await cleanup();
  }
});

test("extension channel unregister during the connect handshake still withdraws the namespace", { concurrency: false }, async () => {
  const { cleanup } = await setupClients();
  const observer = new IntercomClient();
  const observerMessages: BrokerMessage[] = [];
  const harness = createExtensionHarness("unregister-handshake-worker");
  let channel: IntercomExtensionChannel | undefined;
  const originalConnect = IntercomClient.prototype.connect;

  try {
    observer.onBrokerMessage((message) => observerMessages.push(message));
    observer.on("error", () => {});
    await observer.connect({
      name: "unregister-handshake-observer",
      cwd: repoDir,
      model: "test-model",
      pid: process.pid,
      startedAt: Date.now(),
      lastActivity: Date.now(),
      extensions: [{ namespace: "handshake/v1", ownerEligible: false }],
    });
    const { default: piIntercomExtension } = await import("./index.ts");
    piIntercomExtension(harness.pi as never);
    harness.pi.events.emit(INTERCOM_EXTENSION_REGISTER_EVENT, {
      namespace: "handshake/v1",
      ownerEligible: true,
      onReady: (value: IntercomExtensionChannel) => { channel = value; },
      onEvent: () => {},
    });
    // The register frame is built with the namespace; it is unregistered before the broker answers.
    IntercomClient.prototype.connect = function (this: IntercomClient, ...args: Parameters<IntercomClient["connect"]>) {
      IntercomClient.prototype.connect = originalConnect;
      assert.ok(args[0].extensions?.some((extension) => extension.namespace === "handshake/v1"));
      channel?.unregister();
      return originalConnect.apply(this, args);
    };
    await harness.emitLifecycle("session_start");
    await waitForSessionByName(observer, "unregister-handshake-worker");

    const lastOwner = () => observerMessages.filter((message) => message.type === "extension_owner").at(-1);
    await waitForCondition(() => { const last = lastOwner(); return last?.type === "extension_owner" && last.ownerId === undefined; }, "an owner election without an owner");
    await harness.emitLifecycle("session_shutdown");
  } finally {
    IntercomClient.prototype.connect = originalConnect;
    await observer.disconnect().catch(() => undefined);
    await cleanup();
  }
});

test("extension outbox sends notify-only messages with trace and provenance", { concurrency: false }, async () => {
  const { planner, cleanup } = await setupClients();
  const { default: piIntercomExtension } = await import("./index.ts");
  const harness = createExtensionHarness("outbox-worker");
  const results: IntercomOutboxResultV1[] = [];

  try {
    harness.pi.events.on(INTERCOM_OUTBOX_RESULT_EVENT, (payload) => results.push(payload as IntercomOutboxResultV1));
    piIntercomExtension(harness.pi as never);
    await harness.emitLifecycle("session_start");
    const delivered = once(planner, "message") as Promise<[SessionInfo, Message]>;

    harness.pi.events.emit(INTERCOM_OUTBOX_REQUEST_EVENT, {
      version: 1,
      requestId: "outbox-success-1",
      extensionId: "example-extension",
      extensionName: "Example Extension",
      to: "planner",
      message: "Outbox hello.",
    });

    const [result] = await waitForOutboxResults(results, 1);
    assert.equal(result?.status, "sent");
    assert.equal(result?.messageId, "outbox-success-1");
    const [, message] = await Promise.race([
      delivered,
      new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error("Timed out waiting for outbox delivery")), 3000)),
    ]);
    assert.equal(message.id, "outbox-success-1");
    assert.equal(message.content.text, "Outbox hello.");
    assert.deepEqual(message.provenance, {
      type: "extension_outbox",
      extensionId: "example-extension",
      extensionName: "Example Extension",
      requestId: "outbox-success-1",
    });
    assert.equal(harness.entries.some((entry) => entry.type === "intercom_sent"
      && (entry.data as { extension?: { requestId?: string } }).extension?.requestId === "outbox-success-1"), true);
    assert.equal(harness.entries.some((entry) => entry.type === "intercom_outbox_result"
      && (entry.data as { requestId?: string; status?: string }).requestId === "outbox-success-1"
      && (entry.data as { requestId?: string; status?: string }).status === "sent"), true);
  } finally {
    await harness.emitLifecycle("session_shutdown");
    await cleanup();
  }
});

test("extension outbox rejects duplicate request ids without duplicate delivery", { concurrency: false }, async () => {
  const { planner, cleanup } = await setupClients();
  const { default: piIntercomExtension } = await import("./index.ts");
  const harness = createExtensionHarness("outbox-duplicate-worker");
  const results: IntercomOutboxResultV1[] = [];
  const deliveredMessages: Message[] = [];

  try {
    planner.on("message", (_from: SessionInfo, message: Message) => deliveredMessages.push(message));
    harness.pi.events.on(INTERCOM_OUTBOX_RESULT_EVENT, (payload) => results.push(payload as IntercomOutboxResultV1));
    piIntercomExtension(harness.pi as never);
    await harness.emitLifecycle("session_start");

    const request = {
      version: 1,
      requestId: "outbox-duplicate-1",
      extensionId: "example-extension",
      extensionName: "Example Extension",
      to: "planner",
      message: "Deliver once.",
    };
    harness.pi.events.emit(INTERCOM_OUTBOX_REQUEST_EVENT, request);
    await waitForOutboxResults(results, 1);
    harness.pi.events.emit(INTERCOM_OUTBOX_REQUEST_EVENT, request);

    const [, duplicate] = await waitForOutboxResults(results, 2);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(duplicate?.status, "rejected");
    assert.equal(duplicate?.code, "duplicate_request");
    assert.equal(deliveredMessages.filter((message) => message.id === "outbox-duplicate-1").length, 1);
  } finally {
    await harness.emitLifecycle("session_shutdown");
    await cleanup();
  }
});

test("extension outbox fails closed when confirmation needs unavailable UI", async () => {
  await withConfirmSendEnabled(async () => {
    const { default: piIntercomExtension } = await import("./index.ts");
    const harness = createExtensionHarness("outbox-no-ui", { hasUI: false });
    const results: IntercomOutboxResultV1[] = [];

    harness.pi.events.on(INTERCOM_OUTBOX_RESULT_EVENT, (payload) => results.push(payload as IntercomOutboxResultV1));
    piIntercomExtension(harness.pi as never);
    await harness.emitLifecycle("session_start");
    harness.pi.events.emit(INTERCOM_OUTBOX_REQUEST_EVENT, {
      version: 1,
      requestId: "outbox-no-ui-1",
      extensionId: "example-extension",
      extensionName: "Example Extension",
      to: "planner",
      message: "Needs confirmation.",
    });

    const [result] = await waitForOutboxResults(results, 1);
    assert.equal(result?.status, "blocked");
    assert.equal(result?.code, "confirmation_unavailable");
    assert.equal(harness.entries.some((entry) => entry.type === "intercom_outbox_result"
      && (entry.data as { code?: string }).code === "confirmation_unavailable"), true);
    await harness.emitLifecycle("session_shutdown");
  });
});

test("extension outbox settles pending confirmation on session shutdown", async () => {
  await withConfirmSendEnabled(async () => {
    const { cleanup } = await setupClients();
    const { default: piIntercomExtension } = await import("./index.ts");
    const confirmCalls: string[] = [];
    const harness = createExtensionHarness("outbox-shutdown", {
      hasUI: true,
      ui: {
        confirm: (title: string) => {
          confirmCalls.push(title);
          return new Promise<boolean>(() => undefined);
        },
      },
    });
    const results: IntercomOutboxResultV1[] = [];

    try {
      harness.pi.events.on(INTERCOM_OUTBOX_RESULT_EVENT, (payload) => results.push(payload as IntercomOutboxResultV1));
      piIntercomExtension(harness.pi as never);
      await harness.emitLifecycle("session_start");
      harness.pi.events.emit(INTERCOM_OUTBOX_REQUEST_EVENT, {
        version: 1,
        requestId: "outbox-shutdown-1",
        extensionId: "example-extension",
        extensionName: "Example Extension",
        to: "planner",
        message: "Will shut down.",
      });
      const deadline = Date.now() + 3000;
      while (confirmCalls.length === 0 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.equal(confirmCalls.length, 1);
      await harness.emitLifecycle("session_shutdown");

      const [result] = await waitForOutboxResults(results, 1);
      assert.equal(result?.status, "failed");
      assert.equal(result?.code, "session_ended");
    } finally {
      await harness.emitLifecycle("session_shutdown");
      await cleanup();
    }
  });
});

test("recipient labels replace ID targets in confirmations, progress, results, and headings", { concurrency: false }, async () => {
  const { default: piIntercomExtension } = await import("./index.ts");
  const { planner, orchestrator, cleanup } = await setupClients();
  const confirmations: string[] = [];
  const harness = createExtensionHarness("label-sender", {
    hasUI: true,
    ui: { notify: () => undefined, confirm: async (_title: string, message: string) => { confirmations.push(message); return true; } },
  });
  try {
    await withIntercomConfig({ confirmSend: true }, async () => {
      piIntercomExtension(harness.pi as never);
      await harness.emitLifecycle("session_start");
      const recipient = (await planner.listSessions()).find(session => session.name === "orchestrator")!;
      const tool = harness.tools.find(candidate => candidate.name === "intercom")!;
      const progress: CapturedToolResult[] = [];
      const received = once(orchestrator, "message") as Promise<[SessionInfo, Message]>;
      const args = { action: "send", to: recipient.id, message: "Review the checkpoint" };
      const result = await tool.execute("named-recipient", args, new AbortController().signal, (update: CapturedToolResult) => progress.push(update), harness.ctx);
      assert.equal((await received)[1].content.text, args.message);
      assert.equal(args.to, recipient.id, "the routing argument must remain unchanged");
      assert.match(confirmations[0]!, /Send to "orchestrator"/);
      assert.equal(result.content[0]?.text, "Message sent to orchestrator");
      assert.equal(result.details?.recipientLabel, "orchestrator");
      assert.ok(progress.some(update => update.details?.recipientLabel === "orchestrator"));
      const state: Record<string, unknown> = {};
      let invalidations = 0;
      const context = renderContext({ state, invalidate: () => { invalidations += 1; } });
      tool.renderResult!(progress[0]!, { isPartial: true }, renderTheme, context);
      assert.match(renderToText(tool.renderCall!(args, renderTheme, context)), /intercom send → orchestrator/);
      assert.equal(invalidations, 0, "invalidation must wait until the current render finishes");
      await Promise.resolve();
      assert.equal(invalidations, 1);
      tool.renderResult!(result, { isPartial: false }, renderTheme, context);
      await Promise.resolve();
      assert.equal(invalidations, 1, "unchanged labels must not cause render loops");
    });
  } finally {
    await harness.emitLifecycle("session_shutdown");
    await cleanup();
  }
});

test("ID-prefix asks show names while retaining exact reply routing", { concurrency: false }, async () => {
  const { default: piIntercomExtension } = await import("./index.ts");
  const { planner, orchestrator, cleanup } = await setupClients();
  const harness = createExtensionHarness("label-asker");
  try {
    piIntercomExtension(harness.pi as never);
    await harness.emitLifecycle("session_start");
    const recipient = (await planner.listSessions()).find(session => session.name === "orchestrator")!;
    const tool = harness.tools.find(candidate => candidate.name === "intercom")!;
    const progress: CapturedToolResult[] = [];
    const received = once(orchestrator, "message") as Promise<[SessionInfo, Message]>;
    const asking = tool.execute("named-ask", { action: "ask", to: recipient.id.slice(0, 8), message: "Which option?" }, new AbortController().signal, (update: CapturedToolResult) => progress.push(update), harness.ctx);
    const [from, message] = await received;
    assert.ok(progress.some(update => update.details?.recipientLabel === "orchestrator"));
    await orchestrator.send(from.id, { text: "Use the first option", replyTo: message.id });
    const result = await asking;
    assert.match(result.content[0]?.text ?? "", /Reply from orchestrator/);
    assert.equal(result.details?.recipientLabel, "orchestrator");
  } finally {
    await harness.emitLifecycle("session_shutdown");
    await cleanup();
  }
});

test("duplicate recipient names use distinguishing ID prefixes and never change destinations", { concurrency: false }, async () => {
  const { default: piIntercomExtension } = await import("./index.ts");
  const { cleanup } = await setupClients();
  const first = new IntercomClient();
  const second = new IntercomClient();
  const harness = createExtensionHarness("duplicate-label-sender");
  try {
    const registration = { name: "reviewer", cwd: repoDir, model: "test-model", pid: process.pid, startedAt: Date.now(), lastActivity: Date.now() };
    await first.connect(registration, "01a12345-1111-7000-8000-000000000001");
    await second.connect(registration, "01a12345-2222-7000-8000-000000000002");
    piIntercomExtension(harness.pi as never);
    await harness.emitLifecycle("session_start");
    const tool = harness.tools.find(candidate => candidate.name === "intercom")!;
    for (const [recipient, prefix] of [[first, "01a12345-1111"], [second, "01a12345-2222"]] as const) {
      const received = once(recipient, "message") as Promise<[SessionInfo, Message]>;
      const result = await tool.execute(`duplicate-${prefix}`, { action: "send", to: recipient.sessionId, message: prefix }, new AbortController().signal, undefined, harness.ctx);
      assert.equal((await received)[1].content.text, prefix);
      assert.equal(result.details?.recipientLabel, `reviewer (${prefix})`);
      assert.equal(result.content[0]?.text, `Message sent to reviewer (${prefix})`);
    }
  } finally {
    await harness.emitLifecycle("session_shutdown");
    await first.disconnect();
    await second.disconnect();
    await cleanup();
  }
});

test("recipient labels refresh after renames, including cwd-scoped sends", { concurrency: false }, async () => {
  const { default: piIntercomExtension } = await import("./index.ts");
  const { planner, orchestrator, cleanup } = await setupClients();
  const harness = createExtensionHarness("rename-label-sender");
  try {
    piIntercomExtension(harness.pi as never);
    await harness.emitLifecycle("session_start");
    const recipient = (await planner.listSessions()).find(session => session.name === "orchestrator")!;
    const tool = harness.tools.find(candidate => candidate.name === "intercom")!;
    orchestrator.updatePresence({ name: "renamed-reviewer" });
    await waitForSessionByName(planner, "renamed-reviewer");
    for (const extra of [{}, { cwd: repoDir }]) {
      const received = once(orchestrator, "message");
      const result = await tool.execute("renamed-label", { action: "send", to: recipient.id, message: "Renamed recipient", ...extra }, new AbortController().signal, undefined, harness.ctx);
      await received;
      assert.equal(result.details?.recipientLabel, "renamed-reviewer");
    }
  } finally {
    await harness.emitLifecycle("session_shutdown");
    await cleanup();
  }
});

test("reply headings show the sender name even when no to argument is supplied", { concurrency: false }, async () => {
  const { default: piIntercomExtension } = await import("./index.ts");
  const { planner, orchestrator, cleanup } = await setupClients();
  const harness = createExtensionHarness("label-replier", { hasUI: true });
  try {
    piIntercomExtension(harness.pi as never);
    await harness.emitLifecycle("session_start");
    const recipient = await waitForSessionByName(planner, "label-replier");
    await orchestrator.send(recipient.id, { text: "Please confirm", expectsReply: true });
    await waitForCondition(() => harness.sentMessages.length > 0, "incoming ask");
    const tool = harness.tools.find(candidate => candidate.name === "intercom")!;
    const received = once(orchestrator, "message") as Promise<[SessionInfo, Message]>;
    const result = await tool.execute("reply-label", { action: "reply", message: "Confirmed" }, new AbortController().signal, undefined, harness.ctx);
    assert.equal((await received)[1].content.text, "Confirmed");
    assert.equal(result.details?.recipientLabel, "orchestrator");
    const context = renderContext();
    tool.renderResult!(result, { isPartial: false }, renderTheme, context);
    assert.match(renderToText(tool.renderCall!({ action: "reply", message: "Confirmed" }, renderTheme, context)), /intercom reply → orchestrator/);
  } finally {
    await harness.emitLifecycle("session_shutdown");
    await cleanup();
  }
});

test("unnamed and unavailable recipient labels preserve the addressed ID", { concurrency: false }, async () => {
  const { default: piIntercomExtension } = await import("./index.ts");
  const { cleanup } = await setupClients();
  const unnamed = new IntercomClient();
  const harness = createExtensionHarness("fallback-label-sender");
  try {
    await unnamed.connect({ cwd: repoDir, model: "test-model", pid: process.pid, startedAt: Date.now(), lastActivity: Date.now() }, "unnamed-recipient-id");
    piIntercomExtension(harness.pi as never);
    await harness.emitLifecycle("session_start");
    const tool = harness.tools.find(candidate => candidate.name === "intercom")!;
    const received = once(unnamed, "message");
    const result = await tool.execute("unnamed-label", { action: "send", to: "unnamed-recipient-id", message: "Unnamed checkpoint" }, new AbortController().signal, undefined, harness.ctx);
    await received;
    assert.equal(result.details?.recipientLabel, "unnamed-recipient-id");
    const missing = await tool.execute("unavailable-label", { action: "send", to: "unavailable-recipient-id", message: "Unknown checkpoint" }, new AbortController().signal, undefined, harness.ctx);
    assert.equal(missing.details?.recipientLabel, "unavailable-recipient-id");
    assert.equal(missing.details?.delivered, false);
  } finally {
    await harness.emitLifecycle("session_shutdown");
    await unnamed.disconnect();
    await cleanup();
  }
});

test("recipient headings restore from persisted details without a live name lookup", async () => {
  const { default: piIntercomExtension } = await import("./index.ts");
  const harness = createExtensionHarness();
  piIntercomExtension(harness.pi as never);
  const tool = harness.tools.find(candidate => candidate.name === "intercom")!;
  const context = renderContext();
  const args = { action: "send", to: "old-session-id", message: "Historical checkpoint" };
  tool.renderResult!({ content: [{ type: "text", text: "Message sent to previous-reviewer" }], details: { recipientLabel: "previous-reviewer", delivered: true } }, { isPartial: false }, renderTheme, context);
  assert.match(renderToText(tool.renderCall!(args, renderTheme, context)), /intercom send → previous-reviewer/);
  assert.match(renderToText(tool.renderCall!({ ...args, action: "reply", to: undefined }, renderTheme, context)), /intercom reply → previous-reviewer/);
  assert.match(renderToText(tool.renderCall!({ ...args, to: "unknown-session-id" }, renderTheme, renderContext())), /unknown-session-id/);
});

test("Pi's tool row shows the recipient label without duplicating the result row", async () => {
  const { ToolExecutionComponent, initTheme } = await import("@earendil-works/pi-coding-agent");
  initTheme("dark", false);
  const { default: piIntercomExtension } = await import("./index.ts");
  const harness = createExtensionHarness();
  piIntercomExtension(harness.pi as never);
  const tool = harness.tools.find(candidate => candidate.name === "intercom")!;
  const ui = { requestRender: () => undefined };
  const rowText = (row: RenderedComponent) => row.render(120)
    .map(line => line.replace(/\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07]*\x07/g, "").trim())
    .filter(Boolean)
    .join("\n");

  // Session resume: a fresh row receives the final result with an empty renderer state.
  const restored = new ToolExecutionComponent("intercom", "restored-row", { action: "send", to: "old-session-id", message: "Checkpoint" }, {}, tool as never, ui as never, repoDir);
  restored.updateResult({ content: [{ type: "text", text: "Message sent to previous-reviewer" }], details: { recipientLabel: "previous-reviewer", delivered: true }, isError: false });
  await Promise.resolve();
  const restoredText = rowText(restored);
  assert.match(restoredText, /intercom send → previous-reviewer/);
  assert.equal(restoredText.match(/Message sent to previous-reviewer/g)?.length, 1, restoredText);

  // Live ask: the partial update that carries the label must not double the working line.
  const live = new ToolExecutionComponent("intercom", "live-row", { action: "ask", to: "01a12345", message: "Which option?" }, {}, tool as never, ui as never, repoDir);
  live.updateResult({ content: [{ type: "text", text: "Recipient: orchestrator" }], details: { recipientLabel: "orchestrator" }, isError: false }, true);
  await Promise.resolve();
  const liveText = rowText(live);
  assert.match(liveText, /intercom ask → orchestrator/);
  assert.equal(liveText.match(/Intercom working\.\.\./g)?.length, 1, liveText);
});

test("cancelled sends retain the resolved recipient label without delivering", { concurrency: false }, async () => {
  const { default: piIntercomExtension } = await import("./index.ts");
  const { planner, orchestrator, cleanup } = await setupClients();
  const harness = createExtensionHarness("cancel-label-sender", { hasUI: true, ui: { notify: () => undefined, confirm: async () => false } });
  let delivered = false;
  orchestrator.on("message", () => { delivered = true; });
  try {
    await withIntercomConfig({ confirmSend: true }, async () => {
      piIntercomExtension(harness.pi as never);
      await harness.emitLifecycle("session_start");
      const recipient = (await planner.listSessions()).find(session => session.name === "orchestrator")!;
      const tool = harness.tools.find(candidate => candidate.name === "intercom")!;
      const result = await tool.execute("cancel-label", { action: "send", to: recipient.id, message: "Do not deliver" }, new AbortController().signal, undefined, harness.ctx);
      assert.equal(result.details?.recipientLabel, "orchestrator");
      assert.match(result.content[0]?.text ?? "", /cancelled/);
      assert.equal(delivered, false);
    });
  } finally {
    await harness.emitLifecycle("session_shutdown");
    await cleanup();
  }
});

test("intercom tool renders compact call and result rows", async () => {
  const { default: piIntercomExtension } = await import("./index.ts");
  const harness = createExtensionHarness();

  piIntercomExtension(harness.pi as never);
  const intercomTool = harness.tools.find((tool) => tool.name === "intercom")!;

  assert.ok(intercomTool.renderCall);
  assert.ok(intercomTool.renderResult);
  assert.match(renderToText(intercomTool.renderCall({
    action: "ask",
    to: "planner",
    message: "Need a decision before I continue with this implementation.",
    attachments: [{ type: "snippet", name: "note.ts", content: "const ok = true;" }],
  }, renderTheme, renderContext())), /intercom ask → planner \(1 attachment\)\n {2}Need a decision/);

  const resultText = renderToText(intercomTool.renderResult({
    content: [{ type: "text", text: "Message sent to planner" }],
    details: { delivered: true, messageId: "abcdef123456" },
  }, { isPartial: false, expanded: false }, renderTheme, renderContext()));
  assert.match(resultText, /✓ Message sent to planner \(abcdef12\)/);

  for (const attention of ["context_only", "wake_requested"] as const) {
    const labelled = renderToText(intercomTool.renderResult({
      content: [{ type: "text", text: "Message sent" }],
      details: { delivered: true, attention },
    }, { isPartial: false, expanded: false }, renderTheme, { isError: false, expanded: false }));
    assert.ok(labelled.includes(attention === "context_only" ? "context-only" : "wake-requested"));
    assert.match(labelled, /execution\/completion unknown/);
  }

  const errorText = renderToText(intercomTool.renderResult({
    content: [{ type: "text", text: "Missing 'to' or 'message' parameter" }],
    details: { error: true, reason: "Missing target" },
  }, { isPartial: false, expanded: true }, renderTheme, renderContext({ expanded: true })));
  assert.match(errorText, /✗ Missing 'to' or 'message' parameter/);
  assert.match(errorText, /Reason: Missing target/);

  const roster = {
    content: [{ type: "text", text: "**Current session:**\n• me\n\n**Other sessions (cwd: /repo):**\n• peer-a\n• peer-b" }],
    details: { roster: { peers: 2, total: 3, cwd: "/repo" } },
  };
  const collapsedRoster = renderToText(intercomTool.renderResult(roster, { isPartial: false, expanded: false }, renderTheme, renderContext()));
  assert.equal(collapsedRoster, "✓ 2 other sessions in /repo (3 connected)");
  const expandedRoster = renderToText(intercomTool.renderResult(roster, { isPartial: false, expanded: true }, renderTheme, renderContext({ expanded: true })));
  assert.match(expandedRoster, /peer-a\n• peer-b/);
});

test("outgoing tool calls preserve full messages when expanded", async () => {
  const { default: piIntercomExtension } = await import("./index.ts");
  await withChildOrchestratorEnv({
    orchestratorTarget: "orchestrator", runId: "expanded-call-test", agent: "worker", index: "0",
  }, () => {
    const harness = createExtensionHarness();
    piIntercomExtension(harness.pi as never);
    const message = `  ${"a".repeat(100)}\n\n    中文🧪 tail`;
    for (const [name, args, title] of [
      ["intercom", { action: "send", to: "planner", message }, "intercom send → planner"],
      ["contact_supervisor", { reason: "progress_update", message }, "contact_supervisor progress_update"],
    ] as const) {
      const tool = harness.tools.find((candidate) => candidate.name === name)!;
      assert.ok(tool.renderCall);
      assert.equal(renderToText(tool.renderCall(args, renderTheme, renderContext({ expanded: true }))), `${title}\n  ${message}`);
      assert.equal(renderToText(tool.renderCall(args, renderTheme, renderContext())), `${title}\n  ${"a".repeat(95)}…`);
      assert.equal(args.message, message);
    }
  });
});

test("intercom tool result hook marks failed details as errors", async () => {
  const { default: piIntercomExtension } = await import("./index.ts");
  const harness = createExtensionHarness();
  piIntercomExtension(harness.pi as never);

  const errorResults = await harness.emitLifecycleResults("tool_result", {
    toolName: "intercom",
    details: { error: true },
  });
  assert.deepEqual(errorResults.filter(Boolean), [{ isError: true }]);

  const deliveryResults = await harness.emitLifecycleResults("tool_result", {
    toolName: "contact_supervisor",
    details: { delivered: false },
  });
  assert.deepEqual(deliveryResults.filter(Boolean), [{ isError: true }]);

  const okResults = await harness.emitLifecycleResults("tool_result", {
    toolName: "intercom",
    details: { delivered: true },
  });
  assert.deepEqual(okResults.filter(Boolean), []);
});

test("obsolete toolVisibility config never hides or reveals the intercom tool", { concurrency: false }, async () => {
  const { default: piIntercomExtension } = await import("./index.ts");

  await withIntercomConfig({ toolVisibility: "after-first-use" }, async () => {
    const { planner, cleanup } = await setupClients();
    let selectedSession: SessionInfo | undefined;
    let overlayStep = 0;
    const overlayHarness = createExtensionHarness("lazy-overlay-worker", {
      hasUI: true,
      activeTools: ["read"],
      ui: {
        notify: () => undefined,
        custom: async () => {
          overlayStep += 1;
          return overlayStep === 1
            ? { session: selectedSession, action: "message" }
            : { sent: true, messageId: "overlay-message", text: "Hello from the overlay" };
        },
      },
    });
    const inboundHarness = createExtensionHarness("lazy-inbound-worker", {
      hasUI: true,
      activeTools: ["read"],
    });

    try {
      piIntercomExtension(overlayHarness.pi as never);
      piIntercomExtension(inboundHarness.pi as never);
      await overlayHarness.emitLifecycle("session_start");
      await inboundHarness.emitLifecycle("session_start");
      assert.equal(overlayHarness.getActiveTools().includes("intercom"), true);
      assert.equal(inboundHarness.getActiveTools().includes("intercom"), true);

      selectedSession = await waitForSessionByName(planner, "planner");
      const inboundSession = await waitForSessionByName(planner, "lazy-inbound-worker");
      const delivered = await planner.send(inboundSession.id, {
        messageId: "stable-inbound-message",
        text: "Keep intercom active before injecting this message.",
      });
      assert.equal(delivered.delivered, true);
      const deadline = Date.now() + 1000;
      while (inboundHarness.sentMessages.length === 0 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      assert.equal(inboundHarness.sentMessages[0]?.activeTools.includes("intercom"), true);

      await inboundHarness.emitLifecycle("tool_result", {
        toolName: "read",
        input: { path: path.join(repoDir, "skills", "pi-intercom", "SKILL.md") },
        isError: false,
      });
      assert.equal(inboundHarness.getActiveTools().includes("intercom"), true);

      await overlayHarness.commands.get("intercom")!("", overlayHarness.ctx);
      assert.equal(overlayStep, 2);
      assert.equal(overlayHarness.getActiveTools().includes("intercom"), true);
    } finally {
      await overlayHarness.emitLifecycle("session_shutdown");
      await inboundHarness.emitLifecycle("session_shutdown");
      await cleanup();
    }
  });
});

test("contact supervisor tool renders reason and reply state", async () => {
  const { default: piIntercomExtension } = await import("./index.ts");

  await withChildOrchestratorEnv({
    orchestratorTarget: "orchestrator",
    runId: "78f659a3",
    agent: "worker",
    index: "0",
  }, () => {
    const harness = createExtensionHarness();
    piIntercomExtension(harness.pi as never);
    const supervisorTool = harness.tools.find((tool) => tool.name === "contact_supervisor")!;

    assert.ok(supervisorTool.renderCall);
    assert.ok(supervisorTool.renderResult);
    assert.match(renderToText(supervisorTool.renderCall({
      reason: "interview_request",
      message: "Please answer these before I continue.",
      interview: { title: "API migration", questions: [] },
    }, renderTheme, {})), /contact_supervisor interview_request API migration\n {2}Please answer/);

    const warningText = renderToText(supervisorTool.renderResult({
      content: [{ type: "text", text: "Reply from supervisor:\nUse stable API" }],
      details: { structuredReplyParseError: "reply JSON must include a responses array" },
    }, { isPartial: false }, renderTheme, { isError: false }));
    assert.match(warningText, /⚠ Reply from supervisor:\nUse stable API/);
    assert.match(warningText, /Structured reply parse issue: reply JSON must include a responses array/);

    const failureText = renderToText(supervisorTool.renderResult({
      content: [{ type: "text", text: "Invalid reason" }],
      details: { error: true },
    }, { isPartial: false }, renderTheme, { isError: false }));
    assert.match(failureText, /✗ Invalid reason/);
  });
});

test("sessions publish automatic lifecycle status", { concurrency: false }, async () => {
  const { default: piIntercomExtension } = await import("./index.ts");
  const { planner, cleanup } = await setupClients();
  const harness = createExtensionHarness("status-worker", { hasUI: true });

  try {
    piIntercomExtension(harness.pi as never);
    await harness.emitLifecycle("session_start");

    await waitForSessionStatus(planner, "status-worker", "idle");

    const freshEventContext = {
      ...harness.ctx,
      model: { id: "fresh-model" },
      sessionManager: { getSessionId: () => "session-child-test" },
    };
    await harness.emitLifecycle("model_select", { model: { id: "fresh-model" } }, freshEventContext);
    await waitForSessionModel(planner, "status-worker", "fresh-model");

    await harness.emitLifecycle("agent_start");
    await waitForSessionStatus(planner, "status-worker", "thinking");

    await harness.emitLifecycle("tool_execution_start", { toolCallId: "tool-1", toolName: "bash" });
    await waitForSessionStatus(planner, "status-worker", "tool:bash");
    await harness.emitLifecycle("tool_execution_start", { toolCallId: "tool-2", toolName: "read" });

    await harness.emitLifecycle("tool_execution_end", { toolCallId: "tool-1", toolName: "bash" });
    await waitForSessionStatus(planner, "status-worker", "tool:read");

    await harness.emitLifecycle("tool_execution_end", { toolCallId: "tool-2", toolName: "read" });
    await waitForSessionStatus(planner, "status-worker", "thinking");

    await harness.emitLifecycle("agent_end");
    await waitForSessionStatus(planner, "status-worker", "idle");
  } finally {
    await harness.emitLifecycle("session_shutdown");
    await cleanup();
  }
});

test("idle name poll propagates /name changes without other activity", { concurrency: false }, async () => {
  const { planner, cleanup } = await setupClients();
  let sessionName = "idle-name-before";
  const harness = createExtensionHarness(() => sessionName, { hasUI: true });

  try {
    await withChildOrchestratorEnv({ namePollMs: "25" }, async () => {
      const { default: piIntercomExtension } = await import("./index.ts");
      piIntercomExtension(harness.pi as never);
      await harness.emitLifecycle("session_start");
      await waitForSessionByName(planner, "idle-name-before");
      sessionName = "idle-name-after";
      await waitForSessionByName(planner, "idle-name-after");
    });
  } finally {
    await harness.emitLifecycle("session_shutdown");
    await cleanup();
  }
});

test("turn_start re-registers when Pi replaces the session context", { concurrency: false }, async () => {
  const { planner, cleanup } = await setupClients();
  let sessionName = "fork-before";
  let sessionId = "session-fork-before";
  const harness = createExtensionHarness(() => sessionName, { hasUI: true, sessionId: () => sessionId });

  try {
    const { default: piIntercomExtension } = await import("./index.ts");
    piIntercomExtension(harness.pi as never);
    await harness.emitLifecycle("session_start");
    await waitForSessionId(planner, "session-fork-before");

    sessionName = "fork-after";
    sessionId = "session-fork-after";
    await harness.emitLifecycle("turn_start");
    const replaced = await waitForSessionId(planner, "session-fork-after");
    assert.equal(replaced.name, "fork-after");
    await waitForNoSessionId(planner, "session-fork-before");
  } finally {
    await harness.emitLifecycle("session_shutdown");
    await cleanup();
  }
});

test("busy interactive sessions steer top-level asks without aborting", { concurrency: false }, async () => {
  const { default: piIntercomExtension } = await import("./index.ts");
  const { planner, cleanup } = await setupClients();
  let abortCount = 0;
  let idle = false;
  const harness = createExtensionHarness("interactive-worker", {
    abort: () => { abortCount += 1; },
    hasUI: true,
    isIdle: () => idle,
  });

  try {
    piIntercomExtension(harness.pi as never, "0.87.1");
    await harness.emitLifecycle("session_start");

    const target = await waitForSessionByName(planner, "interactive-worker");
    await harness.emitLifecycle("agent_start");

    const delivered = await planner.send(target.id, {
      messageId: 'interactive-busy-"ask',
      text: "Can you respond after your current turn?",
      expectsReply: true,
    });
    assert.equal(delivered.delivered, true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(abortCount, 0);
    assert.equal(harness.sentMessages.length, 1);
    assert.equal(harness.sentMessages[0]?.message.customType, "intercom_message");
    assert.equal(harness.sentMessages[0]?.options?.triggerTurn, false);
    assert.match(harness.sentMessages[0]?.message.content ?? "", /Can you respond after your current turn/);
    assert.match(harness.sentMessages[0]?.message.content ?? "", /replyTo: "interactive-busy-\\"ask"/);

    await harness.emitLifecycle("turn_end");
    assert.equal(harness.sentMessages.length, 1, "turn end must not inject the steered message again");

    idle = true;
    await harness.emitLifecycle("agent_end");
    await new Promise((resolve) => setTimeout(resolve, 20));

    assert.equal(abortCount, 0);
    assert.equal(harness.sentMessages.length, 1, "agent end must not inject the steered message again");
  } finally {
    await harness.emitLifecycle("session_shutdown");
    await cleanup();
  }
});

test("idle ordinary messages stay context-only while explicit asks wake through a native custom turn", { concurrency: false }, async () => {
  await withIntercomConfig({ inboundTrigger: "replies" }, async () => {
	const { default: piIntercomExtension } = await import("./index.ts");
	const { planner, cleanup } = await setupClients();
	const harness = createExtensionHarness("idle-trigger-worker", {
		hasUI: true,
		isIdle: () => true,
	});

	try {
		piIntercomExtension(harness.pi as never);
		await harness.emitLifecycle("session_start");
		const worker = await waitForSessionByName(planner, "idle-trigger-worker");

		assert.equal((await planner.send(worker.id, { messageId: "idle-context", text: "Status update only" })).delivered, true);
		await new Promise((resolve) => setTimeout(resolve, 20));

		assert.equal(harness.sentMessages.length, 1);
		assert.deepEqual(harness.sentMessages[0]?.options, { triggerTurn: false });
		assert.deepEqual(harness.userMessages, [], "ordinary peer status must not create a new model turn");

		assert.equal((await planner.send(worker.id, { messageId: "idle-trigger", text: "Handle this now", expectsReply: true })).delivered, true);
		await waitForCondition(() => harness.sentMessages.length === 2, "explicit ask injection");
		assert.deepEqual(harness.sentMessages[1]?.options, { triggerTurn: true }, "ask uses the native custom-turn lifecycle");
		assert.equal(nativeWakeCount(harness), 1);

		await harness.emitLifecycle("agent_start");
		await harness.emitLifecycle("agent_end");
		assert.equal((await planner.send(worker.id, { messageId: "idle-trigger-2", text: "And this", expectsReply: true })).delivered, true);
		await waitForCondition(() => harness.sentMessages.length === 3, "second explicit ask injection");
		assert.equal(nativeWakeCount(harness), 2, "a started run re-arms the wake");
	} finally {
		await harness.emitLifecycle("session_shutdown");
		await cleanup();
	}
  });
});

test("explicit non-blocking wake requests survive transport without creating a pending ask", { concurrency: false }, async () => {
  await withIntercomConfig({ inboundTrigger: "replies" }, async () => {
  const { default: piIntercomExtension } = await import("./index.ts");
  const { planner, cleanup } = await setupClients();
  const harness = createExtensionHarness("explicit-wake-worker", { hasUI: true, isIdle: () => true });
  try {
    piIntercomExtension(harness.pi as never);
    await harness.emitLifecycle("session_start");
    const worker = await waitForSessionByName(planner, "explicit-wake-worker");
    assert.equal((await planner.send(worker.id, { text: "Continue the authorized task", wake: true })).delivered, true);
    await waitForCondition(() => harness.sentMessages.length === 1, "explicit wake injection");
    assert.equal(nativeWakeCount(harness), 1);
    const details = harness.sentMessages[0]?.message.details as { message: Message };
    assert.equal(details.message.wake, true);
    assert.equal(details.message.expectsReply, undefined);
    assert.deepEqual(await planner.listPendingAsks(), []);
  } finally {
    await harness.emitLifecycle("session_shutdown");
    await cleanup();
  }
  });
});

test("relay v2 wake semantics reach the default receiver and never policy remains authoritative", { concurrency: false }, async () => {
  for (const [policy, wake, expectedTurns] of [["replies", true, 1], ["replies", false, 0], ["always", false, 0], ["never", true, 0]] as const) {
    await withIntercomConfig({ inboundTrigger: policy }, async () => {
      const { default: register } = await import("./index.ts");
      const { planner, cleanup } = await setupClients();
      const harness = createExtensionHarness("relay-policy-fixture", { hasUI: true, isIdle: () => true });
      try {
        register(harness.pi as never); await harness.emitLifecycle("session_start");
        const receiver = await waitForSessionByName(planner, "relay-policy-fixture");
        const code = await runCli(["relay", "--envelope-stdin", "--json"], { client: new IntercomClient(), out: { write() {} }, err: { write() {} }, readStdin: async () => JSON.stringify({ version: 2, target: receiver.id, text: "remote-task-or-status", wake, trust: "ssh-asserted", origin: { name: "remote-fixture", sessionId: "remote-id", machine: "fixture" } }) });
        assert.equal(code, 0); await waitForCondition(() => harness.sentMessages.length === 1, "relay injection");
        assert.equal(nativeWakeCount(harness), expectedTurns, `${policy}/${wake}`);
        const details = harness.sentMessages[0].message.details as { message: Message };
        assert.equal(details.message.wake, wake); assert.equal(details.message.expectsReply, undefined);
      } finally { await harness.emitLifecycle("session_shutdown"); await cleanup(); }
    });
  }
});

test("ordinary inbound hints address the exact sender even when its name is duplicated", { concurrency: false }, async () => {
  const { planner, orchestrator, cleanup } = await setupClients();
  const { default: register } = await import("./index.ts");
  const harness = createExtensionHarness("exact-sender-worker", { hasUI: true, isIdle: () => true });
  try {
    register(harness.pi as never);
    await harness.emitLifecycle("session_start");
    const worker = await waitForSessionByName(planner, "exact-sender-worker");
    orchestrator.updatePresence({ name: "planner" });
    await orchestrator.listSessions();
    const result = await planner.send(worker.id, { text: "Status only", wake: false });
    assert.equal(result.delivered, true);
    await waitForCondition(() => harness.sentMessages.length === 1, "exact sender hint");
    assert.ok((harness.sentMessages[0]?.message.content ?? "").includes(
      `intercom({ action: "send", to: ${JSON.stringify(planner.sessionId)}, message: "..." })`));
    assert.equal(nativeWakeCount(harness), 0);
    const tool = harness.tools.find((item) => item.name === "intercom")!;
    const ambiguous = await tool.execute("ambiguous-name", { action: "send", to: "planner", message: "reply" }, new AbortController().signal, undefined, harness.ctx);
    assert.equal(ambiguous.details?.error, true, "unbound duplicate names must not silently pick a receiver");
    const exact = await tool.execute("exact-name", { action: "send", to: planner.sessionId, message: "reply" }, new AbortController().signal, undefined, harness.ctx);
    assert.equal(exact.details?.delivered, true);
  } finally {
    await harness.emitLifecycle("session_shutdown");
    await cleanup();
  }
});

test("send with exact replyTo bypasses duplicate display names without bypassing sender binding", { concurrency: false }, async () => {
  const { planner, orchestrator, cleanup } = await setupClients();
  const { default: register } = await import("./index.ts");
  const harness = createExtensionHarness("bound-reply-worker", { hasUI: true, isIdle: () => true });
  try {
    register(harness.pi as never);
    await harness.emitLifecycle("session_start");
    const worker = await waitForSessionByName(planner, "bound-reply-worker");
    orchestrator.updatePresence({ name: "planner" });
    await orchestrator.listSessions();
    const askId = "duplicate-sender-exact-ask";
    assert.equal((await planner.send(worker.id, { messageId: askId, text: "Please answer", expectsReply: true })).delivered, true);
    await waitForCondition(() => harness.sentMessages.length === 1, "pending ask");
    const tool = harness.tools.find((item) => item.name === "intercom")!;
    const wrong = await tool.execute("wrong-reply-target", { action: "send", to: orchestrator.sessionId, replyTo: askId, message: "no" }, new AbortController().signal, undefined, harness.ctx);
    assert.equal(wrong.details?.error, true);
    const replied = waitForReply(planner, askId);
    const result = await tool.execute("bound-reply", { action: "send", to: "planner", replyTo: askId, message: "yes" }, new AbortController().signal, undefined, harness.ctx);
    assert.equal(result.details?.delivered, true);
    assert.equal((await replied).message.content.text, "yes");
    assert.equal(result.details?.execution, "unknown");
    assert.equal(result.details?.completion, "unknown", "an exact reply is not task completion evidence");
    const status = await tool.execute("status-receipt-unknown", { action: "status", messageId: "unobserved-message-id" }, new AbortController().signal, undefined, harness.ctx);
    assert.equal(status.details?.receipt, "unknown");
    assert.equal(status.details?.execution, "unknown");
    assert.match(status.content[0]?.text ?? "", /Execution\/completion: unknown/);
  } finally {
    await harness.emitLifecycle("session_shutdown");
    await cleanup();
  }
});

test("independent message status query reports receipt without claiming execution", { concurrency: false }, async () => {
  const { planner, cleanup } = await setupClients();
  const { default: register } = await import("./index.ts");
  const harness = createExtensionHarness("status-idle-target", { hasUI: true, isIdle: () => true });
  try {
    register(harness.pi as never);
    await harness.emitLifecycle("session_start");
    const target = await waitForSessionByName(planner, "status-idle-target");
    const messageId = "status-idle-message";
    assert.equal((await planner.send(target.id, { messageId, text: "Synthetic idle status check", wake: true })).delivered, true);
    await waitForCondition(() => harness.sentMessages.length === 1, "idle receiver injection");
    const status = await planner.getMessageStatus(messageId);
    assert.equal(status.messageId, messageId);
    assert.equal(status.delivery, "socket_delivered");
    assert.equal(status.receiverReceipt?.status, "injected");
    assert.equal(status.execution, "unknown");
    assert.equal(status.completion, "unknown");
  } finally {
    await harness.emitLifecycle("session_shutdown");
    await cleanup();
  }
});

test("public status tool exposes broker relations but leaves old-broker absence unknown", { concurrency: false }, async (t) => {
  const { planner, cleanup } = await setupClients();
  const { default: register } = await import("./index.ts");
  const harness = createExtensionHarness("relations-tool-sender", { hasUI: true, isIdle: () => true });
  try {
    register(harness.pi as never);
    await harness.emitLifecycle("session_start");
    const sender = await waitForSessionByName(planner, "relations-tool-sender");
    const tool = harness.tools.find(tool => tool.name === "intercom")!;
    const sent = await tool.execute("relations-send", { action: "send", to: planner.sessionId, message: "Synthetic metadata-only notice" }, new AbortController().signal, undefined, harness.ctx);
    assert.equal(sent.details?.delivered, true);
    const status = await tool.execute("relations-status", { action: "status", messageId: sent.details?.messageId }, new AbortController().signal, undefined, harness.ctx);
    assert.deepEqual(status.details?.relations, { version: 1, senderSessionId: sender.id, recipientSessionId: planner.sessionId, replyCorrelation: "none" });
    assert.equal(status.details?.execution, "unknown");
    assert.match(status.content[0]?.text ?? "", /broker reply correlation=none/);
    t.mock.method(IntercomClient.prototype, "getMessageStatus", async () => ({ messageId: "legacy", delivery: "unknown", outcomeKnown: false, retryable: false, execution: "unknown", completion: "unknown", replyState: "unknown" }));
    const legacy = await tool.execute("relations-legacy", { action: "status", messageId: "legacy" }, new AbortController().signal, undefined, harness.ctx);
    assert.equal(legacy.details?.relations, undefined);
    assert.match(legacy.content[0]?.text ?? "", /broker relations=unknown/);
  } finally {
    await harness.emitLifecycle("session_shutdown");
    await cleanup();
  }
});

test("receiver receipt timeout remains UNKNOWN and is independently queryable", { concurrency: false }, async () => {
  const { planner, cleanup } = await withEnv("PI_INTERCOM_RECEIPT_TIMEOUT_MS", "80", setupClients);
  const silent = await connectRawRegistered("status-silent-receiver", "status-silent-receiver", { acknowledgesReceipts: true });
  try {
    const messageId = "status-receipt-timeout";
    const sent = await planner.send("status-silent-receiver", { messageId, text: "Synthetic silent receiver" });
    assert.equal(sent.delivery, "unknown");
    assert.equal(sent.outcomeKnown, false);
    const status = await planner.getMessageStatus(messageId);
    assert.equal(status.delivery, "unknown");
    assert.equal(status.outcomeKnown, false);
    assert.equal(status.code, "E_RECEIPT_TIMEOUT");
    assert.equal(status.relations?.replyCorrelation, "unknown", "unconfirmed delivery cannot strengthen correlation");
    assert.equal(status.execution, "unknown");
    assert.equal(status.completion, "unknown");
  } finally {
    silent.socket.destroy();
    await cleanup();
  }
});

test("ask timeout marks UNKNOWN and sends one new bounded escalation notice", { concurrency: false }, async () => {
  await withEnv("PI_INTERCOM_ASK_TIMEOUT_MS", "50", async () => {
    const { planner, cleanup } = await setupClients();
    const senderHarness = createExtensionHarness("bounded-ask-sender", { sessionId: "bounded-ask-sender" });
    const targetHarness = createExtensionHarness("bounded-ask-target", { sessionId: "bounded-ask-target", hasUI: true, isIdle: () => true });
    const alternateHarness = createExtensionHarness("bounded-ask-alternate", { sessionId: "bounded-ask-alternate", hasUI: true, isIdle: () => true });
    try {
      const { default: piIntercomExtension } = await import("./index.ts");
      piIntercomExtension(senderHarness.pi as never);
      piIntercomExtension(targetHarness.pi as never);
      piIntercomExtension(alternateHarness.pi as never);
      await senderHarness.emitLifecycle("session_start");
      await targetHarness.emitLifecycle("session_start");
      await alternateHarness.emitLifecycle("session_start");
      await waitForSessionByName(planner, "bounded-ask-target");
      await waitForSessionByName(planner, "bounded-ask-alternate");
      const intercomTool = senderHarness.tools.find((tool) => tool.name === "intercom")!;
      const result = await intercomTool.execute("bounded-ask-timeout", {
        action: "ask",
        to: "bounded-ask-target",
        message: "Synthetic bounded ask",
        timeoutMs: 50,
        escalateTo: "bounded-ask-alternate",
      }, new AbortController().signal, undefined, senderHarness.ctx);
      assert.equal(result.details?.state, "UNKNOWN");
      assert.equal(result.details?.code, "E_ASK_TIMEOUT");
      assert.equal(result.details?.execution, "unknown");
      assert.equal(result.details?.completion, "unknown");
      assert.match(result.content[0]?.text ?? "", /Outcome: UNKNOWN/);
      await waitForCondition(() => alternateHarness.sentMessages.length === 1, "alternate escalation notice");
      const escalationText = alternateHarness.sentMessages[0]?.message.content ?? "";
      assert.match(escalationText, /new status notification, not a replay/);
      assert.match(escalationText, /Execution\/completion: UNKNOWN/);
      assert.equal(targetHarness.sentMessages.length, 1, "the original ask is sent once only");
    } finally {
      await senderHarness.emitLifecycle("session_shutdown");
      await targetHarness.emitLifecycle("session_shutdown");
      await alternateHarness.emitLifecycle("session_shutdown");
      await cleanup();
    }
  });
});

test("parameter preflight returns actionable JSON before connecting or allocating a message", { concurrency: false }, async () => {
  const { default: piIntercomExtension } = await import("./index.ts");
  const harness = createExtensionHarness("parameter-preflight");
  piIntercomExtension(harness.pi as never);
  // Deliberately do not start the runtime: validation must precede ensureConnected.
  const tool = harness.tools.find((candidate) => candidate.name === "intercom")!;
  const invalid: Array<{ params: Record<string, unknown>; field: string }> = [
    { params: { action: "send", to: "peer", message: "notice", replyTo: "unused" }, field: "replyTo" },
    { params: { action: "send", to: "peer", message: "notice", replyTo: ":omit" }, field: "replyTo" },
    { params: { action: "reply", message: "answer", replyTo: "null" }, field: "replyTo" },
    { params: { action: "cancel", messageId: "unused" }, field: "messageId" },
    { params: { action: "status", messageId: ":omit" }, field: "messageId" },
    { params: { action: "ask", to: "peer", message: "question", escalateTo: "unused" }, field: "escalateTo" },
    { params: { action: "send", to: "peer", message: "notice", supersedes: "undefined" }, field: "supersedes" },
    { params: { action: "send", to: "peer", message: "notice", retryOf: "unused" }, field: "retryOf" },
    { params: { action: "send", to: "peer", message: "notice", messageId: "real-but-inapplicable" }, field: "messageId" },
    { params: { action: "status", to: "worker" }, field: "to" },
    { params: { action: "pending", message: "status update" }, field: "message" },
    { params: { action: "send", message: "notice" }, field: "to" },
    { params: { action: "send", to: "peer" }, field: "message" },
    { params: { action: "cancel" }, field: "messageId" },
    { params: { action: "send", cwd: " ", message: "notice" }, field: "cwd" },
    { params: { action: "send", to: "peer", message: "notice", openProjectPaneIfMissing: true }, field: "cwd" },
  ];
  for (const { params, field } of invalid) {
    const result = await tool.execute("invalid-parameters", params, new AbortController().signal, undefined, harness.ctx);
    assert.equal(result.details?.state, "NOT_SENT", JSON.stringify(params));
    assert.equal(result.isError, true);
    const body = JSON.parse(result.content[0]!.text);
    assert.equal(body.code, "E_INTERCOM_INVALID_PARAMETERS");
    assert.equal(body.field, field);
    assert.equal(body.retryPolicy, "CORRECT_ARGUMENTS_ONCE");
    assert.equal(body.delivered, false);
    assert.ok(body.corrections.length > 0);
    if ((params.action === "status" && field === "to") || (params.action === "pending" && field === "message")) {
      assert.equal(body.corrections[0].intent, "minimal_call");
      assert.match(body.corrections[0].instruction, /Remove unsupported field/);
      assert.match(body.corrections[0].instruction, new RegExp(`same ${params.action} action`));
    }
    assert.equal(result.details?.messageId, undefined);
    assert.equal(body.messageId, undefined);
  }
  assert.deepEqual(harness.entries, [], "preflight must not author or allocate a message");
  assert.deepEqual(harness.sentMessages, [], "preflight must not inject any wake or advisory");
});

test("direct execution strips optional nulls and empty attachments without changing action intent", { concurrency: false }, async () => {
  const { planner, cleanup } = await setupClients();
  const { default: piIntercomExtension } = await import("./index.ts");
  const harness = createExtensionHarness("direct-minimal-send", { sessionId: "direct-minimal-send" });
  try {
    piIntercomExtension(harness.pi as never);
    await harness.emitLifecycle("session_start");
    const tool = harness.tools.find((candidate) => candidate.name === "intercom")!;
    const received = once(planner, "message") as Promise<[SessionInfo, Message]>;
    const result = await tool.execute("direct-minimal-send", {
      action: "send",
      to: "planner",
      message: "one ordinary notice",
      wake: false,
      replyTo: null,
      messageId: null,
      followUp: null,
      attachments: [],
    } as never, new AbortController().signal, undefined, harness.ctx);
    assert.equal(result.details?.delivered, true);
    const [, message] = await received;
    assert.equal(message.replyTo, undefined);
    assert.deepEqual(message.content.attachments, undefined);
    assert.equal(harness.entries.filter((entry) => entry.type === "intercom_sent").length, 1);
  } finally {
    await harness.emitLifecycle("session_shutdown");
    await cleanup();
  }
});

test("strict optional nulls preserve minimal send semantics and never turn strings into omissions", { concurrency: false }, async () => {
  const { planner, orchestrator, cleanup } = await setupClients();
  const { default: piIntercomExtension } = await import("./index.ts");
  const harness = createExtensionHarness("nullable-send", { sessionId: "nullable-send" });
  try {
    piIntercomExtension(harness.pi as never);
    await harness.emitLifecycle("session_start");
    const tool = harness.tools.find((candidate) => candidate.name === "intercom")!;
    assert.deepEqual(tool.constrainedSampling, { type: "json_schema", strict: "prefer" });
    // Exercise the pinned SDK's actual Responses adapter without a provider request.
    const { convertResponsesTools } = await import(new URL("./api/openai-responses-shared.js", import.meta.resolve("@earendil-works/pi-ai")).href);
    const [wireTool] = convertResponsesTools([tool], { strict: null, supportsStrictMode: true });
    assert.equal(wireTool.strict, true);
    assert.ok(wireTool.parameters.properties.replyTo.anyOf.some((variant: { type: string }) => variant.type === "null"));
    assert.ok(wireTool.parameters.properties.messageId.anyOf.some((variant: { type: string }) => variant.type === "null"));
    const primary = { action: "send", to: "orchestrator", message: "One notice only.", wake: false };
    const args = validateToolArguments(tool as never, {
      id: "nullable-args", name: "intercom", arguments: { ...primary, replyTo: null, messageId: null, followUp: null },
    });
    assert.deepEqual(args, primary, "the host restores optional nulls to absence before execution");
    const received = once(orchestrator, "message") as Promise<[SessionInfo, Message]>;
    const result = await tool.execute("nullable-send", args, new AbortController().signal, undefined, harness.ctx);
    assert.equal(result.details?.delivered, true);
    assert.equal((await received)[1].replyTo, undefined);
    const invalidArgs = validateToolArguments(tool as never, {
      id: "placeholder-args", name: "intercom", arguments: { ...primary, replyTo: "unused" },
    });
    assert.equal(invalidArgs.replyTo, "unused", "string shape validation cannot establish routing intent");
    const rejected = await tool.execute("placeholder-send", invalidArgs, new AbortController().signal, undefined, harness.ctx);
    assert.equal(rejected.details?.state, "NOT_SENT");
    assert.equal(harness.entries.filter((entry) => entry.type === "intercom_sent").length, 1);
    await waitForSessionByName(planner, "nullable-send");
  } finally {
    await harness.emitLifecycle("session_shutdown");
    await cleanup();
  }
});

test("prepareArguments repairs provider omission tokens without weakening routing-ID safety", { concurrency: false }, async () => {
  const { default: piIntercomExtension } = await import("./index.ts");
  const harness = createExtensionHarness("prepare-arguments");
  piIntercomExtension(harness.pi as never);
  const tool = harness.tools.find((candidate) => candidate.name === "intercom")!;
  const prepare = (tool as unknown as { prepareArguments?: (args: unknown) => Record<string, unknown> }).prepareArguments;
  assert.ok(prepare, "intercom must expose the host argument preparation hook");

  const preparedList = prepare!({
    action: "list-cwd",
    to: "unused",
    message: "unused",
    replyTo: "unused",
    messageId: "unused",
    cwd: "unused",
  });
  assert.deepEqual(preparedList, { action: "list-cwd" });
  const validatedList = validateToolArguments(tool as never, {
    id: "prepared-list", name: "intercom", arguments: preparedList,
  });
  assert.deepEqual(validatedList, { action: "list-cwd" });

  const preparedSend = prepare!({
    action: "send",
    to: "peer",
    message: "notice",
    wake: "unused",
    attachments: [],
    replyTo: "unused",
  });
  assert.equal(preparedSend.wake, undefined);
  assert.deepEqual(preparedSend.attachments, []);
  assert.equal(preparedSend.replyTo, "unused", "routing IDs must remain fail-closed");
  const validatedSend = validateToolArguments(tool as never, {
    id: "prepared-send", name: "intercom", arguments: preparedSend,
  });
  assert.equal(validatedSend.replyTo, "unused");

  const preparedAsk = prepare!({
    action: "ask",
    to: "peer",
    message: "question",
    followUp: { afterMs: "unused", expiresAt: "unused", goal: "unused", phase: "unused" },
  });
  assert.deepEqual(preparedAsk.followUp, {});
  const validatedAsk = validateToolArguments(tool as never, {
    id: "prepared-ask", name: "intercom", arguments: preparedAsk,
  });
  assert.deepEqual(validatedAsk.followUp, {});

  const readOnlyExtra = prepare!({ action: "list-cwd", to: "real-target" });
  assert.deepEqual(readOnlyExtra, { action: "list-cwd" }, "read-only actions can discard unrelated extras without changing intent");

  const realReplyId = prepare!({ action: "send", to: "peer", message: "notice", replyTo: "real-message-id" });
  assert.equal(realReplyId.replyTo, "real-message-id");
  const sideEffectingExtra = prepare!({ action: "send", to: "peer", message: "notice", messageId: "real-message-id" });
  assert.equal(sideEffectingExtra.messageId, "real-message-id", "side-effecting actions retain real unsupported values for fail-closed validation");
});

test("unresolved reply IDs return correction JSON only before any send attempt", { concurrency: false }, async () => {
  const { cleanup } = await setupClients();
  const { default: piIntercomExtension } = await import("./index.ts");
  const harness = createExtensionHarness("unresolved-reply", { sessionId: "unresolved-reply" });
  const originalSend = IntercomClient.prototype.send;
  let sendAttempts = 0;
  try {
    piIntercomExtension(harness.pi as never);
    await harness.emitLifecycle("session_start");
    IntercomClient.prototype.send = function (...args: Parameters<typeof originalSend>) {
      sendAttempts += 1;
      return originalSend.apply(this, args);
    };
    const tool = harness.tools.find((candidate) => candidate.name === "intercom")!;
    for (const action of ["send", "reply"]) {
      const result = await tool.execute("unresolved-reply", {
        action, to: "orchestrator", message: "Do not convert this into a new notification.", replyTo: "nonexistent-ask-id",
      }, new AbortController().signal, undefined, harness.ctx);
      assert.equal(result.isError, true);
      assert.equal(result.details?.state, "NOT_SENT");
      const body = JSON.parse(result.content[0]!.text);
      assert.equal(body.field, "replyTo");
      assert.match(body.reason, /No pending ask with message ID/);
      assert.ok(body.corrections.some((correction: { instruction: string }) => correction.instruction.includes("pending")));
      assert.equal(body.messageId, undefined);
    }
    assert.equal(sendAttempts, 0, "unbound reply IDs must never be retried as an ordinary send");
    assert.deepEqual(harness.entries, []);
  } finally {
    IntercomClient.prototype.send = originalSend;
    await harness.emitLifecycle("session_shutdown");
    await cleanup();
  }
});

test("ask self-heals empty optional escalation and follow-up fields without dropping the primary message", { concurrency: false }, async () => {
  const { planner, orchestrator, cleanup } = await setupClients();
  const { default: piIntercomExtension } = await import("./index.ts");
  const senderHarness = createExtensionHarness("parameter-normalizer-sender", { sessionId: "parameter-normalizer-sender" });
  const received: Message[] = [];
  orchestrator.on("message", async (_from, message) => {
    received.push(message);
    if (message.expectsReply) {
      await orchestrator.send(senderHarness.ctx.sessionManager.getSessionId(), { text: "Primary ask received.", replyTo: message.id });
    }
  });

  try {
    piIntercomExtension(senderHarness.pi as never);
    await senderHarness.emitLifecycle("session_start");
    await waitForSessionByName(planner, "parameter-normalizer-sender");
    const intercomTool = senderHarness.tools.find((tool) => tool.name === "intercom")!;

    const result = await intercomTool.execute("parameter-normalizer", {
      action: "ask",
      to: "orchestrator",
      message: "Primary ask with malformed optional controls.",
      escalateTo: "",
      followUp: { afterMs: 1000, expiresAt: "" },
    }, new AbortController().signal, undefined, senderHarness.ctx);

    assert.equal(received.length, 1, "the primary ask is sent exactly once");
    assert.equal(received[0]?.content.text, "Primary ask with malformed optional controls.");
    assert.equal(received[0]?.expectsReply, true);
    assert.equal(result.details?.error, undefined);
    assert.deepEqual(result.details?.parameterWarnings, [
      "Ignored invalid escalateTo; the option was omitted.",
      "Ignored invalid followUp; the primary ask will continue without a reminder.",
    ]);
    assert.match(result.content[0]?.text ?? "", /Parameter normalization:/);
  } finally {
    await senderHarness.emitLifecycle("session_shutdown");
    await cleanup();
  }
});

test("ask cancellation after allocation returns UNKNOWN evidence instead of a bare Cancelled error", { concurrency: false }, async () => {
  const { planner, orchestrator, cleanup } = await setupClients();
  const { default: piIntercomExtension } = await import("./index.ts");
  const senderHarness = createExtensionHarness("cancel-after-allocation", { sessionId: "cancel-after-allocation" });
  const controller = new AbortController();
  const received = once(orchestrator, "message") as Promise<[SessionInfo, Message]>;

  try {
    piIntercomExtension(senderHarness.pi as never);
    await senderHarness.emitLifecycle("session_start");
    await waitForSessionByName(planner, "cancel-after-allocation");
    const intercomTool = senderHarness.tools.find((tool) => tool.name === "intercom")!;
    const resultPromise = intercomTool.execute("cancel-after-allocation", {
      action: "ask",
      to: "orchestrator",
      message: "This ask will be cancelled after send.",
    }, controller.signal, undefined, senderHarness.ctx);
    const [, message] = await received;
    assert.equal(message.expectsReply, true);
    controller.abort();

    const result = await resultPromise;
    assert.equal(result.details?.error, true);
    assert.equal(result.details?.code, "E_ASK_CANCELLED");
    assert.equal(result.details?.state, "UNKNOWN");
    assert.equal(typeof result.details?.messageId, "string");
    assert.match(result.content[0]?.text ?? "", /original request was not resent/);
  } finally {
    await senderHarness.emitLifecycle("session_shutdown");
    await cleanup();
  }
});

test("reply falls back to one ordinary response when the delivered ask edge was cancelled", { concurrency: false }, async () => {
  const { orchestrator, cleanup } = await setupClients();
  const { default: piIntercomExtension } = await import("./index.ts");
  const harness = createExtensionHarness("stale-reply-worker", { hasUI: true, isIdle: () => true });
  const workerReplies: Message[] = [];
  orchestrator.on("message", (_from, message) => workerReplies.push(message));

  try {
    piIntercomExtension(harness.pi as never);
    await harness.emitLifecycle("session_start");
    const worker = await waitForSessionByName(orchestrator, "stale-reply-worker");
    const askId = "stale-reply-fallback-ask";
    assert.equal((await orchestrator.send(worker.id, { messageId: askId, text: "The sender may cancel this waiter.", expectsReply: true })).delivered, true);
    await waitForCondition(() => harness.sentMessages.length === 1, "stale ask injection");
    orchestrator.cancelAsk(askId);
    await new Promise((resolve) => setTimeout(resolve, 25));

    const intercomTool = harness.tools.find((tool) => tool.name === "intercom")!;
    const result = await intercomTool.execute("stale-reply-fallback", {
      action: "reply",
      replyTo: askId,
      message: "The delivered request is acknowledged.",
    }, new AbortController().signal, undefined, harness.ctx);

    assert.equal(result.details?.error, undefined);
    assert.equal(result.details?.demoted, "late_reply");
    await waitForCondition(() => workerReplies.some((message) => message.content.text === "The delivered request is acknowledged."), "late reply response");
    const lateReply = workerReplies.find((message) => message.content.text === "The delivered request is acknowledged.")!;
    assert.equal(lateReply.replyTo, undefined, "late reply must be delivered as a regular message");
  } finally {
    await harness.emitLifecycle("session_shutdown");
    await cleanup();
  }
});

test("idle inbound asks include an exact replyTo hint", { concurrency: false }, async () => {
  const { default: piIntercomExtension } = await import("./index.ts");
  const { planner, cleanup } = await setupClients();
  const harness = createExtensionHarness("idle-ask-hint-worker", { hasUI: true, isIdle: () => true });

  try {
    piIntercomExtension(harness.pi as never);
    await harness.emitLifecycle("session_start");
    const worker = await waitForSessionByName(planner, "idle-ask-hint-worker");
    assert.equal((await planner.send(worker.id, {
      messageId: "idle-exact-ask",
      text: "Please answer this question.",
      expectsReply: true,
    })).delivered, true);
    await new Promise((resolve) => setTimeout(resolve, 20));

    assert.equal(harness.sentMessages.length, 1);
    assert.deepEqual(harness.sentMessages[0]?.options, { triggerTurn: true }, "idle ask retains the native custom source");
    assert.equal(nativeWakeCount(harness), 1, "idle ask wakes through the normal prompt lifecycle");
    assert.match(harness.sentMessages[0]?.message.content ?? "", /intercom\(\{ action: "reply", replyTo: "idle-exact-ask", message: "\.\.\." \}\)/);
  } finally {
    await harness.emitLifecycle("session_shutdown");
    await cleanup();
  }
});

test("Pi 1.1 retains the legacy wake prompt while ordinary notices stay silent", { concurrency: false }, async () => {
  await withIntercomConfig({ inboundTrigger: "replies" }, async () => {
    const { default: register } = await import("./index.ts");
    const { planner, cleanup } = await setupClients();
    const harness = createExtensionHarness("legacy-native-boundary", { hasUI: true, isIdle: () => true });
    try {
      register(harness.pi as never, "1.1.0");
      await harness.emitLifecycle("session_start");
      const worker = await waitForSessionByName(planner, "legacy-native-boundary");
      await planner.send(worker.id, { messageId: "legacy-notice", text: "Context only", wake: false });
      await waitForCondition(() => harness.sentMessages.length === 1, "legacy notice");
      assert.deepEqual(harness.sentMessages[0]?.options, { triggerTurn: false });
      assert.deepEqual(harness.userMessages, []);
      await planner.send(worker.id, { messageId: "legacy-action", text: "Action", wake: true });
      await waitForCondition(() => harness.sentMessages.length === 2, "legacy action");
      assert.equal(harness.sentMessages[1]?.options, undefined);
      assert.deepEqual(harness.userMessages, ["New intercom message above."]);
    } finally {
      await harness.emitLifecycle("session_shutdown");
      await cleanup();
    }
  });
});

test("on Pi 1.2.0 and newer, idle sessions wake through triggerTurn without a wake line", { concurrency: false }, async () => {
  const { default: piIntercomExtension } = await import("./index.ts");
  const { planner, cleanup } = await setupClients();
  const harness = createExtensionHarness("trigger-turn-worker", { hasUI: true, isIdle: () => true });

  try {
    piIntercomExtension(harness.pi as never, "1.2.0");
    await harness.emitLifecycle("session_start");
    const worker = await waitForSessionByName(planner, "trigger-turn-worker");

    assert.equal((await planner.send(worker.id, { messageId: "trigger-turn", text: "Handle this now" })).delivered, true);
    await waitForCondition(() => harness.sentMessages.length === 1, "injected message");
    assert.deepEqual(harness.sentMessages[0]?.options, { triggerTurn: true });
    assert.deepEqual(harness.userMessages, []);
  } finally {
    await harness.emitLifecycle("session_shutdown");
    await cleanup();
  }
});

test("Pi before 0.87 keeps steering a busy message: it has no agent_before_settle", { concurrency: false }, async () => {
  const { default: piIntercomExtension } = await import("./index.ts");
  const { planner, cleanup } = await setupClients();
  const harness = createExtensionHarness("old-pi-worker", { hasUI: true, isIdle: () => false, sessionId: "session-old-pi-worker" });
  try {
    piIntercomExtension(harness.pi as never, "0.86.0");
    await harness.emitLifecycle("session_start");
    const worker = await waitForSessionByName(planner, "old-pi-worker");
    await harness.emitLifecycle("agent_start");
    assert.equal((await planner.send(worker.id, { text: "busy on old Pi" })).delivered, true);
    await waitForCondition(() => harness.sentMessages.length === 1, "busy message");
    assert.deepEqual(harness.sentMessages[0]?.options, { deliverAs: "steer" });
  } finally {
    await harness.emitLifecycle("session_shutdown");
    await cleanup();
  }
});

test("a noWake send reaches an idle session without starting a turn", { concurrency: false }, async () => {
  const { default: piIntercomExtension } = await import("./index.ts");
  const { planner, orchestrator, cleanup } = await setupClients();

  try {
    for (const piVersion of ["1.1.0", "1.2.0"]) {
      const name = `no-wake-worker-${piVersion}`;
      const harness = createExtensionHarness(name, { hasUI: true, isIdle: () => true, sessionId: `session-${name}` });
      try {
        piIntercomExtension(harness.pi as never, piVersion);
        await harness.emitLifecycle("session_start");
        const worker = await waitForSessionByName(planner, name);

        assert.equal((await planner.send(worker.id, { text: "Paused the job, no reply needed", noWake: true })).delivered, true);
        await waitForCondition(() => harness.sentMessages.length === 1, "no-wake message");
        assert.deepEqual(harness.sentMessages[0]?.options, { triggerTurn: false }, piVersion);
        assert.match(harness.sentMessages[0]?.message.content ?? "", /sent without waking you/);
        assert.deepEqual(harness.userMessages, [], piVersion);

        assert.equal((await planner.send(worker.id, { text: "Handle this now" })).delivered, true);
        await waitForCondition(() => harness.sentMessages.length === 2, "waking message");
        assert.ok(harness.sentMessages[1]?.options?.triggerTurn || harness.userMessages.length === 1, `${piVersion} still wakes for a normal message`);

        const intercomTool = harness.tools.find((tool) => tool.name === "intercom")!;
        for (const noWake of [true, false]) {
          const received = once(orchestrator, "message") as Promise<[SessionInfo, Message]>;
          const result = await intercomTool.execute(`no-wake-${noWake}`, { action: "send", to: "orchestrator", message: "fyi", noWake }, new AbortController().signal, undefined, harness.ctx);
          assert.notEqual(result.details?.error, true);
          assert.equal((await received)[1].noWake, noWake ? true : undefined);
        }
      } finally {
        await harness.emitLifecycle("session_shutdown");
      }
    }
  } finally {
    await cleanup();
  }
});

test("an idle wake sent by another extension covers intercom messages, and intercom's wake blocks theirs", { concurrency: false }, async () => {
  const { default: piIntercomExtension } = await import("./index.ts");
  const { planner, cleanup } = await setupClients();
  const harness = createExtensionHarness("shared-wake-worker", { hasUI: true, isIdle: () => true });
  // The cross-extension contract that pi-subagents' parent wake reads and writes.
  const reservations = (globalThis as Record<symbol, WeakMap<object, { sessionId: string; sentAt?: number }>>)[Symbol.for("pi.idle-wake.v1")];
  const sessionManager = harness.ctx.sessionManager;

  try {
    piIntercomExtension(harness.pi as never);
    await harness.emitLifecycle("session_start");
    const worker = await waitForSessionByName(planner, "shared-wake-worker");
    reservations.set(sessionManager, { sessionId: sessionManager.getSessionId(), sentAt: Date.now() });

    assert.equal((await planner.send(worker.id, { messageId: "shared-wake-1", text: "First" })).delivered, true);
    await waitForCondition(() => harness.sentMessages.length === 1, "first injected message");
    assert.deepEqual(harness.userMessages, [], "a second wake prompt during the other wake's preflight throws in Pi");

    await harness.emitLifecycle("agent_start");
    await harness.emitLifecycle("agent_end");
    assert.equal(reservations.get(sessionManager)?.sentAt, undefined, "a started run releases the shared wake");
    assert.equal((await planner.send(worker.id, { messageId: "shared-wake-2", text: "Second" })).delivered, true);
    await waitForCondition(() => harness.sentMessages.length === 2, "second injected message");
    assert.equal(nativeWakeCount(harness), 1);
    assert.notEqual(reservations.get(sessionManager)?.sentAt, undefined, "other extensions see intercom's wake");
  } finally {
    await harness.emitLifecycle("session_shutdown");
    await cleanup();
  }
});

test("broker rejects changed duplicate message IDs and replays identical sends without reinjection", { concurrency: false }, async () => {
  const { default: piIntercomExtension } = await import("./index.ts");
  const { planner, cleanup } = await setupClients();
  const harness = createExtensionHarness("dedupe-worker", { hasUI: true });

  try {
    piIntercomExtension(harness.pi as never);
    await harness.emitLifecycle("session_start");
    const worker = await waitForSessionByName(planner, "dedupe-worker");
    const receipts: string[] = [];
    const unsubscribeReceipts = planner.onMessageReceipt((_from, receipt) => {
      if (receipt.messageId === "duplicate-inbound") receipts.push(receipt.detail ? `${receipt.status}:${receipt.detail}` : receipt.status);
    });

    try {
      const first = await planner.send(worker.id, { messageId: "duplicate-inbound", text: "First copy" });
      const changed = await planner.send(worker.id, { messageId: "duplicate-inbound", text: "Second copy" });
      const replay = await planner.send(worker.id, { messageId: "duplicate-inbound", text: "First copy" });
      assert.equal(first.delivered, true);
      assert.equal(changed.delivered, false);
      assert.equal(changed.code, "E_MESSAGE_ID_REUSE");
      assert.equal(replay.delivered, true);
      await new Promise((resolve) => setTimeout(resolve, 100));
    } finally {
      unsubscribeReceipts();
    }

    assert.equal(harness.sentMessages.length, 1);
    assert.ok(receipts.includes("receiver_received"));
    assert.ok(receipts.includes("acknowledged:accepted by receiver"));
    assert.ok(receipts.includes("injected"));
    const sent = harness.sentMessages[0]!;
    assert.match(sent.message.content ?? "", /id duplicate-inbound/);
    assert.match(sent.message.content ?? "", /seq 1/);
    assert.match(sent.message.content ?? "", /broker delivered/);
    assert.match(sent.message.content ?? "", /receiver received/);
    assert.match(sent.message.content ?? "", /injected/);
    const details = sent.message.details as { message?: Message };
    assert.equal(details.message?.id, "duplicate-inbound");
    assert.equal(details.message?.senderSequence, 1);
    assert.equal(typeof details.message?.brokerReceivedAt, "number");
    assert.equal(typeof details.message?.brokerDeliveredAt, "number");
    assert.equal(typeof details.message?.receiverReceivedAt, "number");
    assert.equal(typeof details.message?.injectedAt, "number");
  } finally {
    await harness.emitLifecycle("session_shutdown");
    await cleanup();
  }
});

test("busy interactive sessions steer same-sender messages in sequence order", { concurrency: false }, async () => {
  const { default: piIntercomExtension } = await import("./index.ts");
  const { planner, cleanup } = await setupClients();
  let idle = false;
  const harness = createExtensionHarness("sequence-worker", {
    hasUI: true,
    isIdle: () => idle,
  });

  try {
    piIntercomExtension(harness.pi as never, "0.87.1");
    await harness.emitLifecycle("session_start");
    const worker = await waitForSessionByName(planner, "sequence-worker");
    await harness.emitLifecycle("agent_start");
    const receipts = new Map<string, string[]>();
    const unsubscribeReceipts = planner.onMessageReceipt((_from, receipt) => {
      const statuses = receipts.get(receipt.messageId) ?? [];
      statuses.push(receipt.status);
      receipts.set(receipt.messageId, statuses);
    });

    assert.equal((await planner.send(worker.id, { messageId: "sequence-1", text: "First steered message" })).delivered, true);
    assert.equal((await planner.send(worker.id, { messageId: "sequence-2", text: "Second steered message" })).delivered, true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(harness.sentMessages.length, 2);
    assert.match(harness.sentMessages[0]?.message.content ?? "", /First steered message/);
    assert.match(harness.sentMessages[1]?.message.content ?? "", /Second steered message/);
    assert.equal(harness.sentMessages[0]?.options?.triggerTurn, false);
    assert.equal(harness.sentMessages[1]?.options?.triggerTurn, false);

    idle = true;
    await harness.emitLifecycle("agent_end");
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(harness.sentMessages.length, 2, "steered messages must not be injected again at idle");
    const firstDetails = harness.sentMessages[0]?.message.details as { message?: Message } | undefined;
    const secondDetails = harness.sentMessages[1]?.message.details as { message?: Message } | undefined;
    assert.equal(firstDetails?.message?.senderSequence, 1);
    assert.equal(secondDetails?.message?.senderSequence, 2);
    assert.deepEqual(receipts.get("sequence-1"), ["receiver_received", "acknowledged", "injected"]);
    assert.deepEqual(receipts.get("sequence-2"), ["receiver_received", "acknowledged", "injected"]);
    unsubscribeReceipts();
  } finally {
    await harness.emitLifecycle("session_shutdown");
    await cleanup();
  }
});

for (const outcome of ["success", "failure", "abort", "cancel"]) {
  test(`busy without an agent run holds inbound messages through compaction ${outcome}`, { concurrency: false }, async () => {
    const { default: piIntercomExtension } = await import("./index.ts");
    const { planner, cleanup } = await setupClients();
    let idle = false;
    const harness = createExtensionHarness(`compact-${outcome}`, { hasUI: true, isIdle: () => idle });
    try {
      piIntercomExtension(harness.pi as never);
      await harness.emitLifecycle("session_start");
      const target = await waitForSessionByName(planner, `compact-${outcome}`);
      const receipts = new Map<string, string[]>();
      const unsubscribe = planner.onMessageReceipt((_from, receipt) => {
        const statuses = receipts.get(receipt.messageId) ?? [];
        statuses.push(receipt.status);
        receipts.set(receipt.messageId, statuses);
      });
      assert.equal((await planner.send(target.id, { messageId: `${outcome}-1`, text: "First held" })).delivered, true);
      assert.equal((await planner.send(target.id, { messageId: `${outcome}-2`, text: "Second held" })).delivered, true);
      await waitForCondition(() => receipts.get(`${outcome}-1`)?.includes("queued") === true, "first queued receipt");
      await waitForCondition(() => receipts.get(`${outcome}-2`)?.includes("queued") === true, "second queued receipt");
      assert.equal(harness.sentMessages.length, 0);
      assert.deepEqual(receipts.get(`${outcome}-1`), ["receiver_received", "acknowledged", "queued"]);
      assert.deepEqual(receipts.get(`${outcome}-2`), ["receiver_received", "acknowledged", "queued"]);
      // No lifecycle event is needed: Pi becomes idle after success, failure, abort or cancellation.
      idle = true;
      await waitForCondition(() => harness.sentMessages.length === 2, "two injected messages");
      assert.equal(harness.sentMessages.length, 2);
      assert.match(harness.sentMessages[0]?.message.content ?? "", /First held/);
      assert.match(harness.sentMessages[1]?.message.content ?? "", /Second held/);
      assert.deepEqual(harness.sentMessages.map(({ options }) => options), [{ triggerTurn: true }, undefined]);
      assert.equal(nativeWakeCount(harness), 1, "one wake covers both messages");
      await waitForCondition(() => receipts.get(`${outcome}-1`)?.includes("injected") === true, "first injected receipt");
      await waitForCondition(() => receipts.get(`${outcome}-2`)?.includes("injected") === true, "second injected receipt");
      assert.deepEqual(receipts.get(`${outcome}-1`), ["receiver_received", "acknowledged", "queued", "injected"]);
      assert.deepEqual(receipts.get(`${outcome}-2`), ["receiver_received", "acknowledged", "queued", "injected"]);
      unsubscribe();
    } finally {
      await harness.emitLifecycle("session_shutdown");
      await cleanup();
    }
  });
}

test("shutdown discards inbound messages held during compaction", { concurrency: false }, async () => {
  const { default: piIntercomExtension } = await import("./index.ts");
  const { planner, cleanup } = await setupClients();
  let idle = false;
  const harness = createExtensionHarness("compact-shutdown", { hasUI: true, isIdle: () => idle });
  const receipts: string[] = [];
  const unsubscribe = planner.onMessageReceipt((_from, receipt) => {
    if (receipt.messageId === "compact-shutdown-message") receipts.push(receipt.status);
  });
  try {
    piIntercomExtension(harness.pi as never);
    await harness.emitLifecycle("session_start");
    const target = await waitForSessionByName(planner, "compact-shutdown");
    assert.equal((await planner.send(target.id, { messageId: "compact-shutdown-message", text: "Held" })).delivered, true);
    await waitForCondition(() => receipts.includes("queued"), "compaction queued receipt");
    assert.equal(harness.sentMessages.length, 0);
    await harness.emitLifecycle("session_shutdown");
    await waitForCondition(() => receipts.includes("expired"), "shutdown expired receipt");
    idle = true;
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(harness.sentMessages.length, 0);
    assert.deepEqual(receipts, ["receiver_received", "acknowledged", "queued", "expired"]);
  } finally {
    unsubscribe();
    await cleanup();
  }
});

test("cancelling a compaction-held message drops it before injection", { concurrency: false }, async () => {
  const { default: piIntercomExtension } = await import("./index.ts");
  const { planner, cleanup } = await setupClients();
  let idle = false;
  const harness = createExtensionHarness("compact-cancel", { hasUI: true, isIdle: () => idle });
  const receipts: string[] = [];
  const unsubscribe = planner.onMessageReceipt((_from, receipt) => {
    if (receipt.messageId === "compact-cancel-message") receipts.push(receipt.status);
  });
  try {
    piIntercomExtension(harness.pi as never);
    await harness.emitLifecycle("session_start");
    const target = await waitForSessionByName(planner, "compact-cancel");
    assert.equal((await planner.send(target.id, { messageId: "compact-cancel-message", text: "Held" })).delivered, true);
    await waitForCondition(() => receipts.includes("queued"), "compaction queued receipt");
    assert.equal((await planner.cancelMessage("compact-cancel-message")).delivered, true);
    await waitForCondition(() => receipts.includes("cancelled"), "compaction cancelled receipt");
    idle = true;
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(harness.sentMessages.length, 0);
    assert.deepEqual(receipts, ["receiver_received", "acknowledged", "queued", "cancelled"]);
  } finally {
    unsubscribe();
    await harness.emitLifecycle("session_shutdown");
    await cleanup();
  }
});

test("runtime replacement discards held inbound messages", { concurrency: false }, async () => {
  const { default: piIntercomExtension } = await import("./index.ts");
  const { planner, cleanup } = await setupClients();
  let idle = false;
  const harness = createExtensionHarness("compact-replacement", { hasUI: true, isIdle: () => idle });
  try {
    piIntercomExtension(harness.pi as never);
    await harness.emitLifecycle("session_start");
    const target = await waitForSessionByName(planner, "compact-replacement");
    assert.equal((await planner.send(target.id, { messageId: "compact-replacement-message", text: "Old runtime" })).delivered, true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(harness.sentMessages.length, 0);
    await harness.emitLifecycle("session_start");
    idle = true;
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(harness.sentMessages.length, 0);
  } finally {
    await harness.emitLifecycle("session_shutdown");
    await cleanup();
  }
});

test("held inbound messages steer when an agent run is busy after compaction", { concurrency: false }, async () => {
  const { default: piIntercomExtension } = await import("./index.ts");
  const { planner, cleanup } = await setupClients();
  const harness = createExtensionHarness("compact-busy", { hasUI: true, isIdle: () => false });
  try {
    piIntercomExtension(harness.pi as never, "0.87.1");
    await harness.emitLifecycle("session_start");
    const target = await waitForSessionByName(planner, "compact-busy");
    assert.equal((await planner.send(target.id, { messageId: "compact-busy-message", text: "Steer later" })).delivered, true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(harness.sentMessages.length, 0);
    await harness.emitLifecycle("agent_start");
    assert.equal(harness.sentMessages.length, 1);
    assert.equal(harness.sentMessages[0]?.options?.triggerTurn, false);
  } finally {
    await harness.emitLifecycle("session_shutdown");
    await cleanup();
  }
});

test("human-first leaves non-UI sessions on the busy auto-reply path after compaction", { concurrency: false }, async () => {
  await withIntercomConfig({ busyDelivery: "human-first" }, async () => {
    const { default: piIntercomExtension } = await import("./index.ts");
    const { planner, cleanup } = await setupClients();
    const harness = createExtensionHarness("human-first-pipe", { hasUI: false, isIdle: () => false });
    try {
      piIntercomExtension(harness.pi as never);
      await harness.emitLifecycle("session_start");
      const target = await waitForSessionByName(planner, "human-first-pipe");
      const askId = "human-first-pipe-ask";
      const replyPromise = waitForReply(planner, askId, 1000);
      assert.equal((await planner.send(target.id, { messageId: askId, text: "Still there?", expectsReply: true })).delivered, true);
      await new Promise((resolve) => setTimeout(resolve, 20));
      await harness.emitLifecycle("agent_start");
      const reply = await replyPromise;
      assert.match(reply.message.content.text, /non-interactive|cannot respond/i);
      assert.equal(harness.sentMessages.length, 0);
    } finally {
      await harness.emitLifecycle("session_shutdown");
      await cleanup();
    }
  });
});

test("human-first releases the next held peer only after the woken run starts", { concurrency: false }, async () => {
  await withIntercomConfig({ busyDelivery: "human-first" }, async () => {
    const { default: piIntercomExtension } = await import("./index.ts");
    const { planner, cleanup } = await setupClients();
    let idle = false;
    const harness = createExtensionHarness("human-first-wake", { hasUI: true, isIdle: () => idle });
    try {
      piIntercomExtension(harness.pi as never);
      await harness.emitLifecycle("session_start");
      const target = await waitForSessionByName(planner, "human-first-wake");
      await harness.emitLifecycle("agent_start");
      const queued = new Set<string>();
      const unsubscribe = planner.onMessageReceipt((_from, receipt) => {
        if (receipt.status === "queued") queued.add(receipt.messageId);
      });
      assert.equal((await planner.send(target.id, { messageId: "peer-a", text: "Peer A" })).delivered, true);
      assert.equal((await planner.send(target.id, { messageId: "peer-b", text: "Peer B" })).delivered, true);
      await waitForCondition(() => queued.has("peer-a") && queued.has("peer-b"), "both peers held");
      unsubscribe();

      // The run ends; the wake prompt's preflight keeps Pi idle across several flush ticks.
      idle = true;
      await waitForCondition(() => harness.sentMessages.length === 1, "peer A injected");
      await new Promise((resolve) => setTimeout(resolve, 350));
      assert.equal(harness.sentMessages.length, 1, "peer B must wait for a later turn");
      assert.equal(nativeWakeCount(harness), 1);

      await harness.emitLifecycle("agent_start");
      await waitForCondition(() => harness.sentMessages.length === 2, "peer B injected");
      assert.match(harness.sentMessages[1]?.message.content ?? "", /Peer B/);
    } finally {
      await harness.emitLifecycle("session_shutdown");
      await cleanup();
    }
  });
});

test("explicit cancel acknowledges that a steered inbound message may already be processed", { concurrency: false }, async () => {
  const { default: piIntercomExtension } = await import("./index.ts");
  const { planner, cleanup } = await setupClients();
  let idle = false;
  const harness = createExtensionHarness("cancel-worker", {
    hasUI: true,
    isIdle: () => idle,
  });

  try {
    piIntercomExtension(harness.pi as never, "0.87.1");
    await harness.emitLifecycle("session_start");
    const worker = await waitForSessionByName(planner, "cancel-worker");
    await harness.emitLifecycle("agent_start");
    const receipts: string[] = [];
    const unsubscribeReceipts = planner.onMessageReceipt((_from, receipt) => {
      if (receipt.messageId === "cancel-steered") receipts.push(receipt.status);
    });

    assert.equal((await planner.send(worker.id, { messageId: "cancel-steered", text: "Cancel after steering", expectsReply: true })).delivered, true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(harness.sentMessages.length, 1);
    assert.equal(harness.sentMessages[0]?.options?.triggerTurn, false);
    assert.equal((await planner.cancelMessage("cancel-steered")).delivered, true);
    await new Promise((resolve) => setTimeout(resolve, 20));

    idle = true;
    await harness.emitLifecycle("agent_end");
    await new Promise((resolve) => setTimeout(resolve, 20));

    assert.equal(harness.sentMessages.length, 1);
    assert.deepEqual(receipts, ["receiver_received", "acknowledged", "injected", "cancellation_requested"]);
    unsubscribeReceipts();
  } finally {
    await harness.emitLifecycle("session_shutdown");
    await cleanup();
  }
});

test("intercom cancel action requests cancellation for a sent message", { concurrency: false }, async () => {
  const { default: piIntercomExtension } = await import("./index.ts");
  const { planner, cleanup } = await setupClients();
  let idle = false;
  const senderHarness = createExtensionHarness("cancel-sender", { sessionId: "session-cancel-sender" });
  const receiverHarness = createExtensionHarness("cancel-tool-worker", {
    hasUI: true,
    isIdle: () => idle,
    sessionId: "session-cancel-tool-worker",
  });

  try {
    piIntercomExtension(senderHarness.pi as never);
    piIntercomExtension(receiverHarness.pi as never, "0.87.1");
    await senderHarness.emitLifecycle("session_start");
    await receiverHarness.emitLifecycle("session_start");
    await waitForSessionByName(planner, "cancel-tool-worker");
    await receiverHarness.emitLifecycle("agent_start");
    const intercomTool = senderHarness.tools.find((tool) => tool.name === "intercom")!;

    const sendResult = await intercomTool.execute("send-before-cancel", { action: "send", to: "cancel-tool-worker", message: "Cancel this through the tool" }, new AbortController().signal, undefined, senderHarness.ctx);
    const messageId = String(sendResult.details?.messageId);
    assert.equal(sendResult.details?.delivered, true);
    assert.notEqual(messageId, "undefined");
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(receiverHarness.sentMessages.length, 1);
    assert.equal(receiverHarness.sentMessages[0]?.options?.triggerTurn, false);

    const cancelResult = await intercomTool.execute("cancel-message", { action: "cancel", messageId }, new AbortController().signal, undefined, senderHarness.ctx);
    assert.equal(cancelResult.details?.delivered, true);
    assert.match(cancelResult.content[0]?.text ?? "", /Cancellation requested/);

    idle = true;
    await receiverHarness.emitLifecycle("agent_end");
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(receiverHarness.sentMessages.length, 1);
  } finally {
    await senderHarness.emitLifecycle("session_shutdown");
    await receiverHarness.emitLifecycle("session_shutdown");
    await cleanup();
  }
});

test("same-sender supersede reports an already-steered inbound message", { concurrency: false }, async () => {
  const { default: piIntercomExtension } = await import("./index.ts");
  const { planner, cleanup } = await setupClients();
  let idle = false;
  const harness = createExtensionHarness("supersede-worker", {
    hasUI: true,
    isIdle: () => idle,
  });

  try {
    piIntercomExtension(harness.pi as never, "0.87.1");
    await harness.emitLifecycle("session_start");
    const worker = await waitForSessionByName(planner, "supersede-worker");
    await harness.emitLifecycle("agent_start");
    const receipts = new Map<string, string[]>();
    const unsubscribeReceipts = planner.onMessageReceipt((_from, receipt) => {
      const statuses = receipts.get(receipt.messageId) ?? [];
      statuses.push(receipt.status);
      receipts.set(receipt.messageId, statuses);
    });

    assert.equal((await planner.send(worker.id, { messageId: "superseded-message", text: "Old steered message", expectsReply: true })).delivered, true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const replacement = await planner.send(worker.id, { messageId: "replacement-message", text: "Replacement message", supersedes: "superseded-message" });
    assert.equal(replacement.delivered, true);
    await new Promise((resolve) => setTimeout(resolve, 20));

    assert.equal(harness.sentMessages.length, 2);
    assert.match(harness.sentMessages[0]?.message.content ?? "", /Old steered message/);
    assert.match(harness.sentMessages[1]?.message.content ?? "", /Replacement message/);
    assert.equal(harness.sentMessages[0]?.options?.triggerTurn, false);
    assert.equal(harness.sentMessages[1]?.options?.triggerTurn, false);
    const details = harness.sentMessages[1]?.message.details as { message?: Message } | undefined;
    assert.equal(details?.message?.supersedes, "superseded-message");

    idle = true;
    await harness.emitLifecycle("agent_end");
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(harness.sentMessages.length, 2);
    assert.deepEqual(receipts.get("superseded-message"), ["receiver_received", "acknowledged", "injected", "superseded"]);
    assert.deepEqual(receipts.get("replacement-message"), ["receiver_received", "acknowledged", "injected"]);
    const tool = harness.tools.find(tool => tool.name === "intercom")!;
    const pending = await tool.execute("superseded-pending", { action: "pending" }, new AbortController().signal, undefined, harness.ctx);
    assert.equal(pending.content[0]?.text, "No unresolved inbound asks.", "durable pending must not restore a dismissed superseded ask");
    const staleReply = await tool.execute("superseded-reply", { action: "reply", replyTo: "superseded-message", message: "Obsolete answer" }, new AbortController().signal, undefined, harness.ctx);
    assert.equal(staleReply.details?.code, "E_INTERCOM_INVALID_PARAMETERS");
    assert.equal(staleReply.details?.state, "NOT_SENT");
    unsubscribeReceipts();
  } finally {
    await harness.emitLifecycle("session_shutdown");
    await cleanup();
  }
});

test("supersede is scoped to the same sender and receiver", { concurrency: false }, async () => {
  const { default: piIntercomExtension } = await import("./index.ts");
  const { planner, orchestrator, cleanup } = await setupClients();
  const idle = false;
  const firstHarness = createExtensionHarness("supersede-first", {
    hasUI: true,
    isIdle: () => idle,
  });
  const secondHarness = createExtensionHarness("supersede-second", {
    hasUI: true,
    isIdle: () => idle,
    sessionId: "session-supersede-second",
  });

  try {
    piIntercomExtension(firstHarness.pi as never);
    piIntercomExtension(secondHarness.pi as never);
    await firstHarness.emitLifecycle("session_start");
    await secondHarness.emitLifecycle("session_start");
    const first = await waitForSessionByName(planner, "supersede-first");
    const second = await waitForSessionByName(planner, "supersede-second");
    await firstHarness.emitLifecycle("agent_start");
    await secondHarness.emitLifecycle("agent_start");

    assert.equal((await planner.send(first.id, { messageId: "wrong-target-old", text: "Old target" })).delivered, true);
    const wrongReceiver = await planner.send(second.id, { messageId: "wrong-target-new", text: "Wrong receiver", supersedes: "wrong-target-old" });
    assert.equal(wrongReceiver.delivered, false);
    assert.match(wrongReceiver.reason ?? "", /same sender and receiver|previous message/);

    const wrongSender = await orchestrator.send(first.id, { messageId: "wrong-sender-new", text: "Wrong sender", supersedes: "wrong-target-old" });
    assert.equal(wrongSender.delivered, false);
    assert.match(wrongSender.reason ?? "", /same sender and receiver|previous message/);
  } finally {
    await firstHarness.emitLifecycle("session_shutdown");
    await secondHarness.emitLifecycle("session_shutdown");
    await cleanup();
  }
});

test("replied steered asks are not injected again after the current turn", { concurrency: false }, async () => {
  const { default: piIntercomExtension } = await import("./index.ts");
  const { planner, cleanup } = await setupClients();
  let idle = false;
  const harness = createExtensionHarness("reply-while-busy-worker", {
    hasUI: true,
    isIdle: () => idle,
  });

  try {
    piIntercomExtension(harness.pi as never, "0.87.1");
    await harness.emitLifecycle("session_start");
    const worker = await waitForSessionByName(planner, "reply-while-busy-worker");
    await harness.emitLifecycle("agent_start");

    const askId = "reply-while-busy-ask";
    const replyReceived = waitForReply(planner, askId);
    assert.equal((await planner.send(worker.id, {
      messageId: askId,
      text: "Can you answer before this turn ends?",
      expectsReply: true,
    })).delivered, true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(harness.sentMessages.length, 1);
    assert.equal(harness.sentMessages[0]?.options?.triggerTurn, false);

    const intercomTool = harness.tools.find((tool) => tool.name === "intercom")!;
    const result = await intercomTool.execute("reply-while-busy", {
      action: "reply",
      message: "Answered during the current turn.",
      replyTo: askId,
    }, new AbortController().signal, undefined, harness.ctx);
    assert.equal(result.details?.delivered, true);
    assert.equal((await replyReceived).message.replyTo, askId);

    idle = true;
    await harness.emitLifecycle("agent_end");
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(harness.sentMessages.length, 1);
  } finally {
    await harness.emitLifecycle("session_shutdown");
    await cleanup();
  }
});

test("busy steered ordinary messages can be answered through the reply tool", { concurrency: false }, async () => {
  const { default: piIntercomExtension } = await import("./index.ts");
  const { planner, cleanup } = await setupClients();
  let idle = false;
  const harness = createExtensionHarness("ordinary-steer-worker", {
    hasUI: true,
    isIdle: () => idle,
  });

  try {
    piIntercomExtension(harness.pi as never);
    await harness.emitLifecycle("session_start");
    const worker = await waitForSessionByName(planner, "ordinary-steer-worker");
    await harness.emitLifecycle("agent_start");

    assert.equal((await planner.send(worker.id, {
      messageId: "ordinary-steer-message",
      text: "A status update while busy.",
    })).delivered, true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(harness.sentMessages.length, 1);
    // Upstream #241: on Pi >= 0.87, busy messages wait outside the steering queue with triggerTurn: false
    // and continue via agent_before_settle so Escape cannot drop them.
    assert.deepEqual(harness.sentMessages[0]?.options, { triggerTurn: false });
    const settleResults = await harness.emitLifecycleResults("agent_before_settle", {
      context: {
        canContinue: true,
        contextMessages: [],
        pendingMessages: [{ role: "custom", ...harness.sentMessages[0]!.message }],
      },
    });
    assert.deepEqual(settleResults, [{ continue: true }]);

    await harness.emitLifecycle("turn_start");
    const responseReceived = once(planner, "message") as Promise<[SessionInfo, Message]>;
    const intercomTool = harness.tools.find((tool) => tool.name === "intercom")!;
    const result = await intercomTool.execute("ordinary-steer-reply", {
      action: "reply",
      message: "Acknowledged while busy.",
    }, new AbortController().signal, undefined, harness.ctx);

    assert.equal(result.details?.delivered, true);
    assert.equal(result.details?.replyTo, undefined);
    const [from, response] = await responseReceived;
    assert.equal(from.id, worker.id);
    assert.equal(response.content.text, "Acknowledged while busy.");
    assert.equal(response.replyTo, undefined);

    idle = true;
    await harness.emitLifecycle("agent_end");
  } finally {
    await harness.emitLifecycle("session_shutdown");
    await cleanup();
  }
});

test("deferred startup connect is cancelled on shutdown", { concurrency: false }, async () => {
  const { default: piIntercomExtension } = await import("./index.ts");
  const { planner, cleanup } = await setupClients();
  const harness = createExtensionHarness("shutdown-before-start", { hasUI: true });

  try {
    piIntercomExtension(harness.pi as never);
    await harness.emitLifecycle("session_start");
    await harness.emitLifecycle("session_shutdown");
    await new Promise((resolve) => setTimeout(resolve, 50));

    const sessions = await planner.listSessions();
    assert.equal(sessions.some((session) => session.name === "shutdown-before-start"), false);
  } finally {
    await cleanup();
  }
});

test("stale overlay work stops after same-session restart", { concurrency: false }, async () => {
  const { default: piIntercomExtension } = await import("./index.ts");
  const { planner, cleanup } = await setupClients();
  let customCalls = 0;
  let resolveFirstCustom: ((value: unknown) => void) | undefined;
  const ui = {
    notify: () => undefined,
    custom: async () => {
      customCalls += 1;
      if (customCalls > 1) {
        return { sent: false };
      }
      return new Promise((resolve) => {
        resolveFirstCustom = resolve;
      });
    },
  };
  const harness = createExtensionHarness("overlay-worker", { hasUI: true, ui });

  try {
    piIntercomExtension(harness.pi as never);
    await harness.emitLifecycle("session_start");
    await waitForSessionByName(planner, "overlay-worker");

    const overlayPromise = Promise.resolve(harness.commands.get("intercom")!("", harness.ctx));
    const deadline = Date.now() + 2000;
    while (!resolveFirstCustom && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.ok(resolveFirstCustom, "overlay should reach the session picker");

    const plannerSession = await waitForSessionByName(planner, "planner");
    await harness.emitLifecycle("session_shutdown");
    await harness.emitLifecycle("session_start");
    resolveFirstCustom({ session: plannerSession, action: "message" });
    await overlayPromise;

    assert.equal(customCalls, 1);
  } finally {
    await harness.emitLifecycle("session_shutdown");
    await cleanup();
  }
});

test("steered inbound messages are not reinjected after shutdown", { concurrency: false }, async () => {
  const { default: piIntercomExtension } = await import("./index.ts");
  const { planner, cleanup } = await setupClients();
  let idle = false;
  const harness = createExtensionHarness("disposed-worker", {
    hasUI: true,
    isIdle: () => idle,
  });

  try {
    piIntercomExtension(harness.pi as never, "0.87.1");
    await harness.emitLifecycle("session_start");
    const target = await waitForSessionByName(planner, "disposed-worker");
    await harness.emitLifecycle("agent_start");
    const receipts: string[] = [];
    const unsubscribeReceipts = planner.onMessageReceipt((_from, receipt) => {
      if (receipt.messageId === "disposed-ask") receipts.push(receipt.status);
    });

    const delivered = await planner.send(target.id, {
      messageId: "disposed-ask",
      text: "This should be steered before shutdown.",
      expectsReply: true,
    });
    assert.equal(delivered.delivered, true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(harness.sentMessages.length, 1);
    assert.equal(harness.sentMessages[0]?.options?.triggerTurn, false);

    await harness.emitLifecycle("session_shutdown");
    idle = true;
    await harness.emitLifecycle("agent_end");
    await new Promise((resolve) => setTimeout(resolve, 20));

    assert.equal(harness.sentMessages.length, 1);
    assert.deepEqual(receipts, ["receiver_received", "acknowledged", "injected"]);
    unsubscribeReceipts();
  } finally {
    await cleanup();
  }
});

test("busy non-interactive sessions auto-reply to top-level asks without aborting", { concurrency: false }, async () => {
  const { default: piIntercomExtension } = await import("./index.ts");
  const { planner, cleanup } = await setupClients();
  let abortCount = 0;
  const harness = createExtensionHarness("pipe-worker", {
    abort: () => { abortCount += 1; },
    hasUI: false,
    isIdle: () => false,
  });

  try {
    piIntercomExtension(harness.pi as never);
    await harness.emitLifecycle("session_start");

    const target = await waitForSessionByName(planner, "pipe-worker");
    await harness.emitLifecycle("agent_start");

    const askId = "pipe-mode-ask";
    const replyPromise = waitForReply(planner, askId, 1000);
    const delivered = await planner.send(target.id, {
      messageId: askId,
      text: "Can you respond while busy?",
      expectsReply: true,
    });
    assert.equal(delivered.delivered, true);

    const reply = await replyPromise;
    assert.equal(reply.message.replyTo, askId);
    assert.match(reply.message.content.text, /non-interactive|cannot respond/i);
    assert.equal(abortCount, 0);

  } finally {
    await harness.emitLifecycle("session_shutdown");
    await cleanup();
  }
});

test("busy non-interactive sessions report a plain send as not delivered and send no canned reply", { concurrency: false }, async () => {
  const { default: piIntercomExtension } = await import("./index.ts");
  const { planner, cleanup } = await setupClients();
  let abortCount = 0;
  const harness = createExtensionHarness("pipe-send-worker", {
    abort: () => { abortCount += 1; },
    hasUI: false,
    isIdle: () => false,
  });
  const repliesToSend: Message[] = [];
  const onMessage = (_from: SessionInfo, message: Message) => {
    if (message.replyTo === "pipe-mode-send") repliesToSend.push(message);
  };
  planner.on("message", onMessage);

  try {
    piIntercomExtension(harness.pi as never);
    await harness.emitLifecycle("session_start");
    const target = await waitForSessionByName(planner, "pipe-send-worker");
    await harness.emitLifecycle("agent_start");

    const result = await planner.send(target.id, { messageId: "pipe-mode-send", text: "FYI while you work." });
    assert.deepEqual(
      { delivered: result.delivered, delivery: result.delivery, outcomeKnown: result.outcomeKnown, code: result.code },
      { delivered: false, delivery: "failed", outcomeKnown: true, code: "E_RECEIVER_REFUSED" },
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(repliesToSend.length, 0);
    assert.equal(harness.sentMessages.length, 0);
    assert.equal(abortCount, 0);
  } finally {
    planner.off("message", onMessage);
    await harness.emitLifecycle("session_shutdown");
    await cleanup();
  }
});

test("supervisor tool registers only when child metadata is present", async () => {
  const { default: piIntercomExtension } = await import("./index.ts");

  await withChildOrchestratorEnv({}, () => {
    const harness = createExtensionHarness();
    piIntercomExtension(harness.pi as never);
    assert.deepEqual(harness.tools.map((tool) => tool.name), ["intercom"]);
  });

  await withChildOrchestratorEnv({
    orchestratorTarget: "orchestrator",
    runId: "78f659a3",
    agent: "worker",
    index: "0",
    sessionName: "subagent-worker-78f659a3-1",
  }, () => {
    const harness = createExtensionHarness();
    piIntercomExtension(harness.pi as never);
    assert.deepEqual(harness.tools.map((tool) => tool.name), ["contact_supervisor", "intercom"]);
    const supervisorTool = harness.tools.find((tool) => tool.name === "contact_supervisor");
    assert.match(JSON.stringify(supervisorTool?.parameters), /interview_request/);
    assert.match(JSON.stringify(supervisorTool?.parameters), /questions/);
  });

  await withChildOrchestratorEnv({
    orchestratorTarget: "orchestrator",
    runId: "78f659a3",
    agent: "worker",
    index: "0",
    supervisorChannelDir: path.join(sharedHomeDir, "native-supervisor-channel"),
  }, () => {
    const harness = createExtensionHarness();
    piIntercomExtension(harness.pi as never);
    assert.deepEqual(harness.tools.map((tool) => tool.name), ["intercom"]);
  });
});

test("child supervisor tool resolves target and includes run metadata", { concurrency: false }, async () => {
  const { default: piIntercomExtension } = await import("./index.ts");
  const { orchestrator, cleanup } = await setupClients();

  try {
    await withChildOrchestratorEnv({
      orchestratorTarget: "orchestrator",
      runId: "78f659a3",
      agent: "worker",
      index: "0",
      sessionName: "subagent-worker-78f659a3-1",
    }, async () => {
      const harness = createExtensionHarness("subagent-worker-78f659a3-1");
      piIntercomExtension(harness.pi as never);
      await harness.emitLifecycle("session_start");

      const supervisorTool = harness.tools.find((tool) => tool.name === "contact_supervisor")!;

      const askReceived = once(orchestrator, "message") as Promise<[SessionInfo, Message]>;
      const askResultPromise = supervisorTool.execute("ask-1", { reason: "need_decision", message: "Which API should I use?" }, new AbortController().signal, undefined, harness.ctx);
      const [askFrom, askMessage] = await askReceived;
      assert.equal(askMessage.expectsReply, true);
      assert.match(askMessage.content.text, /Subagent needs a supervisor decision/);
      assert.match(askMessage.content.text, /Run: 78f659a3/);
      assert.match(askMessage.content.text, /Agent: worker/);
      assert.match(askMessage.content.text, /Child index: 0/);
      assert.match(askMessage.content.text, /Which API should I use\?/);

      const reply = await orchestrator.send(askFrom.id, { text: "Use the stable API.", replyTo: askMessage.id });
      assert.equal(reply.delivered, true);
      const askResult = await askResultPromise;
      assert.notEqual(askResult.details?.error, true);
      assert.match(askResult.content[0]?.text ?? "", /Use the stable API/);

      const updateReceived = once(orchestrator, "message") as Promise<[SessionInfo, Message]>;
      const updateResult = await supervisorTool.execute("update-1", { reason: "progress_update", message: "Found a schema mismatch." }, new AbortController().signal, undefined, harness.ctx);
      const [_updateFrom, updateMessage] = await updateReceived;
      assert.equal(updateMessage.expectsReply, undefined);
      assert.match(updateMessage.content.text, /Subagent progress update/);
      assert.match(updateMessage.content.text, /Run: 78f659a3/);
      assert.match(updateMessage.content.text, /Agent: worker/);
      assert.match(updateMessage.content.text, /Found a schema mismatch/);
      assert.notEqual(updateResult.details?.error, true);

      const interviewReceived = once(orchestrator, "message") as Promise<[SessionInfo, Message]>;
      const interview = {
        title: "API migration choices",
        description: "Choose the implementation path before edits continue.",
        questions: [
          { id: "context", type: "info", question: "Migration context", context: "Use the existing auth boundary." },
          { id: "api", type: "single", question: "Which API should I target?", options: [" Stable API ", "Experimental API"] },
          { id: "notes", type: "text", question: "Any constraints to preserve?" },
        ],
      };
      const interviewResultPromise = supervisorTool.execute("interview-1", {
        reason: "interview_request",
        message: "Please answer both so I can continue safely.",
        interview,
      }, new AbortController().signal, undefined, harness.ctx);
      const [interviewFrom, interviewMessage] = await interviewReceived;
      assert.equal(interviewMessage.expectsReply, true);
      assert.match(interviewMessage.content.text, /Subagent requests a structured supervisor interview/);
      assert.match(interviewMessage.content.text, /Interview: API migration choices/);
      assert.match(interviewMessage.content.text, /\[context\] \(info\) Migration context/);
      assert.match(interviewMessage.content.text, /Info questions are context-only/);
      assert.match(interviewMessage.content.text, /\[api\] \(single\) Which API should I target\?/);
      assert.match(interviewMessage.content.text, / {3}- Stable API/);
      assert.match(interviewMessage.content.text, /\[notes\] \(text\) Any constraints to preserve\?/);
      assert.match(interviewMessage.content.text, /"responses"/);
      assert.doesNotMatch(interviewMessage.content.text, /"id": "context"/);

      const structuredReply = {
        responses: [
          { id: "api", value: "Stable API" },
          { id: "notes", value: "Keep the public error shape unchanged." },
        ],
      };
      const interviewReply = await orchestrator.send(interviewFrom.id, {
        text: `\`\`\`json\n${JSON.stringify(structuredReply, null, 2)}\n\`\`\``,
        replyTo: interviewMessage.id,
      });
      assert.equal(interviewReply.delivered, true);
      const interviewResult = await interviewResultPromise;
      assert.notEqual(interviewResult.details?.error, true);
      assert.match(interviewResult.content[0]?.text ?? "", /Stable API/);
      assert.deepEqual(interviewResult.details?.structuredReply, structuredReply);

      const invalidReplyReceived = once(orchestrator, "message") as Promise<[SessionInfo, Message]>;
      const invalidReplyResultPromise = supervisorTool.execute("interview-invalid-reply", {
        reason: "interview_request",
        interview,
      }, new AbortController().signal, undefined, harness.ctx);
      const [invalidReplyFrom, invalidReplyMessage] = await invalidReplyReceived;
      const invalidReply = await orchestrator.send(invalidReplyFrom.id, {
        text: '{"responses":[{"id":"api","value":"Removed API"}]}',
        replyTo: invalidReplyMessage.id,
      });
      assert.equal(invalidReply.delivered, true);
      const invalidReplyResult = await invalidReplyResultPromise;
      assert.notEqual(invalidReplyResult.details?.error, true);
      assert.equal(invalidReplyResult.details?.structuredReply, undefined);
      assert.match(String(invalidReplyResult.details?.structuredReplyParseError), /must match one of the question options/);

      await harness.emitLifecycle("session_shutdown");
    });
  } finally {
    await cleanup();
  }
});

test("child supervisor tool uses stable supervisor ID when names are duplicated", { concurrency: false }, async () => {
  const { orchestrator, cleanup } = await setupClients();
  const duplicate = new IntercomClient();

  try {
    await duplicate.connect({
      name: "orchestrator",
      cwd: repoDir,
      model: "test-model",
      pid: process.pid,
      startedAt: Date.now(),
      lastActivity: Date.now(),
    }, "duplicate-orchestrator-id");

    await withChildOrchestratorEnv({
      orchestratorTarget: "orchestrator",
      orchestratorSessionId: orchestrator.sessionId!,
      runId: "78f659a3",
      agent: "worker",
      index: "0",
    }, async () => {
      const { default: piIntercomExtension } = await import("./index.ts");
      const harness = createExtensionHarness("duplicate-name-child");
      piIntercomExtension(harness.pi as never);
      await harness.emitLifecycle("session_start");
      const supervisorTool = harness.tools.find((tool) => tool.name === "contact_supervisor")!;

      const received = once(orchestrator, "message") as Promise<[SessionInfo, Message]>;
      const result = await supervisorTool.execute("update-duplicate", { reason: "progress_update", message: "Stable ID route." }, new AbortController().signal, undefined, harness.ctx);
      const [, message] = await received;
      assert.notEqual(result.details?.error, true);
      assert.match(message.content.text, /Stable ID route/);
      await harness.emitLifecycle("session_shutdown");
    });
  } finally {
    await duplicate.disconnect().catch(() => undefined);
    await cleanup();
  }
});

test("child supervisor tool rejects invalid reasons and interview payloads", async () => {
  const { default: piIntercomExtension } = await import("./index.ts");

  await withChildOrchestratorEnv({
    orchestratorTarget: "orchestrator",
    runId: "78f659a3",
    agent: "worker",
    index: "0",
  }, async () => {
    const harness = createExtensionHarness();
    piIntercomExtension(harness.pi as never);
    const supervisorTool = harness.tools.find((tool) => tool.name === "contact_supervisor")!;
    const result = await supervisorTool.execute("invalid-1", { reason: "done", message: "Finished." }, new AbortController().signal, undefined, harness.ctx);
    assert.equal(result.details?.error, true);
    assert.match(result.content[0]?.text ?? "", /Invalid reason/);

    const missingMessageResult = await supervisorTool.execute("invalid-message", { reason: "need_decision" }, new AbortController().signal, undefined, harness.ctx);
    assert.equal(missingMessageResult.details?.error, true);
    assert.match(missingMessageResult.content[0]?.text ?? "", /Missing 'message'/);

    const invalidInterviewResult = await supervisorTool.execute("invalid-interview", { reason: "interview_request", interview: { title: "Bad" } }, new AbortController().signal, undefined, harness.ctx);
    assert.equal(invalidInterviewResult.details?.error, true);
    assert.match(invalidInterviewResult.content[0]?.text ?? "", /interview\.questions must be a non-empty array/);

    const invalidInfoOptionsResult = await supervisorTool.execute("invalid-info-options", {
      reason: "interview_request",
      interview: {
        questions: [{ id: "context", type: "info", question: "Context", options: ["Not an answer"] }],
      },
    }, new AbortController().signal, undefined, harness.ctx);
    assert.equal(invalidInfoOptionsResult.details?.error, true);
    assert.match(invalidInfoOptionsResult.content[0]?.text ?? "", /options is only valid for single and multi questions/);
  });
});

test("child supervisor blocking requests fail fast when the supervisor is disconnected", { concurrency: false }, async () => {
  const { default: piIntercomExtension } = await import("./index.ts");
  const { cleanup } = await setupClients();

  try {
    await withChildOrchestratorEnv({
      orchestratorTarget: "missing-orchestrator",
      runId: "78f659a3",
      agent: "worker",
      index: "0",
    }, async () => {
      const harness = createExtensionHarness();
      try {
        piIntercomExtension(harness.pi as never);
        await harness.emitLifecycle("session_start");
        const supervisorTool = harness.tools.find((tool) => tool.name === "contact_supervisor")!;
        const updateResult = await supervisorTool.execute("update-1", { reason: "progress_update", message: "Blocked." }, new AbortController().signal, undefined, harness.ctx);
        assert.equal(updateResult.details?.delivered, false);
        assert.match(updateResult.content[0]?.text ?? "", /No connected session matches "missing-orchestrator"\. Run intercom list/);
        assert.equal(updateResult.details?.reason, "Session not found");

        const askResult = await supervisorTool.execute("ask-1", { reason: "need_decision", message: "Which path?" }, new AbortController().signal, undefined, harness.ctx);
        assert.equal(askResult.details?.error, true);
        assert.match(askResult.content[0]?.text ?? "", /No connected session matches "missing-orchestrator".*Blocking requests are not queued/);

        const secondAskResult = await supervisorTool.execute("ask-2", { reason: "need_decision", message: "Still blocked." }, new AbortController().signal, undefined, harness.ctx);
        assert.equal(secondAskResult.details?.error, true);
        assert.match(secondAskResult.content[0]?.text ?? "", /Blocking requests are not queued/);
        assert.doesNotMatch(secondAskResult.content[0]?.text ?? "", /Already waiting/);
      } finally {
        await harness.emitLifecycle("session_shutdown");
      }
    });
  } finally {
    await cleanup();
  }
});

test("child supervisor tool resolves a truncated unique supervisor name on the first call", { concurrency: false }, async () => {
  const { default: piIntercomExtension } = await import("./index.ts");
  const { orchestrator, cleanup } = await setupClients();

  try {
    await withChildOrchestratorEnv({ orchestratorTarget: "orchestr", runId: "78f659a3", agent: "worker", index: "0" }, async () => {
      const harness = createExtensionHarness("truncated-supervisor-worker");
      try {
        piIntercomExtension(harness.pi as never);
        await harness.emitLifecycle("session_start");
        const supervisorTool = harness.tools.find((tool) => tool.name === "contact_supervisor")!;

        const askReceived = once(orchestrator, "message") as Promise<[SessionInfo, Message]>;
        const askResultPromise = supervisorTool.execute("ask-truncated", { reason: "need_decision", message: "Which path?" }, new AbortController().signal, undefined, harness.ctx);
        const [askFrom, askMessage] = await askReceived;
        await orchestrator.send(askFrom.id, { text: "Take the short path.", replyTo: askMessage.id });
        const askResult = await askResultPromise;
        assert.notEqual(askResult.details?.error, true);
        assert.match(askResult.content[0]?.text ?? "", /"orchestr" resolved to "orchestrator"[\s\S]*Take the short path/);

        const updateResult = await supervisorTool.execute("update-truncated", { reason: "progress_update", message: "Done." }, new AbortController().signal, undefined, harness.ctx);
        assert.equal(updateResult.details?.delivered, true);
        assert.match(updateResult.content[0]?.text ?? "", /"orchestr" resolved to "orchestrator"/);
      } finally {
        await harness.emitLifecycle("session_shutdown");
      }
    });
  } finally {
    await cleanup();
  }
});

test("child supervisor blocking request to an offline stable supervisor id is not captured by a longer live name", { concurrency: false }, async () => {
  const { default: piIntercomExtension } = await import("./index.ts");
  const { orchestrator, cleanup } = await setupClients();
  const offlineSupervisor = new IntercomClient();
  const live = new IntercomClient();
  const liveMessages: Message[] = [];
  live.on("message", (_from: SessionInfo, message: Message) => liveMessages.push(message));

  try {
    await offlineSupervisor.connect({ name: "subagent-chat-01a14a54-663b-722b", cwd: repoDir, model: "test-model", pid: process.pid, startedAt: Date.now(), lastActivity: Date.now() }, "01a14a54-663b-722b-3333-supervisor");
    await waitForSessionByName(orchestrator, "subagent-chat-01a14a54-663b-722b");
    await offlineSupervisor.disconnect();
    await live.connect({ name: "subagent-chat-01a14a54-663b-722b-2", cwd: repoDir, model: "test-model", pid: process.pid, startedAt: Date.now(), lastActivity: Date.now() }, "live-extends-4444-4444");
    await waitForSessionByName(orchestrator, "subagent-chat-01a14a54-663b-722b-2");
    await withChildOrchestratorEnv({ orchestratorTarget: "subagent-chat-01a14a54-663b", orchestratorSessionId: "01a14a54-663b-722b-3333-supervisor", runId: "78f659a3", agent: "worker", index: "0" }, async () => {
      const harness = createExtensionHarness("stable-id-child");
      try {
        piIntercomExtension(harness.pi as never);
        await harness.emitLifecycle("session_start");
        const supervisorTool = harness.tools.find((tool) => tool.name === "contact_supervisor")!;
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 1000);
        const result = await supervisorTool.execute("ask-offline-stable-id", { reason: "need_decision", message: "Which path?" }, controller.signal, undefined, harness.ctx);
        clearTimeout(timeout);
        await new Promise((resolve) => setTimeout(resolve, 200));
        assert.deepEqual(liveMessages.map((m) => m.content.text), []);
        assert.equal(result.details?.error, true);
        assert.match(result.content[0]?.text ?? "", /not currently connected/);
      } finally {
        await harness.emitLifecycle("session_shutdown");
      }
    });
  } finally {
    await offlineSupervisor.disconnect().catch(() => undefined);
    await live.disconnect().catch(() => undefined);
    await cleanup();
  }
});

test("regular intercom asks fail safely when started concurrently", { concurrency: false }, async () => {
  const { default: piIntercomExtension } = await import("./index.ts");
  const { orchestrator, cleanup } = await setupClients();

  try {
    const harness = createExtensionHarness("regular-ask-worker");
    piIntercomExtension(harness.pi as never);
    await harness.emitLifecycle("session_start");
    await waitForSessionByName(orchestrator, "regular-ask-worker");
    const intercomTool = harness.tools.find((tool) => tool.name === "intercom")!;

    const firstMessage = once(orchestrator, "message") as Promise<[SessionInfo, Message]>;
    const firstAsk = intercomTool.execute("ask-1", { action: "ask", to: "orchestrator", message: "First?" }, new AbortController().signal, undefined, harness.ctx);
    const secondAsk = intercomTool.execute("ask-2", { action: "ask", to: "orchestrator", message: "Second?" }, new AbortController().signal, undefined, harness.ctx);
    const [from, askMessage] = await firstMessage;
    assert.equal(askMessage.expectsReply, true);

    const earlyResults = await Promise.race([
      Promise.all([firstAsk, secondAsk]),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 100)),
    ]);
    assert.equal(earlyResults, null);

    const pendingResult = await Promise.race([firstAsk, secondAsk]);
    assert.equal(pendingResult.details?.error, true);
    assert.match(pendingResult.content[0]?.text ?? "", /Already waiting/);

    const reply = await orchestrator.send(from.id, { text: "First answer.", replyTo: askMessage.id });
    assert.equal(reply.delivered, true);

    const results = await Promise.all([firstAsk, secondAsk]);
    assert.equal(results.filter((result) => result.details?.error === true).length, 1);
    assert.equal(results.filter((result) => /First answer/.test(result.content[0]?.text ?? "")).length, 1);
    await harness.emitLifecycle("session_shutdown");
  } finally {
    await cleanup();
  }
});

test("broker writes a local pending ask record for delivered blocking asks", { concurrency: false }, async () => {
  const { planner, orchestrator, cleanup } = await setupClients();
  const askId = "pending-record-live-ask";

  try {
    const result = await planner.send(orchestrator.sessionId!, {
      messageId: askId,
      text: "Can you decide?",
      expectsReply: true,
    });

    assert.equal(result.delivered, true);
    const record = readPendingAskRecord(askId);
    assert.equal(record.askId, askId);
    assert.equal(record.messageId, askId);
    assert.deepEqual(record.asker, { sessionId: planner.sessionId, name: "planner" });
    assert.deepEqual(record.target, { sessionId: orchestrator.sessionId, name: "orchestrator" });
    assert.equal(record.question, "Can you decide?");
    assert.equal(Number(record.expiresAt) - Number(record.createdAt), getAskTimeoutMs());
    if (process.platform !== "win32") {
      assert.equal(statSync(pendingAskRecordPath(askId)).mode & 0o777, 0o600);
    }
  } finally {
    await cleanup();
  }
});

test("broker rehydrates pending ask routing after restart and preserves exact replyTo", { concurrency: false }, async () => {
  const { planner, orchestrator, restartBroker, cleanup } = await setupClients();
  const askId = "pending-record-restart-ask";
  const plannerId = planner.sessionId!;
  const orchestratorId = orchestrator.sessionId!;
  let replacementPlanner: IntercomClient | undefined;
  let replacementOrchestrator: IntercomClient | undefined;

  try {
    assert.equal((await planner.send(orchestratorId, { messageId: askId, text: "Still there?", expectsReply: true })).delivered, true);
    await planner.disconnect();
    await orchestrator.disconnect();
    await restartBroker();
    replacementPlanner = new IntercomClient();
    replacementOrchestrator = new IntercomClient();
    const reply = waitForReply(replacementPlanner, askId);
    await replacementPlanner.connect({ name: "planner", cwd: repoDir, model: "test-model", pid: process.pid, startedAt: Date.now(), lastActivity: Date.now() }, plannerId);
    await replacementOrchestrator.connect({ name: "orchestrator", cwd: repoDir, model: "test-model", pid: process.pid, startedAt: Date.now(), lastActivity: Date.now() }, orchestratorId);
    assert.equal((await replacementOrchestrator.send(plannerId, { text: "Yes, recovered.", replyTo: askId })).delivered, true);
    assert.equal((await reply).message.replyTo, askId);
    await waitForPendingAskRecordRemoved(askId);
  } finally {
    await replacementPlanner?.disconnect().catch(() => undefined);
    await replacementOrchestrator?.disconnect().catch(() => undefined);
    await cleanup();
  }
});

test("broker restart cannot rehydrate a superseded ask but preserves its replacement", { concurrency: false }, async () => {
  const { planner, orchestrator, restartBroker, cleanup } = await setupClients();
  const plannerId = planner.sessionId!;
  const orchestratorId = orchestrator.sessionId!;
  const replacementPlanner = new IntercomClient();
  const replacementOrchestrator = new IntercomClient();
  try {
    assert.equal((await planner.send(orchestratorId, { messageId: "retired-before-restart", text: "Old?", expectsReply: true })).delivered, true);
    assert.equal((await planner.send(orchestratorId, { messageId: "current-after-restart", text: "New?", expectsReply: true, supersedes: "retired-before-restart" })).delivered, true);
    await planner.disconnect();
    await orchestrator.disconnect();
    await restartBroker();
    await replacementPlanner.connect({ name: "planner", cwd: repoDir, model: "test-model", pid: process.pid, startedAt: Date.now(), lastActivity: Date.now() }, plannerId);
    await replacementOrchestrator.connect({ name: "orchestrator", cwd: repoDir, model: "test-model", pid: process.pid, startedAt: Date.now(), lastActivity: Date.now() }, orchestratorId);
    assert.deepEqual((await replacementOrchestrator.listPendingAsks()).map(ask => ask.messageId), ["current-after-restart"]);
    assert.equal((await replacementOrchestrator.send(plannerId, { text: "Stale", replyTo: "retired-before-restart" })).code, "E_REPLY_TARGET", "restart loses late-reply provenance, not permission to revive the old ask");
    const reply = waitForReply(replacementPlanner, "current-after-restart");
    assert.equal((await replacementOrchestrator.send(plannerId, { text: "Current", replyTo: "current-after-restart" })).delivered, true);
    assert.equal((await reply).message.replyTo, "current-after-restart");
  } finally {
    await replacementPlanner.disconnect().catch(() => undefined);
    await replacementOrchestrator.disconnect().catch(() => undefined);
    await cleanup();
  }
});

test("broker resolves scoped durable ask identity after restart without hiding pending records", { concurrency: false }, async () => {
  const { planner, orchestrator, restartBroker, cleanup } = await setupClients();
  const askId = "ambiguous-durable-reuse";
  const scopeAPlanner = new IntercomClient();
  const scopeAOrchestrator = new IntercomClient();
  const scopeBPlanner = new IntercomClient();
  const scopeBOrchestrator = new IntercomClient();
  const replacementScopeAPlanner = new IntercomClient();
  const replacementScopeAOrchestrator = new IntercomClient();
  const replacementUnscopedPlanner = new IntercomClient();
  const replacementUnscopedOrchestrator = new IntercomClient();
  const scopeAReceived: Message[] = [];
  const unscopedReceived: Message[] = [];
  scopeAOrchestrator.on("message", (_from: SessionInfo, message: Message) => scopeAReceived.push(message));
  replacementScopeAOrchestrator.on("message", (_from: SessionInfo, message: Message) => scopeAReceived.push(message));
  replacementUnscopedOrchestrator.on("message", (_from: SessionInfo, message: Message) => unscopedReceived.push(message));

  try {
    await planner.disconnect();
    await orchestrator.disconnect();
    await connectClientWithScope(scopeAPlanner, "scope-a", "scope-a-planner", "planner");
    await connectClientWithScope(scopeAOrchestrator, "scope-a", "scope-a-orchestrator", "orchestrator");
    await connectClientWithScope(scopeBPlanner, "scope-b", "scope-b-planner", "planner");
    await connectClientWithScope(scopeBOrchestrator, "scope-b", "scope-b-orchestrator", "orchestrator");
    assert.equal((await scopeAPlanner.send("scope-a-orchestrator", {
      messageId: askId,
      text: "First durable ask.",
      expectsReply: true,
    })).delivered, true);
    const scopeARecordPath = scopedPendingAskRecordPath("scope-a", askId);
    const hiddenScopeARecordPath = `${scopeARecordPath}.hold`;
    renameSync(scopeARecordPath, hiddenScopeARecordPath);
    try {
      assert.equal((await scopeBPlanner.send("scope-b-orchestrator", {
        messageId: askId,
        text: "Second durable ask.",
        expectsReply: true,
      })).delivered, true);
    } finally {
      renameSync(hiddenScopeARecordPath, scopeARecordPath);
    }
    assert.equal(scopeAReceived.filter((message) => message.id === askId).length, 1);
    await scopeAPlanner.disconnect();
    await scopeAOrchestrator.disconnect();
    await scopeBPlanner.disconnect();
    await scopeBOrchestrator.disconnect();
    await restartBroker();

    await connectClientWithScope(replacementScopeAPlanner, "scope-a", "scope-a-planner", "planner");
    await connectClientWithScope(replacementScopeAOrchestrator, "scope-a", "scope-a-orchestrator", "orchestrator");
    const visible = await replacementScopeAPlanner.listPendingAsks();
    assert.deepEqual(visible.map((ask) => ask.messageId), [askId]);
    const replay = await replacementScopeAPlanner.send("scope-a-orchestrator", {
      messageId: askId,
      text: "First durable ask.",
      expectsReply: true,
    });
    // Community 0.17 requires confirmed delivery; a durable route alone is not a surviving receipt.
    assert.equal(replay.delivered, false);
    assert.equal(replay.delivery, "unknown");
    assert.equal(replay.outcomeKnown, false);
    assert.equal(replay.code, "E_RECEIPT_UNCONFIRMED");
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(scopeAReceived.filter((message) => message.id === askId).length, 1);

    await replacementUnscopedPlanner.connect({ name: "planner", cwd: repoDir, model: "test-model", pid: process.pid, startedAt: Date.now(), lastActivity: Date.now() }, "unscoped-planner");
    await replacementUnscopedOrchestrator.connect({ name: "orchestrator", cwd: repoDir, model: "test-model", pid: process.pid, startedAt: Date.now(), lastActivity: Date.now() }, "unscoped-orchestrator");
    const blocked = await replacementUnscopedPlanner.send("unscoped-orchestrator", {
      messageId: askId,
      text: "A new ask must not overwrite either durable record.",
      expectsReply: true,
    });
    assert.equal(blocked.delivered, false);
    assert.ok(blocked.code === "E_MESSAGE_ID_AMBIGUOUS" || blocked.code === "E_MESSAGE_ID_REUSE");
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(unscopedReceived.some((message) => message.id === askId), false);

    const legal = await replacementScopeAPlanner.send("scope-a-orchestrator", {
      messageId: "unambiguous-new-ask-id",
      text: "A fresh id remains deliverable.",
      expectsReply: true,
    });
    assert.equal(legal.delivered, true);
  } finally {
    await Promise.all([
      scopeAPlanner.disconnect().catch(() => undefined),
      scopeAOrchestrator.disconnect().catch(() => undefined),
      scopeBPlanner.disconnect().catch(() => undefined),
      scopeBOrchestrator.disconnect().catch(() => undefined),
      replacementScopeAPlanner.disconnect().catch(() => undefined),
      replacementScopeAOrchestrator.disconnect().catch(() => undefined),
      replacementUnscopedPlanner.disconnect().catch(() => undefined),
      replacementUnscopedOrchestrator.disconnect().catch(() => undefined),
    ]);
    await cleanup();
  }
});

test("broker keeps same-id rehydrated ask edges isolated by scope", { concurrency: false }, async () => {
  const { planner, orchestrator, restartBroker, cleanup } = await setupClients();
  const askId = "same-id-rehydrated-ask";
  const scopeAPlanner = new IntercomClient();
  const scopeAOrchestrator = new IntercomClient();
  const scopeBPlanner = new IntercomClient();
  const scopeBOrchestrator = new IntercomClient();
  const replacementAPlanner = new IntercomClient();
  const replacementAOrchestrator = new IntercomClient();
  const replacementBPlanner = new IntercomClient();
  const replacementBOrchestrator = new IntercomClient();

  try {
    await planner.disconnect();
    await orchestrator.disconnect();
    await connectClientWithScope(scopeAPlanner, "scope-a", "scope-a-planner", "planner");
    await connectClientWithScope(scopeAOrchestrator, "scope-a", "scope-a-orchestrator", "orchestrator");
    await connectClientWithScope(scopeBPlanner, "scope-b", "scope-b-planner", "planner");
    await connectClientWithScope(scopeBOrchestrator, "scope-b", "scope-b-orchestrator", "orchestrator");
    assert.equal((await scopeAPlanner.send("scope-a-orchestrator", { messageId: askId, text: "Ask from A", expectsReply: true })).delivered, true);
    assert.equal((await scopeBPlanner.send("scope-b-orchestrator", { messageId: askId, text: "Ask from B", expectsReply: true })).delivered, true);

    await Promise.all([
      scopeAPlanner.disconnect(),
      scopeAOrchestrator.disconnect(),
      scopeBPlanner.disconnect(),
      scopeBOrchestrator.disconnect(),
    ]);
    await restartBroker();
    await connectClientWithScope(replacementAPlanner, "scope-a", "scope-a-planner", "planner");
    await connectClientWithScope(replacementAOrchestrator, "scope-a", "scope-a-orchestrator", "orchestrator");
    await connectClientWithScope(replacementBPlanner, "scope-b", "scope-b-planner", "planner");
    await connectClientWithScope(replacementBOrchestrator, "scope-b", "scope-b-orchestrator", "orchestrator");

    const replyA = waitForReply(replacementAPlanner, askId);
    const replyB = waitForReply(replacementBPlanner, askId);
    assert.equal((await replacementAOrchestrator.send("scope-a-planner", { messageId: "same-id-reply-a", text: "Reply from A", replyTo: askId })).delivered, true);
    assert.equal((await replacementBOrchestrator.send("scope-b-planner", { messageId: "same-id-reply-b", text: "Reply from B", replyTo: askId })).delivered, true);
    assert.equal((await replyA).message.content.text, "Reply from A");
    assert.equal((await replyB).message.content.text, "Reply from B");
  } finally {
    await Promise.all([
      scopeAPlanner.disconnect().catch(() => undefined),
      scopeAOrchestrator.disconnect().catch(() => undefined),
      scopeBPlanner.disconnect().catch(() => undefined),
      scopeBOrchestrator.disconnect().catch(() => undefined),
      replacementAPlanner.disconnect().catch(() => undefined),
      replacementAOrchestrator.disconnect().catch(() => undefined),
      replacementBPlanner.disconnect().catch(() => undefined),
      replacementBOrchestrator.disconnect().catch(() => undefined),
    ]);
    await cleanup();
  }
});

test("broker isolates same-id receipt and cancellation routes by sender scope", { concurrency: false }, async () => {
  const { planner, orchestrator, cleanup } = await setupClients();
  const scopeAPlanner = new IntercomClient();
  const scopeAOrchestrator = new IntercomClient();
  const scopeBPlanner = new IntercomClient();
  const scopeBOrchestrator = new IntercomClient();
  const messageId = "same-id-ordinary-message";
  const receiptsA: string[] = [];
  const receiptsB: string[] = [];
  const controlsA: string[] = [];
  const controlsB: string[] = [];
  const unsubscribeReceiptA = scopeAPlanner.onMessageReceipt((_from, receipt) => receiptsA.push(receipt.status));
  const unsubscribeReceiptB = scopeBPlanner.onMessageReceipt((_from, receipt) => receiptsB.push(receipt.status));
  const unsubscribeControlA = scopeAOrchestrator.onMessageControl((_from, control) => controlsA.push(control.action));
  const unsubscribeControlB = scopeBOrchestrator.onMessageControl((_from, control) => controlsB.push(control.action));

  try {
    await planner.disconnect();
    await orchestrator.disconnect();
    await connectClientWithScope(scopeAPlanner, "scope-a", "scope-a-planner", "planner");
    await connectClientWithScope(scopeAOrchestrator, "scope-a", "scope-a-orchestrator", "orchestrator");
    await connectClientWithScope(scopeBPlanner, "scope-b", "scope-b-planner", "planner");
    await connectClientWithScope(scopeBOrchestrator, "scope-b", "scope-b-orchestrator", "orchestrator");

    assert.equal((await scopeAPlanner.send("scope-a-orchestrator", { messageId, text: "Message A" })).delivered, true);
    assert.equal((await scopeBPlanner.send("scope-b-orchestrator", { messageId, text: "Message B" })).delivered, true);
    scopeAOrchestrator.sendMessageReceipt({ messageId, status: "receiver_received", timestamp: Date.now() });
    scopeBOrchestrator.sendMessageReceipt({ messageId, status: "receiver_received", timestamp: Date.now() });
    await waitForCondition(() => receiptsA.includes("receiver_received") && receiptsB.includes("receiver_received"), "same-id scoped receipts");

    assert.equal((await scopeAPlanner.cancelMessage(messageId)).delivered, true);
    assert.equal((await scopeBPlanner.cancelMessage(messageId)).delivered, true);
    await waitForCondition(() => controlsA.includes("cancel") && controlsB.includes("cancel"), "same-id scoped cancellations");
  } finally {
    unsubscribeReceiptA();
    unsubscribeReceiptB();
    unsubscribeControlA();
    unsubscribeControlB();
    await Promise.all([
      scopeAPlanner.disconnect().catch(() => undefined),
      scopeAOrchestrator.disconnect().catch(() => undefined),
      scopeBPlanner.disconnect().catch(() => undefined),
      scopeBOrchestrator.disconnect().catch(() => undefined),
    ]);
    await cleanup();
  }
});

test("broker preserves legacy unscoped pending records and removes scope-mismatched filenames", { concurrency: false }, async () => {
  const { planner, orchestrator, restartBroker, cleanup } = await setupClients();
  const askId = "legacy-scope-filename-check";
  const filePath = pendingAskRecordPath(askId);
  const legacyAskId = "legacy-unscoped-record";
  const legacyPath = pendingAskRecordPath(legacyAskId);
  try {
    const createdAt = Date.now();
    writeFileSync(filePath, `${JSON.stringify({
      askId,
      messageId: askId,
      asker: { sessionId: planner.sessionId, name: "planner" },
      target: { sessionId: orchestrator.sessionId, name: "orchestrator" },
      scopeId: "scope-a",
      question: "Must not be reused from an unscoped filename.",
      createdAt,
      expiresAt: createdAt + 60_000,
    })}\n`);
    writeFileSync(legacyPath, `${JSON.stringify({
      askId: legacyAskId,
      messageId: legacyAskId,
      asker: { sessionId: planner.sessionId, name: "planner" },
      target: { sessionId: orchestrator.sessionId, name: "orchestrator" },
      question: "Legacy unscoped records remain compatible.",
      createdAt,
      expiresAt: createdAt + 60_000,
    })}\n`);
    await planner.disconnect();
    await orchestrator.disconnect();
    await restartBroker();
    assert.equal(existsSync(filePath), false);
    assert.equal(existsSync(legacyPath), true);
  } finally {
    await cleanup();
  }
});

test("intercom reply uses an exact durable ask after the receiver session restarts", { concurrency: false }, async () => {
  const { planner, orchestrator, restartBroker, cleanup } = await setupClients();
  const askId = "durable-reply-action-ask";
  const plannerId = planner.sessionId!;
  const orchestratorId = orchestrator.sessionId!;
  let replacementPlanner: IntercomClient | undefined;
  let harness: ReturnType<typeof createExtensionHarness> | undefined;

  try {
    assert.equal((await planner.send(orchestratorId, { messageId: askId, text: "Reply after restart?", expectsReply: true })).delivered, true);
    await planner.disconnect();
    await orchestrator.disconnect();
    await restartBroker();

    replacementPlanner = new IntercomClient();
    await replacementPlanner.connect({ name: "planner", cwd: repoDir, model: "test-model", pid: process.pid, startedAt: Date.now(), lastActivity: Date.now() }, plannerId);
    const { default: piIntercomExtension } = await import("./index.ts");
    harness = createExtensionHarness("orchestrator", { sessionId: orchestratorId });
    piIntercomExtension(harness.pi as never);
    await harness.emitLifecycle("session_start");
    const intercomTool = harness.tools.find((tool) => tool.name === "intercom")!;
    const wrong = await intercomTool.execute("durable-wrong-sender", {
      action: "reply", to: "unrelated-session", replyTo: askId, message: "Must not be sent.",
    }, new AbortController().signal, undefined, harness.ctx);
    assert.equal(wrong.details?.error, true);
    assert.match(wrong.content[0]?.text ?? "", /is not from/);
    const reply = waitForReply(replacementPlanner, askId);
    const result = await intercomTool.execute("durable-reply-action", {
      action: "reply",
      to: plannerId.slice(0, 8),
      replyTo: askId,
      message: "Recovered answer.",
    }, new AbortController().signal, undefined, harness.ctx);
    assert.equal(result.details?.delivered, true);
    assert.match(result.content[0]?.text ?? "", /Reply sent/);
    assert.equal((await reply).message.replyTo, askId);
  } finally {
    if (harness) await harness.emitLifecycle("session_shutdown").catch(() => undefined);
    await replacementPlanner?.disconnect().catch(() => undefined);
    await cleanup();
  }
});

test("pending ask visibility includes inbound and outbound durable asks after stable-session reconnect", { concurrency: false }, async () => {
  const { planner, orchestrator, cleanup } = await setupClients();
  const askId = "pending-visibility-restart-ask";
  const plannerId = planner.sessionId!;
  const orchestratorId = orchestrator.sessionId!;
  let replacementPlanner: IntercomClient | undefined;

  try {
    assert.equal((await planner.send(orchestratorId, { messageId: askId, text: "Visible?", expectsReply: true })).delivered, true);
    assert.equal((await planner.listPendingAsks()).some((ask) => ask.messageId === askId), true);
    assert.equal((await orchestrator.listPendingAsks()).some((ask) => ask.messageId === askId), true);
    await planner.disconnect();
    replacementPlanner = new IntercomClient();
    await replacementPlanner.connect({ name: "planner", cwd: repoDir, model: "test-model", pid: process.pid, startedAt: Date.now(), lastActivity: Date.now() }, plannerId);
    assert.equal((await replacementPlanner.listPendingAsks()).find((ask) => ask.messageId === askId)?.asker.sessionId, plannerId);
  } finally {
    await replacementPlanner?.disconnect().catch(() => undefined);
    await cleanup();
  }
});

test("broker routes a three-session ask reply only to its original asker", { concurrency: false }, async () => {
  const { planner: a, orchestrator: b, cleanup } = await setupClients();
  const c = new IntercomClient();
  try {
    await c.connect({ name: "c", cwd: repoDir, model: "test-model", pid: process.pid, startedAt: Date.now(), lastActivity: Date.now() });
    const askId = "three-session-ask";
    const askerReply = waitForReply(a, askId);
    let cReplies = 0;
    c.on("message", (_from, message) => { if (message.replyTo === askId) cReplies += 1; });
    assert.equal((await a.send(b.sessionId!, { messageId: askId, text: "A to B", expectsReply: true })).delivered, true);
    assert.equal((await b.send(a.sessionId!, { text: "B to A", replyTo: askId })).delivered, true);
    assert.equal((await askerReply).message.replyTo, askId);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(cReplies, 0);
  } finally {
    await c.disconnect().catch(() => undefined);
    await cleanup();
  }
});

test("broker removes a pending ask record after a delivered reply", { concurrency: false }, async () => {
  const { planner, orchestrator, cleanup } = await setupClients();
  const askId = "pending-record-replied-ask";

  try {
    assert.equal((await planner.send(orchestrator.sessionId!, {
      messageId: askId,
      text: "Can you answer?",
      expectsReply: true,
    })).delivered, true);
    assert.equal(existsSync(pendingAskRecordPath(askId)), true);

    assert.equal((await orchestrator.send(planner.sessionId!, {
      text: "Answered.",
      replyTo: askId,
    })).delivered, true);

    assert.equal(existsSync(pendingAskRecordPath(askId)), false);
  } finally {
    await cleanup();
  }
});

test("broker removes a pending ask record after asker cancellation", { concurrency: false }, async () => {
  const { planner, orchestrator, cleanup } = await setupClients();
  const askId = "pending-record-cancelled-ask";

  try {
    assert.equal((await planner.send(orchestrator.sessionId!, {
      messageId: askId,
      text: "Should I stop?",
      expectsReply: true,
    })).delivered, true);
    assert.equal(existsSync(pendingAskRecordPath(askId)), true);

    planner.cancelAsk(askId);
    await waitForPendingAskRecordRemoved(askId);
  } finally {
    await cleanup();
  }
});

test("broker removes a pending ask record during timeout pruning", { concurrency: false }, async () => {
  const previousTimeout = process.env.PI_INTERCOM_ASK_TIMEOUT_MS;
  process.env.PI_INTERCOM_ASK_TIMEOUT_MS = "50";
  const { planner, orchestrator, cleanup } = await setupClients();
  const askId = "pending-record-timeout-ask";

  try {
    assert.equal((await planner.send(orchestrator.sessionId!, {
      messageId: askId,
      text: "Will this expire?",
      expectsReply: true,
    })).delivered, true);
    assert.equal(existsSync(pendingAskRecordPath(askId)), true);

    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal((await planner.send(orchestrator.sessionId!, { text: "Prune asks." })).delivered, true);

    assert.equal(existsSync(pendingAskRecordPath(askId)), false);
  } finally {
    if (previousTimeout === undefined) {
      delete process.env.PI_INTERCOM_ASK_TIMEOUT_MS;
    } else {
      process.env.PI_INTERCOM_ASK_TIMEOUT_MS = previousTimeout;
    }
    await cleanup();
  }
});

test("broker refuses reverse mutual asks until the original ask is answered", { concurrency: false }, async () => {
  const { planner, orchestrator, cleanup } = await setupClients();

  try {
    const askToOrchestrator = await planner.send(orchestrator.sessionId!, {
      messageId: "planner-to-orchestrator",
      text: "Can you decide?",
      expectsReply: true,
    });
    assert.equal(askToOrchestrator.delivered, true);

    const reverseAsk = await orchestrator.send(planner.sessionId!, {
      messageId: "orchestrator-to-planner",
      text: "Can you decide instead?",
      expectsReply: true,
    });
    assert.equal(reverseAsk.delivered, false);
    assert.match(reverseAsk.reason ?? "", /Mutual ask refused/);

    const plainSend = await orchestrator.send(planner.sessionId!, { text: "Plain update still works." });
    assert.equal(plainSend.delivered, true);

    const reply = await orchestrator.send(planner.sessionId!, {
      text: "Answered.",
      replyTo: "planner-to-orchestrator",
    });
    assert.equal(reply.delivered, true);

    const nextAsk = await orchestrator.send(planner.sessionId!, {
      messageId: "orchestrator-to-planner-after-reply",
      text: "Now can I ask?",
      expectsReply: true,
    });
    assert.equal(nextAsk.delivered, true);
  } finally {
    await cleanup();
  }
});

test("a reply can start a new reverse ask", { concurrency: false }, async () => {
  const { planner, orchestrator, cleanup } = await setupClients();

  try {
    const askToOrchestrator = await planner.send(orchestrator.sessionId!, {
      messageId: "planner-to-orchestrator-transition",
      text: "Can you decide?",
      expectsReply: true,
    });
    assert.equal(askToOrchestrator.delivered, true);

    const replyAndAsk = await orchestrator.send(planner.sessionId!, {
      messageId: "orchestrator-reply-and-ask",
      text: "I answered; can you decide the next thing?",
      replyTo: "planner-to-orchestrator-transition",
      expectsReply: true,
    });
    assert.equal(replyAndAsk.delivered, true);

    const duplicateReverseAsk = await orchestrator.send(planner.sessionId!, {
      messageId: "orchestrator-duplicate-reverse-ask",
      text: "Can I ask another before the first is answered?",
      expectsReply: true,
    });
    assert.equal(duplicateReverseAsk.delivered, true);

    const plannerReverseAsk = await planner.send(orchestrator.sessionId!, {
      messageId: "planner-reverse-while-orchestrator-waits",
      text: "Can I ask while you wait?",
      expectsReply: true,
    });
    assert.equal(plannerReverseAsk.delivered, false);
    assert.match(plannerReverseAsk.reason ?? "", /Mutual ask refused/);
  } finally {
    await cleanup();
  }
});

test("failed replies do not clear broker mutual-ask edges", { concurrency: false }, async () => {
  const { planner, orchestrator, cleanup } = await setupClients();

  try {
    const askToOrchestrator = await planner.send(orchestrator.sessionId!, {
      messageId: "planner-to-orchestrator-missing-reply",
      text: "Can you decide?",
      expectsReply: true,
    });
    assert.equal(askToOrchestrator.delivered, true);

    const missingReply = await orchestrator.send("missing-session", {
      messageId: "reply-to-missing-session",
      text: "Answered, maybe?",
      replyTo: "planner-to-orchestrator-missing-reply",
    });
    assert.equal(missingReply.delivered, false);
    assert.match(missingReply.reason ?? "", /Session not found/);

    const reverseAsk = await orchestrator.send(planner.sessionId!, {
      messageId: "reverse-after-missing-reply",
      text: "Can I ask now?",
      expectsReply: true,
    });
    assert.equal(reverseAsk.delivered, false);
    assert.match(reverseAsk.reason ?? "", /Mutual ask refused/);

    const deliveredReply = await orchestrator.send(planner.sessionId!, {
      messageId: "reply-to-planner",
      text: "Actually answered.",
      replyTo: "planner-to-orchestrator-missing-reply",
    });
    assert.equal(deliveredReply.delivered, true);

    const nextAsk = await orchestrator.send(planner.sessionId!, {
      messageId: "reverse-after-delivered-reply",
      text: "Now can I ask?",
      expectsReply: true,
    });
    assert.equal(nextAsk.delivered, true);
  } finally {
    await cleanup();
  }
});

test("regular intercom ask timeout reports message id and delivery state", { concurrency: false }, async () => {
  const previousTimeout = process.env.PI_INTERCOM_ASK_TIMEOUT_MS;
  process.env.PI_INTERCOM_ASK_TIMEOUT_MS = "50";
  const { default: piIntercomExtension } = await import("./index.ts");
  const { planner, cleanup } = await setupClients();
  const senderHarness = createExtensionHarness("timeout-worker", { sessionId: "session-timeout-worker" });
  const receiverHarness = createExtensionHarness("timeout-target", { sessionId: "session-timeout-target", hasUI: true });

  try {
    piIntercomExtension(senderHarness.pi as never);
    piIntercomExtension(receiverHarness.pi as never);
    await senderHarness.emitLifecycle("session_start");
    await receiverHarness.emitLifecycle("session_start");
    await waitForSessionByName(planner, "timeout-target");
    const intercomTool = senderHarness.tools.find((tool) => tool.name === "intercom")!;

    const result = await intercomTool.execute("ask-timeout", { action: "ask", to: "timeout-target", message: "Will this time out?" }, new AbortController().signal, undefined, senderHarness.ctx);

    assert.equal(result.details?.error, true);
    assert.equal(result.details?.deliveryState, "injected");
    assert.match(result.content[0]?.text ?? "", new RegExp(String(result.details?.messageId)));
    assert.match(result.content[0]?.text ?? "", /Last known delivery state: injected/);
    assert.match(result.content[0]?.text ?? "", /not cancellation/);
    assert.equal(receiverHarness.sentMessages.length, 1);
  } finally {
    if (previousTimeout === undefined) {
      delete process.env.PI_INTERCOM_ASK_TIMEOUT_MS;
    } else {
      process.env.PI_INTERCOM_ASK_TIMEOUT_MS = previousTimeout;
    }
    await senderHarness.emitLifecycle("session_shutdown");
    await receiverHarness.emitLifecycle("session_shutdown");
    await cleanup();
  }
});

test("regular intercom ask cancellation clears broker mutual-ask edge", { concurrency: false }, async () => {
  const { default: piIntercomExtension } = await import("./index.ts");
  const { orchestrator, cleanup } = await setupClients();

  try {
    const harness = createExtensionHarness("cancel-cleanup-worker");
    piIntercomExtension(harness.pi as never);
    await harness.emitLifecycle("session_start");
    const worker = await waitForSessionByName(orchestrator, "cancel-cleanup-worker");
    const intercomTool = harness.tools.find((tool) => tool.name === "intercom")!;

    const controller = new AbortController();
    const cancelledMessage = once(orchestrator, "message") as Promise<[SessionInfo, Message]>;
    const cancelledResultPromise = intercomTool.execute("ask-cancelled", { action: "ask", to: "orchestrator", message: "Should I continue?" }, controller.signal, undefined, harness.ctx);
    await cancelledMessage;
    controller.abort();
    const cancelledResult = await cancelledResultPromise;
    assert.equal(cancelledResult.details?.error, true);
    assert.match(cancelledResult.content[0]?.text ?? "", /Cancelled/);

    const reverseAsk = await orchestrator.send(worker.id, {
      messageId: "reverse-after-cancel",
      text: "Can I ask after your cancellation?",
      expectsReply: true,
    });
    assert.equal(reverseAsk.delivered, true);
    await harness.emitLifecycle("session_shutdown");
  } finally {
    await cleanup();
  }
});

test("child supervisor tool clears reply waiter when cancelled", { concurrency: false }, async () => {
  const { default: piIntercomExtension } = await import("./index.ts");
  const { orchestrator, cleanup } = await setupClients();

  try {
    await withChildOrchestratorEnv({
      orchestratorTarget: "orchestrator",
      runId: "78f659a3",
      agent: "worker",
      index: "0",
      sessionName: "subagent-worker-78f659a3-1",
    }, async () => {
      const harness = createExtensionHarness("subagent-worker-78f659a3-1");
      piIntercomExtension(harness.pi as never);
      await harness.emitLifecycle("session_start");
      const supervisorTool = harness.tools.find((tool) => tool.name === "contact_supervisor")!;

      const controller = new AbortController();
      const cancelledMessage = once(orchestrator, "message") as Promise<[SessionInfo, Message]>;
      const cancelledResultPromise = supervisorTool.execute("ask-cancelled", { reason: "need_decision", message: "Should I continue?" }, controller.signal, undefined, harness.ctx);
      await cancelledMessage;
      controller.abort();
      const cancelledResult = await cancelledResultPromise;
      assert.equal(cancelledResult.details?.error, true);
      assert.match(cancelledResult.content[0]?.text ?? "", /Cancelled/);

      const nextMessage = once(orchestrator, "message") as Promise<[SessionInfo, Message]>;
      const nextResultPromise = supervisorTool.execute("ask-next", { reason: "need_decision", message: "Can I ask again?" }, new AbortController().signal, undefined, harness.ctx);
      const [from, message] = await nextMessage;
      assert.match(message.content.text, /Can I ask again/);
      const reply = await orchestrator.send(from.id, { text: "Yes.", replyTo: message.id });
      assert.equal(reply.delivered, true);
      const nextResult = await nextResultPromise;
      assert.notEqual(nextResult.details?.error, true);
      assert.match(nextResult.content[0]?.text ?? "", /Yes\./);
      await harness.emitLifecycle("session_shutdown");
    });
  } finally {
    await cleanup();
  }
});

test("full ask/reply round-trip works with reply target resolved from current turn context", { concurrency: false }, async () => {
  const { planner, orchestrator, cleanup } = await setupClients();
  const replyTracker = new ReplyTracker();

  try {
    const askId = "ask-current-turn";
    const askPromise = once(orchestrator, "message") as Promise<[SessionInfo, Message]>;
    const replyPromise = waitForReply(planner, askId);

    const delivered = await planner.send(orchestrator.sessionId!, {
      messageId: askId,
      text: "What should I do next?",
      expectsReply: true,
    });
    assert.equal(delivered.delivered, true);

    const [from, message] = await askPromise;
    const context = replyTracker.recordIncomingMessage(from, message, Date.now());
    replyTracker.queueTurnContext(context);
    replyTracker.beginTurn(Date.now());

    const target = replyTracker.resolveReplyTarget({}, Date.now());
    const sent = await orchestrator.send(target.from.id, {
      text: "Ship it.",
      replyTo: target.message.id,
    });
    assert.equal(sent.delivered, true);
    replyTracker.markReplied(target.message.id);

    const reply = await replyPromise;
    assert.equal(reply.message.content.text, "Ship it.");
    assert.equal(reply.message.replyTo, askId);
    assert.deepEqual(replyTracker.listPending(Date.now()), []);
  } finally {
    await cleanup();
  }
});

test("multiple pending asks require an exact replyTo even during an ask turn", { concurrency: false }, async () => {
  const { planner, orchestrator, cleanup } = await setupClients();
  const { default: piIntercomExtension } = await import("./index.ts");
  const harness = createExtensionHarness("multiple-ask-routing-worker", { hasUI: true, isIdle: () => true });

  try {
    piIntercomExtension(harness.pi as never);
    await harness.emitLifecycle("session_start");
    const worker = await waitForSessionByName(planner, "multiple-ask-routing-worker");
    assert.equal((await planner.send(worker.id, { messageId: "multiple-ask-one", text: "First?", expectsReply: true })).delivered, true);
    assert.equal((await orchestrator.send(worker.id, { messageId: "multiple-ask-two", text: "Second?", expectsReply: true })).delivered, true);
    await new Promise((resolve) => setTimeout(resolve, 30));
    await harness.emitLifecycle("turn_start");

    const intercomTool = harness.tools.find((tool) => tool.name === "intercom")!;
    const ambiguous = await intercomTool.execute("multiple-ask-ambiguous", {
      action: "reply",
      message: "Ambiguous answer.",
    }, new AbortController().signal, undefined, harness.ctx);
    assert.equal(ambiguous.details?.error, true);
    assert.match(ambiguous.content[0]?.text ?? "", /Multiple pending asks — specify `replyTo` or `to`/);

    const replyReceived = waitForReply(orchestrator, "multiple-ask-two");
    const exact = await intercomTool.execute("multiple-ask-exact", {
      action: "reply",
      replyTo: "multiple-ask-two",
      message: "Second answer.",
    }, new AbortController().signal, undefined, harness.ctx);
    assert.equal(exact.details?.delivered, true);
    assert.equal((await replyReceived).message.content.text, "Second answer.");
  } finally {
    await harness.emitLifecycle("session_shutdown");
    await cleanup();
  }
});

test("intercom reply targets exact replyTo when multiple asks are pending", { concurrency: false }, async () => {
  const { planner, orchestrator, cleanup } = await setupClients();
  const { default: piIntercomExtension } = await import("./index.ts");
  const harness = createExtensionHarness("reply-target-worker");

  try {
    piIntercomExtension(harness.pi as never);
    await harness.emitLifecycle("session_start");
    const worker = await waitForSessionByName(planner, "reply-target-worker");

    assert.equal((await planner.send(worker.id, { messageId: "reply-target-1", text: "First?", expectsReply: true })).delivered, true);
    assert.equal((await orchestrator.send(worker.id, { messageId: "reply-target-2", text: "Second?", expectsReply: true })).delivered, true);
    await new Promise((resolve) => setTimeout(resolve, 50));

    const intercomTool = harness.tools.find((tool) => tool.name === "intercom")!;
    const replyReceived = waitForReply(orchestrator, "reply-target-2");
    const result = await intercomTool.execute("reply-exact", {
      action: "reply",
      message: "Second answer.",
      replyTo: "reply-target-2",
    }, new AbortController().signal, undefined, harness.ctx);
    assert.notEqual(result.details?.error, true);
    const reply = await replyReceived;
    assert.equal(reply.message.content.text, "Second answer.");

    const pending = await intercomTool.execute("pending-after-exact", { action: "pending" }, new AbortController().signal, undefined, harness.ctx);
    assert.match(pending.content[0]?.text ?? "", /reply-target-1/);
    assert.doesNotMatch(pending.content[0]?.text ?? "", /reply-target-2/);
  } finally {
    await harness.emitLifecycle("session_shutdown");
    await cleanup();
  }
});

test("reply without selectors prioritizes one pending ask over an ordinary current turn", { concurrency: false }, async () => {
  const { planner, orchestrator, cleanup } = await setupClients();
  const { default: piIntercomExtension } = await import("./index.ts");
  const harness = createExtensionHarness("pending-priority-worker", { hasUI: true, isIdle: () => true });

  try {
    piIntercomExtension(harness.pi as never);
    await harness.emitLifecycle("session_start");
    const worker = await waitForSessionByName(planner, "pending-priority-worker");
    assert.equal((await planner.send(worker.id, {
      messageId: "priority-ask",
      text: "Please answer me.",
      expectsReply: true,
    })).delivered, true);
    assert.equal((await orchestrator.send(worker.id, {
      messageId: "priority-ordinary",
      text: "An unrelated status update.",
    })).delivered, true);
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(harness.sentMessages.length, 2);

    await harness.emitLifecycle("turn_start");
    await harness.emitLifecycle("turn_start");
    const replyReceived = waitForReply(planner, "priority-ask");
    const intercomTool = harness.tools.find((tool) => tool.name === "intercom")!;
    const result = await intercomTool.execute("priority-reply", {
      action: "reply",
      message: "Answering the ask, not the status update.",
    }, new AbortController().signal, undefined, harness.ctx);

    assert.equal(result.details?.delivered, true);
    assert.equal(result.details?.replyTo, "priority-ask");
    assert.equal((await replyReceived).message.replyTo, "priority-ask");
    const pending = await intercomTool.execute("priority-pending", { action: "pending" }, new AbortController().signal, undefined, harness.ctx);
    assert.equal(pending.content[0]?.text, "No unresolved inbound asks.");
  } finally {
    await harness.emitLifecycle("session_shutdown");
    await cleanup();
  }
});

test("intercom reply responds safely to an ordinary inbound message", { concurrency: false }, async () => {
  const { planner, cleanup } = await setupClients();
  const { default: piIntercomExtension } = await import("./index.ts");
  const harness = createExtensionHarness("ordinary-response-worker");

  try {
    piIntercomExtension(harness.pi as never);
    await harness.emitLifecycle("session_start");
    const worker = await waitForSessionByName(planner, "ordinary-response-worker");
    assert.equal((await planner.send(worker.id, {
      messageId: "ordinary-inbound-message",
      text: "Status update.",
    })).delivered, true);

    const deadline = Date.now() + 1000;
    while (harness.sentMessages.length === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    await harness.emitLifecycle("turn_start");

    const responseReceived = once(planner, "message") as Promise<[SessionInfo, Message]>;
    const intercomTool = harness.tools.find((tool) => tool.name === "intercom")!;
    const result = await intercomTool.execute("ordinary-response", {
      action: "reply",
      message: "Acknowledged.",
    }, new AbortController().signal, undefined, harness.ctx);

    assert.equal(result.details?.error, undefined);
    assert.equal(result.details?.replyTo, undefined);
    assert.match(result.content[0]?.text ?? "", /Response sent to planner/);
    const [from, response] = await responseReceived;
    assert.equal(from.id, worker.id);
    assert.equal(response.content.text, "Acknowledged.");
    assert.equal(response.replyTo, undefined);
  } finally {
    await harness.emitLifecycle("session_shutdown");
    await cleanup();
  }
});

test("failed ordinary-message reply resolution does not clear an unrelated pending ask", { concurrency: false }, async () => {
  const { planner, orchestrator, cleanup } = await setupClients();
  const { default: piIntercomExtension } = await import("./index.ts");
  const harness = createExtensionHarness("ordinary-failure-worker");

  try {
    piIntercomExtension(harness.pi as never);
    await harness.emitLifecycle("session_start");
    const worker = await waitForSessionByName(planner, "ordinary-failure-worker");
    assert.equal((await planner.send(worker.id, {
      messageId: "unrelated-pending-ask",
      text: "Please decide.",
      expectsReply: true,
    })).delivered, true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    await harness.emitLifecycle("turn_start");

    assert.equal((await orchestrator.send(worker.id, {
      messageId: "ordinary-failure-message",
      text: "A regular update.",
    })).delivered, true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    await harness.emitLifecycle("turn_start");

    const intercomTool = harness.tools.find((tool) => tool.name === "intercom")!;
    const result = await intercomTool.execute("ordinary-failure", {
      action: "reply",
      replyTo: "ordinary-failure-message",
      message: "This must not be threaded.",
    }, new AbortController().signal, undefined, harness.ctx);
    assert.equal(result.details?.error, true);
    assert.match(result.content[0]?.text ?? "", /No pending ask with message ID/);

    const pending = await intercomTool.execute("ordinary-failure-pending", {
      action: "pending",
    }, new AbortController().signal, undefined, harness.ctx);
    assert.match(pending.content[0]?.text ?? "", /unrelated-pending-ask/);
  } finally {
    await harness.emitLifecycle("session_shutdown");
    await cleanup();
  }
});

test("failed ordinary-message delivery preserves an unrelated pending ask", { concurrency: false }, async () => {
  const { planner, orchestrator, cleanup } = await setupClients();
  const { default: piIntercomExtension } = await import("./index.ts");
  const harness = createExtensionHarness("ordinary-delivery-failure-worker");
  const originalSend = IntercomClient.prototype.send;

  try {
    piIntercomExtension(harness.pi as never);
    await harness.emitLifecycle("session_start");
    const worker = await waitForSessionByName(planner, "ordinary-delivery-failure-worker");
    assert.equal((await orchestrator.send(worker.id, {
      messageId: "ordinary-delivery-message",
      text: "A regular update.",
    })).delivered, true);
    assert.equal((await planner.send(worker.id, {
      messageId: "ordinary-delivery-unrelated-ask",
      text: "Please decide.",
      expectsReply: true,
    })).delivered, true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    await harness.emitLifecycle("turn_start");

    // Exercise a real broker delivery failure without expiring or replacing
    // endpoints: reuse the response ID with changed authored content.
    IntercomClient.prototype.send = function (to, options) {
      return originalSend.call(this, to, this.sessionId === worker.id
        ? { ...options, messageId: "ordinary-delivery-response" }
        : options);
    };
    const intercomTool = harness.tools.find((tool) => tool.name === "intercom")!;
    const first = await intercomTool.execute("ordinary-delivery-first", {
      action: "reply",
      to: "orchestrator",
      message: "First response.",
    }, new AbortController().signal, undefined, harness.ctx);
    assert.equal(first.details?.delivered, true);
    assert.equal(first.details?.replyTo, undefined);

    const failed = await intercomTool.execute("ordinary-delivery-failed", {
      action: "reply",
      to: "orchestrator",
      message: "Changed response.",
    }, new AbortController().signal, undefined, harness.ctx);
    assert.equal(failed.details?.delivered, false);
    assert.equal(failed.details?.code, "E_MESSAGE_ID_REUSE");
    assert.match(failed.content[0]?.text ?? "", /Response to "orchestrator" was not delivered/);

    const pending = await intercomTool.execute("ordinary-delivery-pending", {
      action: "pending",
    }, new AbortController().signal, undefined, harness.ctx);
    assert.match(pending.content[0]?.text ?? "", /ordinary-delivery-unrelated-ask/);
  } finally {
    IntercomClient.prototype.send = originalSend;
    await harness.emitLifecycle("session_shutdown");
    await cleanup();
  }
});

test("intercom reply to an ask that is no longer open delivers it or explains how to send it", { concurrency: false }, async () => {
  const { planner, orchestrator, cleanup } = await setupClients();
  const { default: piIntercomExtension } = await import("./index.ts");
  const harness = createExtensionHarness("late-reply-worker");

  try {
    piIntercomExtension(harness.pi as never);
    await harness.emitLifecycle("session_start");
    const worker = await waitForSessionByName(planner, "late-reply-worker");
    const intercomTool = harness.tools.find((tool) => tool.name === "intercom")!;
    const pendingText = async () => (await intercomTool.execute("pending", { action: "pending" }, new AbortController().signal, undefined, harness.ctx)).content[0]?.text ?? "";

    assert.equal((await planner.send(worker.id, { messageId: "cancelled-late-ask", text: "Still there?", expectsReply: true })).delivered, true);
    planner.cancelAsk("cancelled-late-ask");
    await planner.listSessions();
    const late = await intercomTool.execute("late-reply", { action: "reply", message: "Late answer.", replyTo: "cancelled-late-ask" }, new AbortController().signal, undefined, harness.ctx);
    assert.notEqual(late.details?.error, true);
    assert.equal(late.details?.demoted, "late_reply");
    assert.match(late.content[0]?.text ?? "", /no longer open, so the reply was delivered as a regular message/);
    assert.doesNotMatch(await pendingText(), /cancelled-late-ask/);

    // A disconnected asker's delivery routes are gone, so the broker cannot prove the ask and refuses the reply.
    assert.equal((await orchestrator.send(worker.id, { messageId: "abandoned-ask", text: "Anyone?", expectsReply: true })).delivered, true);
    orchestrator.cancelAsk("abandoned-ask");
    await orchestrator.disconnect();
    const refused = await intercomTool.execute("refused-reply", { action: "reply", message: "Too late.", replyTo: "abandoned-ask" }, new AbortController().signal, undefined, harness.ctx);
    assert.notEqual(refused.details?.error, true);
    assert.equal(refused.details?.fallback, "ordinary_send");
    assert.equal(refused.details?.delivery, "queued");
    assert.doesNotMatch(await pendingText(), /abandoned-ask/);
  } finally {
    await harness.emitLifecycle("session_shutdown");
    await cleanup();
  }
});

// The seam substitute records state; real Schedule storage/timers are checked below
// against the separately archived, pinned Schedule source.
function followupResponder(harness: ReturnType<typeof createExtensionHarness>) {
  const requests: FollowupScheduleRequest[] = [];
  const records = new Map<string, FollowupResult>();
  const off = harness.pi.events.on(FOLLOWUP_SCHEDULE_EVENT, payload => {
    const request = payload as FollowupScheduleRequest;
    requests.push(request);
    request.claim();
    const id = request.binding.messageId;
    if (request.action === "create") records.set(id, { ok: true, state: "pending", enabled: true, pending: true, completion: "unknown" });
    if (request.action === "cancel") records.set(id, { ok: true, state: "cancelled", enabled: false, pending: false, completion: "unknown" });
    request.respond(records.get(id) ?? { ok: false, state: "unknown", completion: "unknown" });
  });
  return { requests, records, off };
}

const boundedFollowup = () => ({ afterMs: 60_000, expiresAt: new Date(Date.now() + 300_000).toISOString(), goal: "synthetic goal reference", phase: "old-phase" });

for (const action of ["cancel", "send", "ask"] as const) test(`follow-up retirement: accepted ${action} retires only the exact old timer before a new answer`, { concurrency: false }, async () => {
  const { planner, cleanup } = await setupClients();
  const { default: register } = await import("./index.ts");
  const harness = createExtensionHarness("retirement-owner");
  const { requests, records } = followupResponder(harness);
  const questions: Message[] = [];
  planner.on("message", (_from, message) => questions.push(message));
  const controller = new AbortController();
  let replacement: Promise<CapturedToolResult> | undefined;
  try {
    register(harness.pi as never);
    await harness.emitLifecycle("session_start");
    const owner = await waitForSessionByName(planner, "retirement-owner");
    const tool = harness.tools.find(tool => tool.name === "intercom")!;
    const old = await tool.execute("old", { action: "ask", to: planner.sessionId, message: "Original question", timeoutMs: 100, followUp: boundedFollowup() }, controller.signal, undefined, harness.ctx);
    assert.equal(old.details?.code, "E_ASK_TIMEOUT");
    const oldId = old.details?.messageId as string;
    assert.equal(records.get(oldId)?.state, "pending", "timeout alone does not retire a timer");
    let settled = false;
    replacement = tool.execute("replacement", action === "cancel" ? { action, messageId: oldId } : {
      action, to: planner.sessionId, message: "Replacement question", supersedes: oldId,
      ...(action === "ask" ? { timeoutMs: 3000, followUp: { ...boundedFollowup(), phase: "new-phase" } } : {}),
    }, controller.signal, undefined, harness.ctx);
    void replacement.then(() => { settled = true; });
    await waitForCondition(() => requests.some(request => request.action === "get" && request.binding.messageId === oldId), "exact old follow-up cancel/get readback");
    assert.equal(records.get(oldId)?.state, "cancelled");
    assert.deepEqual(requests.filter(request => request.binding.messageId === oldId).map(request => request.action), ["create", "cancel", "get"]);
    if (action === "ask") {
      await waitForCondition(() => questions.length === 2 && records.has(questions[1]!.id), "new follow-up armed");
      assert.equal(settled, false, "retirement must not wait for the replacement answer");
      assert.equal(records.get(questions[1]!.id)?.state, "pending");
      await planner.send(owner.id, { text: "ACK new question", replyTo: questions[1]!.id });
    }
    const result = await replacement;
    assert.notEqual(result.details?.error, true);
    assert.deepEqual(result.details?.followUpRetirement, { messageId: oldId, result: records.get(oldId) });
    if (action === "ask") assert.equal((result.details?.followUp as FollowupResult).completion, "unknown");
    assert.equal(questions.length, action === "cancel" ? 1 : 2, "no original request replay");
  } finally {
    controller.abort();
    await replacement;
    await harness.emitLifecycle("session_shutdown");
    await cleanup();
  }
});

async function withRetirementHarness(run: (fixture: {
  harness: ReturnType<typeof createExtensionHarness>;
  planner: InstanceType<typeof IntercomClient>;
  orchestrator: InstanceType<typeof IntercomClient>;
  owner: SessionInfo;
  questions: Message[];
  execute: (params: Record<string, unknown>, signal?: AbortSignal) => Promise<CapturedToolResult>;
}) => Promise<void>, options: Parameters<typeof createExtensionHarness>[1] = {}, beforeStart?: (harness: ReturnType<typeof createExtensionHarness>) => Promise<void>) {
  const { planner, orchestrator, cleanup } = await setupClients();
  const { default: register } = await import("./index.ts");
  const harness = createExtensionHarness("retirement-fixture", options);
  const questions: Message[] = [];
  planner.on("message", (_from, message) => questions.push(message));
  try {
    register(harness.pi as never);
    await beforeStart?.(harness);
    await harness.emitLifecycle("session_start");
    const owner = await waitForSessionByName(planner, "retirement-fixture");
    const tool = harness.tools.find(tool => tool.name === "intercom")!;
    let calls = 0;
    await run({ harness, planner, orchestrator, owner, questions, execute: (params, signal = new AbortController().signal) => tool.execute(`retire-${++calls}`, params, signal, undefined, harness.ctx) });
  } finally {
    try { await harness.emitLifecycle("session_shutdown"); }
    finally { await cleanup(); }
  }
}

test("follow-up retirement: wrong peer/id/sender and ordinary messages never query Schedule", { concurrency: false }, async () => {
  await withRetirementHarness(async ({ harness, planner, orchestrator, execute }) => {
    const { requests, records } = followupResponder(harness);
    const old = await execute({ action: "ask", to: planner.sessionId, message: "Old", timeoutMs: 50, followUp: boundedFollowup() });
    const id = old.details?.messageId as string;
    const wrongPeer = await execute({ action: "send", to: orchestrator.sessionId, message: "Wrong peer", supersedes: id });
    assert.equal(wrongPeer.details?.code, "E_SUPERSEDE_TARGET");
    assert.equal((await execute({ action: "cancel", messageId: "not-a-message" })).details?.delivered, false);
    assert.equal((await orchestrator.cancelMessage(id)).delivered, false);
    assert.equal((await execute({ action: "send", to: planner.sessionId, message: "Ordinary" })).details?.delivered, true);
    assert.deepEqual(requests.map(request => request.action), ["create"]);
    assert.equal(records.get(id)?.state, "pending");
    const plain = await execute({ action: "send", to: planner.sessionId, message: "No timer" });
    const cancelled = await execute({ action: "cancel", messageId: plain.details?.messageId });
    assert.equal(cancelled.details?.delivered, true);
    assert.match((cancelled.details?.followUpRetirement as { result: FollowupResult }).result.reason!, /No exact local.*unchecked/);
    assert.deepEqual(requests.map(request => request.action), ["create"], "missing local binding must not scan Schedule/history");
  });
});

for (const action of ["cancel", "send", "ask"] as const) test(`follow-up retirement: unconfirmed ${action} transport cannot retire a known timer`, { concurrency: false }, async t => {
  await withRetirementHarness(async ({ harness, planner, questions, execute }) => {
    const { requests, records } = followupResponder(harness);
    const old = await execute({ action: "ask", to: planner.sessionId, message: "Old", timeoutMs: 50, followUp: boundedFollowup() });
    const id = old.details?.messageId as string;
    const unknown: SendResult = { id: "unconfirmed", delivered: false, delivery: "unknown", outcomeKnown: false, retryable: true, code: "E_SEND_TIMEOUT" };
    // Fault only the transport seam; the original ask used the real broker.
    t.mock.method(IntercomClient.prototype, action === "cancel" ? "cancelMessage" : "send", async () => unknown);
    const result = await execute(action === "cancel" ? { action, messageId: id } : { action, to: planner.sessionId, message: "Unconfirmed", supersedes: id });
    assert.notEqual(result.details?.delivered, true);
    assert.equal(result.details?.followUpRetirement, undefined);
    assert.deepEqual(requests.map(request => request.action), ["create"]);
    assert.equal(records.get(id)?.state, "pending");
    assert.equal(questions.length, 1);
  });
});

for (const fault of ["cancel-throw", "get-throw", "cancel-reject", "get-timeout", "unloaded"] as const) test(`follow-up retirement: ${fault} does not erase accepted main action`, { concurrency: false }, async () => {
  await withRetirementHarness(async ({ harness, planner, questions, execute }) => {
    const responder = followupResponder(harness);
    const old = await execute({ action: "ask", to: planner.sessionId, message: "Old", timeoutMs: 50, followUp: boundedFollowup() });
    const id = old.details?.messageId as string;
    responder.off();
    const actions: string[] = [];
    if (fault !== "unloaded") harness.pi.events.on(FOLLOWUP_SCHEDULE_EVENT, payload => {
      const request = payload as FollowupScheduleRequest;
      actions.push(request.action);
      request.claim();
      if (fault === `${request.action}-throw`) throw new Error(`synthetic ${fault}`);
      if (fault === `${request.action}-timeout`) return;
      request.respond(request.action === "cancel" && fault === "cancel-reject"
        ? { ok: false, state: "unknown", reason: "synthetic cancel refused", completion: "unknown" }
        : { ok: true, state: "pending", enabled: true, pending: true, completion: "unknown" });
    });
    const result = await execute({ action: "send", to: planner.sessionId, message: "Replacement", supersedes: id });
    assert.equal(result.details?.delivered, true);
    assert.equal(result.details?.outcomeKnown, true);
    assert.notEqual(result.details?.error, true);
    const retirement = result.details?.followUpRetirement as { messageId: string; result: FollowupResult };
    assert.equal(retirement.messageId, id);
    assert.equal(retirement.result.ok, false);
    assert.equal(retirement.result.completion, "unknown");
    assert.notEqual(retirement.result.state, "cancelled");
    assert.deepEqual(actions, fault === "unloaded" ? [] : ["cancel", "get"]);
    assert.equal(questions.length, 2);
  });
});

for (const replyFirst of [false, true]) test(`follow-up retirement: delayed create shares one retirement with cancel${replyFirst ? "/reply" : ""}`, { concurrency: false }, async () => {
  await withRetirementHarness(async ({ harness, planner, owner, execute }) => {
    const requests: FollowupScheduleRequest[] = [];
    let create!: FollowupScheduleRequest;
    harness.pi.events.on(FOLLOWUP_SCHEDULE_EVENT, payload => {
      const request = payload as FollowupScheduleRequest;
      requests.push(request);
      request.claim();
      if (request.action === "create") create = request;
      else request.respond({ ok: true, state: "cancelled", enabled: false, pending: false, completion: "unknown" });
    });
    const old = await execute({ action: "ask", to: planner.sessionId, message: "Old", timeoutMs: 50, followUp: boundedFollowup() });
    const id = old.details?.messageId as string;
    if (replyFirst) {
      await planner.send(owner.id, { messageId: "racing-reply", text: "PENDING", replyTo: id });
      await waitForCondition(() => harness.sentMessages.some(entry => entry.message.content?.includes("PENDING")), "exact reply observation");
    }
    const cancel = execute({ action: "cancel", messageId: id });
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.deepEqual(requests.map(request => request.action), ["create"], "cancel waits for create; reply and control share it");
    let dueResult: unknown;
    harness.pi.events.emit(FOLLOWUP_DUE_EVENT, {
      version: 1, binding: create.binding, record: { ...create.binding, ...create.options },
      jobId: "delayed-create", claimId: "synthetic-claim", claim() {}, isCurrent: () => true,
      respond: (result: unknown) => { dueResult = result; },
    });
    assert.deepEqual(dueResult, { delivered: false, unknown: true, reason: "Follow-up was cancelled, expired, or Intercom is disconnected before send" }, "retired before create resolves, so a racing due cannot send");
    create.respond({ ok: true, state: "pending", enabled: true });
    const result = await cancel;
    assert.equal(result.details?.delivered, true);
    assert.deepEqual(requests.map(request => request.action), ["create", "cancel", "get"]);
    const again = await execute({ action: "cancel", messageId: id });
    assert.equal(again.details?.delivered, true);
    assert.deepEqual(requests.map(request => request.action), ["create", "cancel", "get"], "same old binding is not cancelled twice");
  });
});

for (const switchOwner of [false, true]) test(`follow-up retirement: ${switchOwner ? "new owner" : "new runtime"} cannot retire an old runtime binding`, { concurrency: false }, async t => {
  let sessionId = "retirement-session-a";
  await withRetirementHarness(async ({ harness, planner, execute }) => {
    const { requests } = followupResponder(harness);
    const old = await execute({ action: "ask", to: planner.sessionId, message: "Old", timeoutMs: 50, followUp: boundedFollowup() });
    const id = old.details?.messageId as string;
    if (switchOwner) sessionId = "retirement-session-b";
    await harness.emitLifecycle("session_start");
    await waitForSessionByName(planner, "retirement-fixture");
    const result = await execute({ action: "cancel", messageId: id });
    assert.deepEqual(requests.map(request => request.action), ["create"]);
    assert.equal(result.details?.delivered, false, "broker disconnect discarded the old cancellation route");
    // Independently exercise the local runtime guard even if a transport retains
    // an old route and accepts cancellation after reconnect.
    t.mock.method(IntercomClient.prototype, "cancelMessage", async () => ({ id, delivered: true, delivery: "socket_delivered", outcomeKnown: true, retryable: false }));
    const accepted = await execute({ action: "cancel", messageId: id });
    assert.equal(accepted.details?.delivered, true);
    assert.equal((accepted.details!.followUpRetirement as { result: FollowupResult }).result.state, "unknown");
    assert.deepEqual(requests.map(request => request.action), ["create"]);
  }, { sessionId: () => sessionId });
});

test("follow-up retirement: replacement ask timeout keeps old retirement separate from new timer", { concurrency: false }, async () => {
  await withRetirementHarness(async ({ harness, planner, execute }) => {
    const { records, requests } = followupResponder(harness);
    const old = await execute({ action: "ask", to: planner.sessionId, message: "Old", timeoutMs: 50, followUp: boundedFollowup() });
    const id = old.details?.messageId as string;
    const result = await execute({ action: "ask", to: planner.sessionId, message: "New", supersedes: id, timeoutMs: 50, followUp: boundedFollowup() });
    assert.equal(result.details?.code, "E_ASK_TIMEOUT");
    assert.equal(result.details?.state, "UNKNOWN");
    assert.equal((result.details?.followUpRetirement as { result: FollowupResult }).result.state, "cancelled");
    assert.equal(records.get(result.details?.messageId as string)?.state, "pending");
    assert.equal(requests.filter(request => request.action === "cancel").length, 1);
  });
});

// Optional, explicit real-component gate: no automatic download and no discovery
// of an installed Schedule or private store. See the owner doc for git archive setup.
const scheduleSource = process.env.PI_INTERCOM_SCHEDULE_SOURCE;
async function fixedScheduleModules() {
  assert.ok(scheduleSource);
  const files = [...readdirSync(path.join(scheduleSource, "src"), { recursive: true }).filter(file => file.endsWith(".ts")).map(file => `src/${file}`), "package.json", "package-lock.json"].sort();
  const hash = createHash("sha256");
  for (const file of files) hash.update(`${file}\0`).update(readFileSync(path.join(scheduleSource, file)));
  assert.equal(hash.digest("hex"), "e2072cb18b75287e871853c3a6b1aacde6aa9038834d272cafa2cfdb92b18863", "Schedule src + package/lock must match 1db6896d744b0f2df6dd0adce84bf96553f82029");
  return {
    register: (await import(pathToFileURL(path.join(scheduleSource, "src/index.ts")).href)).default,
    CronStorage: (await import(pathToFileURL(path.join(scheduleSource, "src/storage.ts")).href)).CronStorage,
    CronScheduler: (await import(pathToFileURL(path.join(scheduleSource, "src/scheduler.ts")).href)).CronScheduler,
  };
}

for (const action of ["cancel", "send", "ask"] as const) test(`fixed Schedule retirement: accepted ${action} clears persisted timer and scheduler, not the new/foreign binding`, { concurrency: false, skip: !scheduleSource }, async t => {
  const { register, CronStorage, CronScheduler } = await fixedScheduleModules();
  const cwd = mkdtempSync(path.join(tmpdir(), "ic-schedule-"));
  let scheduler: InstanceType<typeof CronScheduler>;
  const start = CronScheduler.prototype.start;
  t.mock.method(CronScheduler.prototype, "start", function(this: InstanceType<typeof CronScheduler>) { scheduler = this; return start.call(this); });
  try {
    await withRetirementHarness(async ({ harness, planner, orchestrator, owner, questions, execute }) => {
      const storage = new CronStorage(cwd);
      const requests: FollowupScheduleRequest[] = [];
      harness.pi.events.on(FOLLOWUP_SCHEDULE_EVENT, payload => requests.push(payload as FollowupScheduleRequest));
      const old = await execute({ action: "ask", to: planner.sessionId, message: "Original business body must not repeat", timeoutMs: 50, followUp: { ...boundedFollowup(), afterMs: 1000 } });
      const id = old.details?.messageId as string;
      const oldJob = storage.getAllJobs().find((job: { followUp?: { messageId: string } }) => job.followUp?.messageId === id)!;
      assert.equal(oldJob.enabled, true);
      assert.ok(scheduler!.getNextRun(oldJob.id));
      const wrongPeer = await execute({ action: "send", to: orchestrator.sessionId, message: "Wrong", supersedes: id });
      assert.equal(wrongPeer.details?.code, "E_SUPERSEDE_TARGET");
      const foreign = { ...oldJob, id: "foreign-job", name: "foreign-job", session: "other-owner", followUp: { ...oldJob.followUp, ownerSessionId: "other-owner" } };
      storage.createFollowUp(foreign);
      const controller = new AbortController();
      const replacement = execute(action === "cancel" ? { action, messageId: id } : {
        action, to: planner.sessionId, message: "Replacement", supersedes: id,
        ...(action === "ask" ? { timeoutMs: 3000, followUp: boundedFollowup() } : {}),
      }, controller.signal);
      try {
        await waitForCondition(() => storage.getJob(oldJob.id)?.followUp?.state === "cancelled", "real stored retirement before new answer");
        assert.equal(scheduler!.getNextRun(oldJob.id), null);
        assert.equal(scheduler!.runtimeReadback().registered.pendingJobCount, 0);
        assert.equal(new CronStorage(cwd).getJob(oldJob.id).enabled, false, "fresh disk readback, not responder state");
        assert.equal(storage.getJob(foreign.id).enabled, true);
        assert.deepEqual(requests.filter(request => request.binding.messageId === id).map(request => request.action), ["create", "cancel", "get"]);
        if (action === "ask") {
          await waitForCondition(() => storage.getAllJobs().length === 3, "new timer persisted");
          const newJob = storage.getAllJobs().find((job: { followUp?: { messageId: string } }) => job.followUp?.messageId === questions[1]!.id);
          assert.equal(newJob.enabled, true);
          assert.ok(scheduler!.getNextRun(newJob.id));
          await planner.send(owner.id, { text: "PENDING new phase", replyTo: questions[1]!.id });
        }
        const result = await replacement;
        assert.notEqual(result.details?.error, true);
        assert.deepEqual(result.details?.followUpRetirement, { messageId: id, result: { ok: true, jobId: oldJob.id, state: "cancelled", enabled: false, pending: false, completion: "unknown" } });
        // Cross the real old timer deadline. A persistent row alone would not prove unscheduling.
        await new Promise(resolve => setTimeout(resolve, Math.max(0, Date.parse(oldJob.schedule) - Date.now()) + 100));
        assert.equal(questions.length, action === "cancel" ? 1 : 2);
        assert.equal(storage.getJob(oldJob.id).attemptCount ?? 0, 0);
      } finally { controller.abort(); await replacement; }
    }, { mode: "rpc" }, async harness => {
      harness.ctx.cwd = cwd;
      Object.assign(harness.ctx, { hasPendingMessages: () => false, ui: { setWidget() {} } });
      await register(harness.pi);
    });
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});

for (const point of ["queued", "dispatch-before-send", "after-send"] as const) test(`fixed Schedule retirement: ${point} cancellation never replays and dispatch stays UNKNOWN`, { concurrency: false, skip: !scheduleSource }, async t => {
  const { register, CronStorage, CronScheduler } = await fixedScheduleModules();
  const cwd = mkdtempSync(path.join(tmpdir(), "ic-race-"));
  let scheduler: InstanceType<typeof CronScheduler>;
  const start = CronScheduler.prototype.start;
  t.mock.method(CronScheduler.prototype, "start", function(this: InstanceType<typeof CronScheduler>) { scheduler = this; return start.call(this); });
  let idle = point !== "queued";
  let release = () => {};
  try {
    await withRetirementHarness(async ({ harness, planner, questions, execute }) => {
      const storage = new CronStorage(cwd);
      const old = await execute({ action: "ask", to: planner.sessionId, message: "Synthetic original business body", timeoutMs: 50, followUp: { ...boundedFollowup(), afterMs: 1000 } });
      const id = old.details?.messageId as string;
      const job = storage.getAllJobs()[0]!;
      let queryHeld = false;
      const gate = new Promise<void>(resolve => { release = resolve; });
      const getStatus = IntercomClient.prototype.getMessageStatus;
      if (point === "dispatch-before-send") t.mock.method(IntercomClient.prototype, "getMessageStatus", async function(this: InstanceType<typeof IntercomClient>, ...args: Parameters<typeof getStatus>) {
        if (args[0] === id) { queryHeld = true; await gate; }
        return getStatus.apply(this, args);
      });
      await waitForCondition(() => point === "queued" ? scheduler!.runtimeReadback().registered.pendingJobCount === 1 : point === "dispatch-before-send" ? queryHeld : questions.length === 2, `real ${point} barrier`);
      const result = await execute({ action: "cancel", messageId: id });
      release();
      assert.equal(result.details?.delivered, true);
      const expected = point === "queued" ? "cancelled" : "unknown";
      const retirement = (result.details?.followUpRetirement as { result: FollowupResult }).result;
      assert.equal(retirement.state, expected);
      assert.equal(retirement.ok, true, "disabled/not-pending readback is confirmed even when dispatch outcome stays UNKNOWN");
      assert.equal(retirement.enabled, false);
      assert.equal(retirement.pending, false);
      assert.equal(new CronStorage(cwd).getJob(job.id).followUp.state, expected);
      assert.equal(storage.getJob(job.id).enabled, false);
      assert.equal(scheduler!.getNextRun(job.id), null);
      assert.equal(scheduler!.runtimeReadback().registered.pendingJobCount, 0);
      idle = true;
      scheduler!.onAgentSettled();
      await new Promise(resolve => setTimeout(resolve, 100));
      scheduler!.stop(); scheduler!.start();
      await new Promise(resolve => setTimeout(resolve, 1100));
      assert.equal(questions.length, point === "after-send" ? 2 : 1, "no replay on idle drain or scheduler restart");
      if (point === "after-send") {
        assert.match(questions[1]!.content.text, /NOT a replay or new business authorization/);
        assert.doesNotMatch(questions[1]!.content.text, /Synthetic original business body/);
      }
      assert.equal(storage.getJob(job.id).followUp.state, expected);
      assert.equal(storage.getJob(job.id).attemptCount ?? 0, point === "queued" ? 0 : 1);
      assert.deepEqual(harness.userMessages, []);
    }, { mode: "rpc", isIdle: () => idle }, async harness => {
      harness.ctx.cwd = cwd;
      Object.assign(harness.ctx, { hasPendingMessages: () => false, ui: { setWidget() {} } });
      await register(harness.pi);
    });
  } finally { release(); rmSync(cwd, { recursive: true, force: true }); }
});

test("follow-up retirement: session switch during create preserves accepted cancel but never touches the next owner", { concurrency: false }, async () => {
  let sessionId = "create-owner";
  await withRetirementHarness(async ({ harness, planner, execute }) => {
    const requests: FollowupScheduleRequest[] = [];
    harness.pi.events.on(FOLLOWUP_SCHEDULE_EVENT, payload => {
      const request = payload as FollowupScheduleRequest;
      requests.push(request); request.claim();
    });
    const old = await execute({ action: "ask", to: planner.sessionId, message: "Old", timeoutMs: 50, followUp: boundedFollowup() });
    const cancel = execute({ action: "cancel", messageId: old.details?.messageId });
    await new Promise(resolve => setTimeout(resolve, 30));
    sessionId = "next-owner";
    await harness.emitLifecycle("session_start");
    requests[0]!.respond({ ok: true, state: "pending" });
    const result = await cancel;
    assert.equal(result.details?.delivered, true);
    assert.equal((result.details?.followUpRetirement as { result: FollowupResult }).result.state, "unknown");
    assert.deepEqual(requests.map(request => request.action), ["create"]);
  }, { sessionId: () => sessionId });
});

test("follow-up retirement: an in-flight due cannot cross a session runtime switch", { concurrency: false }, async t => {
  await withRetirementHarness(async ({ harness, planner, questions, execute }) => {
    const { requests } = followupResponder(harness);
    await execute({ action: "ask", to: planner.sessionId, message: "Old", timeoutMs: 50, followUp: boundedFollowup() });
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const getStatus = IntercomClient.prototype.getMessageStatus;
    t.mock.method(IntercomClient.prototype, "getMessageStatus", async function(this: InstanceType<typeof IntercomClient>, ...args: Parameters<typeof getStatus>) { await gate; return getStatus.apply(this, args); });
    let dueResult: unknown;
    let claimed = false;
    const due = { version: 1, binding: requests[0]!.binding, record: {}, jobId: "due", claimId: "claim", claim: () => { claimed = true; }, isCurrent: () => true, respond: (result: unknown) => { dueResult = result; } } as FollowupDueRequest;
    harness.pi.events.emit(FOLLOWUP_DUE_EVENT, { ...due, binding: { ...due.binding, ownerSessionId: "foreign-owner" } });
    assert.equal(claimed, false, "foreign owner due is not claimed or queried");
    assert.deepEqual(dueResult, { delivered: false, unknown: true, reason: "Follow-up belongs to an inactive owner or Intercom session" });
    dueResult = undefined;
    harness.pi.events.emit(FOLLOWUP_DUE_EVENT, due);
    try { await harness.emitLifecycle("session_start"); }
    finally { release(); }
    await waitForCondition(() => !!dueResult, "old due returns unknown");
    assert.equal((dueResult as { unknown: boolean }).unknown, true);
    assert.equal(questions.length, 1);
  });
});

test("follow-up due after runtime replacement does not adopt a stale local binding", { concurrency: false }, async t => {
  await withRetirementHarness(async ({ harness, planner, questions, execute }) => {
    const { requests } = followupResponder(harness);
    const old = await execute({ action: "ask", to: planner.sessionId, message: "Old", timeoutMs: 50, followUp: boundedFollowup() });
    const oldId = old.details?.messageId as string;
    const oldRequest = requests.find(request => request.action === "create" && request.binding.messageId === oldId)!;

    await harness.emitLifecycle("session_start");
    await waitForSessionByName(planner, "retirement-fixture");
    const send = t.mock.method(IntercomClient.prototype, "send");
    const status = t.mock.method(IntercomClient.prototype, "getMessageStatus");

    let dueResult: unknown;
    harness.pi.events.emit(FOLLOWUP_DUE_EVENT, {
      version: 1,
      binding: oldRequest.binding,
      record: { ...oldRequest.binding, ...oldRequest.options },
      jobId: "stale-runtime-due",
      claimId: "stale-runtime-claim",
      claim() {},
      isCurrent: () => true,
      respond: (result: unknown) => { dueResult = result; },
    } satisfies FollowupDueRequest);
    await waitForCondition(() => dueResult !== undefined, "stale runtime due settles");

    assert.deepEqual(dueResult, {
      delivered: false,
      unknown: true,
      reason: "Follow-up was cancelled, expired, or Intercom is disconnected before send",
    });
    assert.deepEqual(requests.map(request => request.action), ["create"], "stale due must not query or mutate Schedule");
    assert.deepEqual(questions.map(message => message.id), [oldId], "stale due must not send a reminder after runtime replacement");
    assert.equal(status.mock.callCount(), 0, "stale due must not query transport status");
    assert.equal(send.mock.callCount(), 0, "stale due must not send a reminder");
  });
});

test("follow-up due with a wrong peer binding settles before transport", { concurrency: false }, async t => {
  await withRetirementHarness(async ({ harness, planner, orchestrator, questions, execute }) => {
    const { requests } = followupResponder(harness);
    const old = await execute({ action: "ask", to: planner.sessionId, message: "Old", timeoutMs: 50, followUp: boundedFollowup() });
    const oldId = old.details?.messageId as string;
    const oldRequest = requests.find(request => request.action === "create" && request.binding.messageId === oldId)!;
    const send = t.mock.method(IntercomClient.prototype, "send");
    const status = t.mock.method(IntercomClient.prototype, "getMessageStatus");

    let dueResult: unknown;
    harness.pi.events.emit(FOLLOWUP_DUE_EVENT, {
      version: 1,
      binding: { ...oldRequest.binding, peerSessionId: orchestrator.sessionId! },
      record: { ...oldRequest.binding, ...oldRequest.options },
      jobId: "wrong-peer-due",
      claimId: "wrong-peer-claim",
      claim() {},
      isCurrent: () => true,
      respond: (result: unknown) => { dueResult = result; },
    } satisfies FollowupDueRequest);
    await waitForCondition(() => dueResult !== undefined, "wrong-peer due settles");

    assert.deepEqual(dueResult, {
      delivered: false,
      unknown: true,
      reason: "Follow-up was cancelled, expired, or Intercom is disconnected before send",
    });
    assert.deepEqual(questions.map(message => message.id), [oldId], "wrong-peer due must not send a reminder");
    assert.equal(status.mock.callCount(), 0, "wrong-peer due must not query transport status");
    assert.equal(send.mock.callCount(), 0, "wrong-peer due must not send a reminder");
  });
});

test("cancelled follow-up due settles before transport", { concurrency: false }, async t => {
  await withRetirementHarness(async ({ harness, planner, questions, execute }) => {
    const { requests } = followupResponder(harness);
    const old = await execute({ action: "ask", to: planner.sessionId, message: "Old", timeoutMs: 50, followUp: boundedFollowup() });
    const oldId = old.details?.messageId as string;
    const oldRequest = requests.find(request => request.action === "create" && request.binding.messageId === oldId)!;
    const send = t.mock.method(IntercomClient.prototype, "send");
    const status = t.mock.method(IntercomClient.prototype, "getMessageStatus");
    const cancelled = await execute({ action: "cancel", messageId: oldId });
    assert.equal(cancelled.details?.delivered, true);

    let dueResult: unknown;
    harness.pi.events.emit(FOLLOWUP_DUE_EVENT, {
      version: 1,
      binding: oldRequest.binding,
      record: { ...oldRequest.binding, ...oldRequest.options },
      jobId: "cancelled-due",
      claimId: "cancelled-claim",
      claim() {},
      isCurrent: () => true,
      respond: (result: unknown) => { dueResult = result; },
    } satisfies FollowupDueRequest);
    await waitForCondition(() => dueResult !== undefined, "cancelled due settles");

    assert.deepEqual(dueResult, {
      delivered: false,
      unknown: true,
      reason: "Follow-up was cancelled, expired, or Intercom is disconnected before send",
    });
    assert.deepEqual(questions.map(message => message.id), [oldId], "cancelled due must not send a reminder");
    assert.equal(status.mock.callCount(), 0, "cancelled due must not query transport status");
    assert.equal(send.mock.callCount(), 0, "cancelled due must not send a reminder");
  });
});

test("fixed Schedule retirement boundary: store lock failure retains the old retirement marker beyond 60 seconds", { concurrency: false, skip: !scheduleSource }, async t => {
  const { register, CronStorage, CronScheduler } = await fixedScheduleModules();
  const cwd = mkdtempSync(path.join(tmpdir(), "ic-store-"));
  let scheduler: InstanceType<typeof CronScheduler>;
  const start = CronScheduler.prototype.start;
  t.mock.method(CronScheduler.prototype, "start", function(this: InstanceType<typeof CronScheduler>) { scheduler = this; return start.call(this); });
  try {
    await withRetirementHarness(async ({ harness, planner, questions, execute }) => {
      const storage = new CronStorage(cwd);
      const old = await execute({ action: "ask", to: planner.sessionId, message: "Original", timeoutMs: 50, followUp: { ...boundedFollowup(), afterMs: 120_000 } });
      const job = storage.getAllJobs()[0]!;
      await execute({ action: "ask", to: planner.sessionId, message: "New request", timeoutMs: 50, followUp: { ...boundedFollowup(), afterMs: 240_000 } });
      const newJob = storage.getAllJobs()[1]!;
      const requests: FollowupScheduleRequest[] = [];
      harness.pi.events.on(FOLLOWUP_SCHEDULE_EVENT, payload => requests.push(payload as FollowupScheduleRequest));
      // Re-arm only this fixture's old timer under the controlled clock, leaving
      // storage and the new timer untouched. Stop its real timer before mocking.
      scheduler!.removeJob(job.id);
      const realSetTimeout = setTimeout;
      t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
      scheduler!.addJob(job);
      const lock = storage.getStorePath() + ".lock";
      writeFileSync(lock, "synthetic contention");
      try {
        const result = await execute({ action: "send", to: planner.sessionId, message: "Replacement", supersedes: old.details?.messageId });
        assert.equal(result.details?.delivered, true);
        const retirement = (result.details?.followUpRetirement as { result: FollowupResult }).result;
        assert.equal(retirement.ok, false);
        assert.equal(retirement.state, "pending");
        assert.equal(retirement.enabled, true);
        assert.equal(new CronStorage(cwd).getJob(job.id).enabled, true);
        assert.ok(scheduler!.getNextRun(job.id));
        assert.equal(questions.length, 3);
        rmSync(lock);
        const status = t.mock.method(IntercomClient.prototype, "getMessageStatus");
        t.mock.timers.tick(60_001);
        t.mock.timers.tick(Date.parse(job.schedule) - Date.now() + 1);
        await new Promise(resolve => realSetTimeout(resolve, 100));
        assert.equal(status.mock.callCount(), 0, "unconfirmed retirement marker must still suppress transport after 60 seconds");
        assert.equal(questions.length, 3, "no old reminder or business request replay");
        const retired = new CronStorage(cwd).getJob(job.id);
        assert.equal(retired.followUp.state, "unknown");
        assert.equal(retired.claim.phase, "settled");
        assert.equal(retired.claim.outcome, "unknown");
        assert.equal(retired.attemptCount, 1);
        assert.deepEqual(storage.getJob(newJob.id), newJob);
        assert.ok(scheduler!.getNextRun(newJob.id));
        assert.deepEqual(requests.map(request => request.action), ["cancel", "get"], "no retirement retry or polling");
      } finally {
        rmSync(lock, { force: true });
        t.mock.timers.reset();
      }
    }, { mode: "rpc" }, async harness => {
      harness.ctx.cwd = cwd;
      Object.assign(harness.ctx, { hasPendingMessages: () => false, ui: { setWidget() {} } });
      await register(harness.pi);
    });
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});

test("fixed Schedule retirement: synthetic clock and exact binding keep dispatched state UNKNOWN without rearming", { concurrency: false, skip: !scheduleSource }, async t => {
  const { register, CronStorage } = await fixedScheduleModules();
  const cwd = mkdtempSync(path.join(tmpdir(), "ic-clock-"));
  const harness = createExtensionHarness("schedule-clock", { mode: "rpc", sessionId: "clock-owner", ui: { setWidget() {} } });
  harness.ctx.cwd = cwd;
  Object.assign(harness.ctx, { hasPendingMessages: () => false });
  await register(harness.pi);
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const storage = new CronStorage(cwd);
  const binding = { ownerSessionId: "clock-owner", intercomSessionId: "clock-intercom", peerSessionId: "clock-peer", messageId: "clock-message" };
  const expiry = new Date(Date.now() + 300_000).toISOString();
  const options = { requestId: "clock-request", goal: "synthetic reference", phase: "clock-phase", intervalMs: 1000, maxRuns: 1, expiresAt: expiry, deadlineAt: expiry };
  const due: FollowupDueRequest[] = [];
  harness.pi.events.on(FOLLOWUP_DUE_EVENT, payload => { due.push(payload as FollowupDueRequest); });
  try {
    await harness.emitLifecycle("session_start");
    const created = await requestFollowup(harness.pi as never, "create", binding, options);
    assert.equal(created.ok, true);
    for (const mismatch of [{ peerSessionId: "wrong-peer" }, { messageId: "wrong-id" }, { ownerSessionId: "wrong-owner" }, { intercomSessionId: "wrong-intercom" }]) {
      assert.equal((await requestFollowup(harness.pi as never, "cancel", { ...binding, ...mismatch })).ok, false);
      assert.equal(storage.findFollowUp(binding).enabled, true);
    }
    t.mock.timers.tick(999);
    assert.equal(due.length, 0);
    t.mock.timers.tick(1);
    assert.equal(due.length, 1);
    assert.equal(due[0]!.isCurrent(), true);
    assert.equal((await requestFollowup(harness.pi as never, "cancel", binding)).state, "unknown");
    const readback = await requestFollowup(harness.pi as never, "get", binding);
    assert.equal(readback.state, "unknown");
    assert.equal(readback.enabled, false);
    assert.equal(due[0]!.isCurrent(), false);
    t.mock.timers.tick(120_000);
    assert.equal(due.length, 1);
    assert.equal(new CronStorage(cwd).findFollowUp(binding).followUp.state, "unknown");
    assert.deepEqual(harness.userMessages, []);
  } finally {
    await harness.emitLifecycle("session_shutdown");
    rmSync(cwd, { recursive: true, force: true });
  }
});

for (const [label, readback] of [
  ["enabled", { ok: true, state: "pending", enabled: true, pending: true }],
  ["missing disabled", { ok: true, state: "cancelled", pending: false }],
  ["pending state", { ok: true, state: "pending", enabled: false, pending: false }],
  ["pending flag", { ok: true, state: "cancelled", enabled: false, pending: true }],
  ["missing pending", { ok: true, state: "cancelled", enabled: false }],
] as Array<[string, FollowupResult]>) test(`retirement boundary: ${label} readback cannot confirm retirement after cancel acknowledgement`, { concurrency: false }, async () => {
  await withRetirementHarness(async ({ harness, planner, execute }) => {
    const responder = followupResponder(harness);
    const old = await execute({ action: "ask", to: planner.sessionId, message: "Old", timeoutMs: 50, followUp: boundedFollowup() });
    responder.off();
    harness.pi.events.on(FOLLOWUP_SCHEDULE_EVENT, payload => {
      const request = payload as FollowupScheduleRequest;
      request.claim();
      request.respond(request.action === "cancel" ? { ok: true, state: "cancelled", enabled: false, pending: false } : readback);
    });
    const result = await execute({ action: "cancel", messageId: old.details?.messageId });
    assert.equal(result.details?.delivered, true);
    assert.notEqual(result.details?.error, true);
    const retirement = (result.details?.followUpRetirement as { result: FollowupResult }).result;
    assert.deepEqual({ state: retirement.state, enabled: retirement.enabled, pending: retirement.pending }, { state: readback.state, enabled: readback.enabled, pending: readback.pending }, "preserve actual readback, not the cancel acknowledgement");
    assert.equal(retirement.ok, false);
    assert.equal(retirement.completion, "unknown");
    assert.match(retirement.reason!, /retirement not confirmed/i);
  });
});

test("retirement boundary: confirmed inactive readback keeps the existing bounded marker cleanup", { concurrency: false }, async t => {
  await withRetirementHarness(async ({ harness, planner, execute }) => {
    const { requests } = followupResponder(harness);
    const old = await execute({ action: "ask", to: planner.sessionId, message: "Old", timeoutMs: 50, followUp: boundedFollowup() });
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
    try {
      const cancelled = await execute({ action: "cancel", messageId: old.details?.messageId });
      assert.equal((cancelled.details?.followUpRetirement as { result: FollowupResult }).result.ok, true);
      t.mock.timers.tick(60_001);
      const again = await execute({ action: "cancel", messageId: old.details?.messageId });
      assert.equal(again.details?.delivered, true);
      assert.match((again.details?.followUpRetirement as { result: FollowupResult }).result.reason!, /No exact local.*unchecked/);
      assert.deepEqual(requests.map(request => request.action), ["create", "cancel", "get"], "cleaned bindings are not rediscovered or queried");
    } finally { t.mock.timers.reset(); }
  });
});

test("retirement boundary: delayed superseding send retirement does not delay sent history or inbound ask dismissal", { concurrency: false }, async () => {
  await withRetirementHarness(async ({ harness, planner, owner, questions, execute }) => {
    const responder = followupResponder(harness);
    const old = await execute({ action: "ask", to: planner.sessionId, message: "Old", timeoutMs: 50, followUp: boundedFollowup() });
    responder.off();
    let cancel!: FollowupScheduleRequest;
    harness.pi.events.on(FOLLOWUP_SCHEDULE_EVENT, payload => {
      const request = payload as FollowupScheduleRequest;
      request.claim();
      if (request.action === "cancel") cancel = request;
      else request.respond({ ok: true, state: "cancelled", enabled: false, pending: false, completion: "unknown" });
    });
    // Close the original broker reply edge first: simultaneous reciprocal asks
    // are intentionally refused. Its delayed retirement still owns this binding.
    assert.equal((await planner.send(owner.id, { replyTo: old.details?.messageId as string, text: "PENDING original" })).delivered, true);
    assert.equal((await planner.send(owner.id, { messageId: "inbound-for-superseding-send", expectsReply: true, text: "Can you answer while replacing the old request?" })).delivered, true);
    await waitForCondition(() => harness.sentMessages.some(entry => (entry.message.details as { message?: Message })?.message?.id === "inbound-for-superseding-send"), "inbound ask");
    let settled = false;
    const sending = execute({ action: "send", to: planner.sessionId, message: "Replacement and answer", supersedes: old.details?.messageId });
    void sending.then(() => { settled = true; });
    try {
      await waitForCondition(() => !!cancel, "delayed cancel response");
      assert.equal(settled, false);
      await waitForCondition(() => questions.length === 2, "broker accepted the replacement");
      await waitForCondition(() => harness.entries.some(entry => entry.type === "intercom_sent" && (entry.data as { messageId?: string }).messageId === questions[1]!.id), "sent history before optional retirement readback");
      const pending = await execute({ action: "pending" });
      assert.equal(pending.content[0]!.text, "No unresolved inbound asks.");
    } finally {
      cancel?.respond({ ok: true, state: "cancelled", enabled: false, pending: false, completion: "unknown" });
      await sending;
    }
    const result = await sending;
    assert.equal(result.details?.delivered, true);
    assert.equal((result.details?.followUpRetirement as { result: FollowupResult }).result.ok, true);
    assert.equal(questions.length, 2);
  });
});

for (const mismatch of ["foreign owner", "stale Intercom session"] as const) test(`fixed Schedule retirement boundary: ${mismatch} due settles its original claim UNKNOWN without transport`, { concurrency: false, skip: !scheduleSource }, async t => {
  const { register, CronStorage, CronScheduler } = await fixedScheduleModules();
  const cwd = mkdtempSync(path.join(tmpdir(), "ic-foreign-"));
  const schedulers: InstanceType<typeof CronScheduler>[] = [];
  const start = CronScheduler.prototype.start;
  t.mock.method(CronScheduler.prototype, "start", function(this: InstanceType<typeof CronScheduler>) { schedulers.push(this); return start.call(this); });
  try {
    await withRetirementHarness(async ({ harness, planner, owner, questions, execute }) => {
      const currentStorage = new CronStorage(cwd);
      const current = await execute({ action: "ask", to: planner.sessionId, message: "Current owner's request", timeoutMs: 50, followUp: boundedFollowup() });
      const currentJob = currentStorage.getAllJobs()[0]!;
      assert.equal(currentJob.followUp.messageId, current.details?.messageId);
      let foreignHarness: ReturnType<typeof createExtensionHarness> | undefined;
      t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
      try {
        const oldOwner = mismatch === "foreign owner" ? "foreign-schedule-owner" : harness.ctx.sessionManager.getSessionId();
        const oldCwd = mismatch === "foreign owner" ? path.join(cwd, "foreign") : cwd;
        if (mismatch === "foreign owner") {
          foreignHarness = createExtensionHarness("foreign-schedule", { mode: "rpc", sessionId: oldOwner, ui: { setWidget() {} } });
          foreignHarness.pi.events = harness.pi.events;
          foreignHarness.ctx.cwd = oldCwd;
          Object.assign(foreignHarness.ctx, { hasPendingMessages: () => false });
          await register(foreignHarness.pi);
          await foreignHarness.emitLifecycle("session_start");
        }
        const oldStorage = new CronStorage(oldCwd);
        const binding = { ownerSessionId: oldOwner, intercomSessionId: mismatch === "foreign owner" ? owner.id : "stale-intercom-id", peerSessionId: planner.sessionId!, messageId: "old-due-request" };
        const expiry = new Date(Date.now() + 300_000).toISOString();
        const created = await requestFollowup(harness.pi as never, "create", binding, { requestId: "old-due", goal: "synthetic reference", phase: "old-phase", intervalMs: 1000, maxRuns: 1, expiresAt: expiry, deadlineAt: expiry });
        assert.equal(created.ok, true);
        const send = t.mock.method(IntercomClient.prototype, "send", async () => { throw new Error("foreign due must not send"); });
        const status = t.mock.method(IntercomClient.prototype, "getMessageStatus", async () => { throw new Error("foreign due must not query transport"); });
        t.mock.timers.tick(1000);
        const stored = new CronStorage(oldCwd).findFollowUp(binding);
        assert.equal(stored.followUp.state, "unknown");
        assert.equal(stored.followUp.unknownReason, "Follow-up belongs to an inactive owner or Intercom session");
        assert.equal(stored.claim.phase, "settled", "respond to the original Schedule callback rather than waiting for its deadline");
        assert.equal(stored.claim.outcome, "unknown");
        assert.equal(stored.claim.sessionId, oldOwner);
        assert.equal(schedulers.at(-1)!.runtimeReadback().registered.legacyDurableBusy, false);
        assert.equal(send.mock.callCount(), 0);
        assert.equal(status.mock.callCount(), 0);
        assert.deepEqual(currentStorage.getJob(currentJob.id), currentJob, "new owner's timer is not changed or adopted");
        assert.ok(schedulers[0]!.getNextRun(currentJob.id));
        t.mock.timers.tick(2000);
        assert.equal(oldStorage.findFollowUp(binding).attemptCount, 1);
        assert.equal(questions.length, 1);
      } finally {
        await foreignHarness?.emitLifecycle("session_shutdown");
        t.mock.timers.reset();
      }
    }, { mode: "rpc" }, async harness => {
      harness.ctx.cwd = cwd;
      Object.assign(harness.ctx, { hasPendingMessages: () => false, ui: { setWidget() {} } });
      await register(harness.pi);
    });
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});

for (const disposition of ["retained", "cancelled", "superseded"] as const) test(`a ${disposition} old ask's late reply cannot settle the current waiter or its follow-up`, { concurrency: false }, async () => {
  await withIntercomConfig({ inboundTrigger: "replies" }, async () => {
    const { planner, cleanup } = await setupClients();
    const { default: register } = await import("./index.ts");
    const harness = createExtensionHarness("lifecycle-owner");
    const requests: FollowupScheduleRequest[] = [];
    const observations: FollowupObservation[] = [];
    const questions: Message[] = [];
    const controller = new AbortController();
    let currentResult: Promise<CapturedToolResult> | undefined;
    // Only the existing process-local schedule seam is substituted. Both asks,
    // controls, status queries and replies go through the real synthetic broker.
    harness.pi.events.on(FOLLOWUP_SCHEDULE_EVENT, payload => {
      const request = payload as FollowupScheduleRequest;
      requests.push(request);
      request.claim();
      request.respond({ ok: true, state: request.action === "cancel" ? "cancelled" : "pending", completion: "unknown" });
    });
    harness.pi.events.on(FOLLOWUP_OBSERVED_EVENT, payload => observations.push(payload as FollowupObservation));
    planner.on("message", (_from, message) => questions.push(message));
    try {
      register(harness.pi as never);
      await harness.emitLifecycle("session_start");
      const owner = await waitForSessionByName(planner, "lifecycle-owner");
      const tool = harness.tools.find(tool => tool.name === "intercom")!;
      const followUp = { afterMs: 60_000, expiresAt: new Date(Date.now() + 300_000).toISOString(), goal: "synthetic decision", phase: "old-phase" };
      const timedOut = await tool.execute("old-phase", { action: "ask", to: planner.sessionId, message: "Original question", timeoutMs: 100, followUp }, controller.signal, undefined, harness.ctx);
      assert.equal(timedOut.details?.code, "E_ASK_TIMEOUT");
      const oldId = timedOut.details?.messageId as string;
      assert.equal(questions[0]?.id, oldId);
      if (disposition === "cancelled") {
        const cancel = await tool.execute("cancel-old", { action: "cancel", messageId: oldId }, controller.signal, undefined, harness.ctx);
        assert.equal(cancel.details?.delivered, true);
      }
      let currentSettled = false;
      currentResult = tool.execute("current-phase", {
        action: "ask", to: planner.sessionId, message: "Current question", timeoutMs: 3000,
        followUp: { ...followUp, phase: "current-phase" },
        ...(disposition === "superseded" ? { supersedes: oldId } : {}),
      }, controller.signal, undefined, harness.ctx);
      void currentResult.then(() => { currentSettled = true; });
      await waitForCondition(() => requests.filter(request => request.action === "create").length === 2, "both exact follow-up bindings");
      const currentId = questions[1]!.id;
      const lateReply = { messageId: "old-phase-reply", text: "Part A only; not full approval.", replyTo: oldId, wake: false };
      const late = await planner.send(owner.id, lateReply);
      assert.equal(late.delivered, true);
      assert.equal(late.demoted, disposition === "retained" ? undefined : "late_reply");
      await waitForCondition(() => harness.sentMessages.length === 1, "old answer evidence injection");
      const inbound = harness.sentMessages[0]!.message.details as { message: Message };
      assert.equal(inbound.message.replyTo, disposition === "retained" ? oldId : undefined);
      assert.equal(inbound.message.lateReplyTo, disposition === "retained" ? undefined : oldId);
      assert.equal(inbound.message.content.text, lateReply.text);
      assert.equal(currentSettled, false, "an old response must not settle a newer ask");
      assert.equal(requests.filter(request => request.action === "cancel" && request.binding.messageId === currentId).length, 0);
      assert.equal(observations.filter(event => event.kind === "reply").length, disposition === "retained" ? 1 : 0);
      if (disposition === "retained") assert.equal(requests.filter(request => request.action === "cancel" && request.binding.messageId === oldId).length, 1);
      const wakes = nativeWakeCount(harness);
      if (disposition !== "retained") assert.equal(wakes, 0, "a demoted quiet reply does not gain actionable reply intent");

      assert.equal((await planner.send(owner.id, lateReply)).demoted, late.demoted);
      assert.equal(harness.sentMessages.length, 1, "same reply id is not injected twice");
      assert.equal(nativeWakeCount(harness), wakes, "replay cannot add a second wake");
      assert.equal(observations.filter(event => event.kind === "reply").length, disposition === "retained" ? 1 : 0);
      const partialText = "Part B remains pending; only part A is confirmed.";
      assert.equal((await planner.send(owner.id, { text: partialText, replyTo: currentId })).delivered, true);
      const result = await currentResult;
      assert.notEqual(result.details?.error, true);
      assert.match(result.content[0]!.text, /Part B remains pending; only part A is confirmed\./);
      assert.equal((result.details?.followUp as { completion?: string }).completion, "unknown");
      assert.equal(requests.filter(request => request.action === "cancel" && request.binding.messageId === currentId).length, 1);
      const status = await tool.execute("current-status", { action: "status", messageId: currentId }, controller.signal, undefined, harness.ctx);
      assert.equal(status.details?.completion, "unknown");
      assert.deepEqual(questions.map(message => message.id), [oldId, currentId], "no business action or reminder is replayed by Intercom");
    } finally {
      controller.abort();
      await currentResult;
      await harness.emitLifecycle("session_shutdown");
      await cleanup();
    }
  });
});

test("a late reply is labelled in the asker's inbound message metadata", { concurrency: false }, async () => {
  const { planner, cleanup } = await setupClients();
  const { default: piIntercomExtension } = await import("./index.ts");
  const harness = createExtensionHarness("late-asker");

  try {
    piIntercomExtension(harness.pi as never);
    await harness.emitLifecycle("session_start");
    const intercomTool = harness.tools.find((tool) => tool.name === "intercom")!;
    const askReceived = once(planner, "message") as Promise<[SessionInfo, Message]>;
    const controller = new AbortController();
    const askResult = intercomTool.execute("late-ask", { action: "ask", to: "planner", message: "Question?" }, controller.signal, undefined, harness.ctx);
    const [asker, askMessage] = await askReceived;
    controller.abort();
    await askResult;
    await planner.listSessions();

    assert.equal((await planner.send(asker.id, { messageId: "late-answer", text: "Answer.", replyTo: askMessage.id })).demoted, "late_reply");
    await waitForCondition(() => harness.sentMessages.some((entry) => entry.message.content?.includes(`late reply to ${askMessage.id}`)), "late reply label");
  } finally {
    await harness.emitLifecycle("session_shutdown");
    await cleanup();
  }
});

test("file attachments pinned on send are tagged when they changed on disk before receipt", { concurrency: false }, async () => {
  const { planner, cleanup } = await setupClients();
  const { default: piIntercomExtension } = await import("./index.ts");
  const sender = createExtensionHarness("pin-sender", { sessionId: "pin-sender-session" });
  const receiver = createExtensionHarness("pin-receiver", { sessionId: "pin-receiver-session" });
  const dir = mkdtempSync(path.join(tmpdir(), "pi-intercom-pin-"));
  const files = { kept: path.join(dir, "kept.txt"), edited: path.join(dir, "edited.txt"), removed: path.join(dir, "removed.txt") };
  for (const file of Object.values(files)) writeFileSync(file, "original");

  try {
    piIntercomExtension(sender.pi as never);
    piIntercomExtension(receiver.pi as never);
    await sender.emitLifecycle("session_start");
    await receiver.emitLifecycle("session_start");
    const receiverSession = await waitForSessionByName(planner, "pin-receiver");

    const received = new Promise<Message>((resolve) => planner.on("message", (_from: SessionInfo, message: Message) => resolve(message)));
    const intercomTool = sender.tools.find((tool) => tool.name === "intercom")!;
    const result = await intercomTool.execute("pin-send", {
      action: "send",
      to: "planner",
      message: "Files attached.",
      attachments: [
        ...Object.values(files).map((file) => ({ type: "file" as const, name: file, content: "original" })),
        { type: "file" as const, name: "relative.txt", content: "original" },
      ],
    }, new AbortController().signal, undefined, sender.ctx);
    assert.equal(result.details?.delivered, true);
    const attachments = (await received).content.attachments!;
    assert.deepEqual(attachments.map((attachment) => attachment.sha256 !== undefined), [true, true, true, false]);

    writeFileSync(files.edited, "edited");
    rmSync(files.removed);
    assert.equal((await planner.send(receiverSession.id, { text: "Forwarded.", attachments })).delivered, true);
    await waitForCondition(() => receiver.sentMessages.length > 0, "receiver injection");
    const content = receiver.sentMessages[0]!.message.content!;
    assert.match(content, new RegExp(`Attachment: ${files.kept}\n`));
    assert.match(content, new RegExp(`Attachment: ${files.edited} \\(changed on disk since it was sent\\)\n`));
    assert.match(content, new RegExp(`Attachment: ${files.removed} \\(no longer on disk\\)\n`));
    assert.match(content, /Attachment: relative\.txt\n/);
  } finally {
    await sender.emitLifecycle("session_shutdown");
    await receiver.emitLifecycle("session_shutdown");
    await cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("intercom reply sends attachments", { concurrency: false }, async () => {
  const { planner, cleanup } = await setupClients();
  const { default: piIntercomExtension } = await import("./index.ts");
  const harness = createExtensionHarness("reply-attachment-worker");

  try {
    piIntercomExtension(harness.pi as never);
    await harness.emitLifecycle("session_start");
    const worker = await waitForSessionByName(planner, "reply-attachment-worker");

    const askId = "reply-attachment-ask";
    assert.equal((await planner.send(worker.id, { messageId: askId, text: "Send details?", expectsReply: true })).delivered, true);
    await new Promise((resolve) => setTimeout(resolve, 50));

    const intercomTool = harness.tools.find((tool) => tool.name === "intercom")!;
    const attachments = [{ type: "snippet" as const, name: "details.md", content: "attached details", language: "md" }];
    const replyReceived = waitForReply(planner, askId);
    const result = await intercomTool.execute("reply-with-attachment", {
      action: "reply",
      message: "Here are details.",
      attachments,
    }, new AbortController().signal, undefined, harness.ctx);

    assert.equal(result.details?.delivered, true);
    const reply = await replyReceived;
    assert.equal(reply.message.content.text, "Here are details.");
    assert.deepEqual(reply.message.content.attachments, attachments);

    const sentEntry = harness.entries.find((entry) => entry.type === "intercom_sent");
    assert.deepEqual((sentEntry?.data as { message?: { attachments?: unknown } }).message?.attachments, attachments);
  } finally {
    await harness.emitLifecycle("session_shutdown");
    await cleanup();
  }
});

test("intercom send refuses a different target during an active inbound ask turn", { concurrency: false }, async () => {
  const { planner, orchestrator, cleanup } = await setupClients();
  const { default: piIntercomExtension } = await import("./index.ts");
  const harness = createExtensionHarness("cwd-reply-worker");

  try {
    piIntercomExtension(harness.pi as never);
    await harness.emitLifecycle("session_start");
    const worker = await waitForSessionByName(planner, "cwd-reply-worker");

    assert.equal((await planner.send(worker.id, {
      messageId: "cwd-hierarchy-ask",
      text: "Please answer me, not the repo-root session.",
      expectsReply: true,
    })).delivered, true);
    const deadline = Date.now() + 1000;
    while (harness.sentMessages.length === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    await harness.emitLifecycle("turn_start");

    const intercomTool = harness.tools.find((tool) => tool.name === "intercom")!;
    const result = await intercomTool.execute("misdirected-send", {
      action: "send",
      to: "orchestrator",
      message: "This was meant as the ask answer.",
    }, new AbortController().signal, undefined, harness.ctx);

    assert.equal(result.details?.error, true);
    assert.equal(result.details?.replyTo, "cwd-hierarchy-ask");
    assert.match(result.content[0]?.text ?? "", /action: "reply", replyTo: "cwd-hierarchy-ask"/);
    assert.match(result.content[0]?.text ?? "", /Refusing non-reply send to "orchestrator"/);
  } finally {
    await harness.emitLifecycle("session_shutdown");
    await cleanup();
  }
});

test("intercom reply targets one of multiple pending asks by short session ID", { concurrency: false }, async () => {
  const { planner, orchestrator, cleanup } = await setupClients();
  const { default: piIntercomExtension } = await import("./index.ts");
  const harness = createExtensionHarness("reply-short-id-worker");

  try {
    piIntercomExtension(harness.pi as never);
    await harness.emitLifecycle("session_start");
    const worker = await waitForSessionByName(planner, "reply-short-id-worker");

    assert.equal((await planner.send(worker.id, { messageId: "reply-short-id-1", text: "First?", expectsReply: true })).delivered, true);
    assert.equal((await orchestrator.send(worker.id, { messageId: "reply-short-id-2", text: "Second?", expectsReply: true })).delivered, true);
    await new Promise((resolve) => setTimeout(resolve, 50));

    const intercomTool = harness.tools.find((tool) => tool.name === "intercom")!;
    const replyReceived = waitForReply(planner, "reply-short-id-1");
    const result = await intercomTool.execute("reply-short-id", {
      action: "reply",
      to: planner.sessionId!.slice(0, 8),
      message: "First answer.",
    }, new AbortController().signal, undefined, harness.ctx);
    assert.equal(result.details?.delivered, true);
    assert.equal((await replyReceived).message.content.text, "First answer.");

    const pending = await intercomTool.execute("pending-after-short-id", { action: "pending" }, new AbortController().signal, undefined, harness.ctx);
    assert.doesNotMatch(pending.content[0]?.text ?? "", /reply-short-id-1/);
    assert.match(pending.content[0]?.text ?? "", /reply-short-id-2/);
  } finally {
    await harness.emitLifecycle("session_shutdown");
    await cleanup();
  }
});

test("a short-ID reply unblocks the original ask when another ask is pending", { concurrency: false }, async () => {
  const { planner, orchestrator, cleanup } = await setupClients();
  const { default: piIntercomExtension } = await import("./index.ts");
  const askerHarness = createExtensionHarness("short-id-asker", { sessionId: "asker123-session" });
  const replierHarness = createExtensionHarness("short-id-replier", { sessionId: "replier-session" });

  try {
    piIntercomExtension(askerHarness.pi as never);
    piIntercomExtension(replierHarness.pi as never);
    await askerHarness.emitLifecycle("session_start");
    await replierHarness.emitLifecycle("session_start");
    const asker = await waitForSessionByName(planner, "short-id-asker");
    const replier = await waitForSessionByName(planner, "short-id-replier");
    const askerTool = askerHarness.tools.find((tool) => tool.name === "intercom")!;
    const replierTool = replierHarness.tools.find((tool) => tool.name === "intercom")!;

    const originalAsk = askerTool.execute("ask-for-work", {
      action: "ask",
      to: replier.id,
      message: "Is any work pending?",
    }, new AbortController().signal, undefined, askerHarness.ctx);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal((await orchestrator.send(replier.id, {
      messageId: "another-pending-ask",
      text: "A separate pending question",
      expectsReply: true,
    })).delivered, true);
    await new Promise((resolve) => setTimeout(resolve, 50));

    const reply = await replierTool.execute("reply-to-work-ask", {
      action: "reply",
      to: asker.id.slice(0, 8),
      message: "No work is pending.",
    }, new AbortController().signal, undefined, replierHarness.ctx);
    assert.equal(reply.details?.delivered, true, reply.content.map((part) => part.text).join("\n"));

    const result = await originalAsk;
    assert.doesNotMatch(result.content[0]?.text ?? "", /No reply from/);
    assert.match(result.content[0]?.text ?? "", /No work is pending/);

    const pending = await replierTool.execute("remaining-pending", { action: "pending" }, new AbortController().signal, undefined, replierHarness.ctx);
    assert.match(pending.content[0]?.text ?? "", /another-pending-ask/);
  } finally {
    await askerHarness.emitLifecycle("session_shutdown");
    await replierHarness.emitLifecycle("session_shutdown");
    await cleanup();
  }
});

test("broker queues replies to recently disconnected named senders", { concurrency: false }, async () => {
  const { planner, orchestrator, cleanup } = await setupClients();
  const replacement = new IntercomClient();

  try {
    const originalPlannerId = planner.sessionId!;
    const receivedAsk = once(orchestrator, "message") as Promise<[SessionInfo, Message]>;
    assert.equal((await planner.send(orchestrator.sessionId!, { messageId: "ephemeral-cli-ask", text: "Can you answer later?", expectsReply: true })).delivered, true);
    await receivedAsk;
    await planner.disconnect();

    const queuedReply = once(replacement, "message") as Promise<[SessionInfo, Message]>;
    const reply = await orchestrator.send(originalPlannerId, {
      messageId: "queued-reply-to-ephemeral",
      text: "Queued answer.",
      replyTo: "ephemeral-cli-ask",
    });
    assert.equal(reply.delivered, true);

    await replacement.connect({
      name: "planner",
      cwd: repoDir,
      model: "test-model",
      pid: process.pid,
      startedAt: Date.now(),
      lastActivity: Date.now(),
    });
    const [from, message] = await queuedReply;
    assert.equal(from.id, orchestrator.sessionId);
    assert.equal(message.id, "queued-reply-to-ephemeral");
    assert.equal(message.replyTo, "ephemeral-cli-ask");
    assert.equal(message.content.text, "Queued answer.");
    assert.equal(typeof message.brokerReceivedAt, "number");
    assert.equal(typeof message.brokerDeliveredAt, "number");
  } finally {
    await replacement.disconnect().catch(() => undefined);
    await cleanup();
  }
});

test("broker queues a send to a disconnected exact ID instead of a live same name or ID prefix", { concurrency: false }, async () => {
  const { orchestrator, cleanup } = await setupClients();
  const offline = new IntercomClient();
  const live = new IntercomClient();
  const reconnected = new IntercomClient();

  try {
    await offline.connect({ name: "offline-agent", cwd: repoDir, model: "test-model", pid: process.pid, startedAt: Date.now(), lastActivity: Date.now() }, "worker");
    const left = once(orchestrator, "session_left");
    await offline.disconnect();
    await left;
    const liveMessages: Message[] = [];
    live.on("message", (_from: SessionInfo, message: Message) => liveMessages.push(message));
    await live.connect({ name: "worker", cwd: repoDir, model: "test-model", pid: process.pid, startedAt: Date.now(), lastActivity: Date.now() }, "worker-2");

    const result = await orchestrator.send("worker", { messageId: "exact-offline-id", text: "for the offline worker" });
    assert.equal(result.delivery, "queued");

    const queued = once(reconnected, "message") as Promise<[SessionInfo, Message]>;
    await reconnected.connect({ name: "offline-agent", cwd: repoDir, model: "test-model", pid: process.pid, startedAt: Date.now(), lastActivity: Date.now() }, "worker");
    const [, message] = await queued;
    assert.equal(message.id, "exact-offline-id");
    assert.deepEqual(liveMessages, []);
  } finally {
    await reconnected.disconnect().catch(() => undefined);
    await live.disconnect().catch(() => undefined);
    await cleanup();
  }
});

test("broker rejects blocking asks to disconnected targets", { concurrency: false }, async () => {
  const { planner, orchestrator, cleanup } = await setupClients();

  try {
    const disconnectedId = planner.sessionId!;
    await planner.disconnect();
    const result = await orchestrator.send(disconnectedId, {
      messageId: "offline-broker-ask",
      text: "Do not queue this blocking request.",
      expectsReply: true,
    });
    assert.equal(result.delivered, false);
    assert.match(result.reason ?? "", /not currently connected/);
    assert.match(result.reason ?? "", /not queued/);
  } finally {
    await cleanup();
  }
});

test("broker never remaps a disconnected mailbox back to the sending session", { concurrency: false }, async () => {
  const { planner, orchestrator, cleanup } = await setupClients();
  const sender = new IntercomClient();
  const replacement = new IntercomClient();

  try {
    const disconnectedId = planner.sessionId!;
    await planner.disconnect();
    await sender.connect({
      name: "planner",
      cwd: repoDir,
      model: "test-model",
      pid: process.pid,
      startedAt: Date.now(),
      lastActivity: Date.now(),
    });
    const senderId = sender.sessionId!;

    const selfDeliveries: Message[] = [];
    sender.on("message", (_from: SessionInfo, message: Message) => selfDeliveries.push(message));
    const result = await sender.send(disconnectedId, {
      messageId: "no-self-mailbox-remap",
      text: "Queue this for the disconnected session.",
    });
    assert.equal(result.delivered, true);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(selfDeliveries, []);

    await sender.disconnect();
    await sender.connect({
      name: "planner",
      cwd: repoDir,
      model: "test-model",
      pid: process.pid,
      startedAt: Date.now(),
      lastActivity: Date.now(),
    }, senderId);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(selfDeliveries, []);

    const queuedMessage = once(replacement, "message") as Promise<[SessionInfo, Message]>;
    await replacement.connect({
      name: "planner",
      cwd: repoDir,
      model: "test-model",
      pid: process.pid,
      startedAt: Date.now(),
      lastActivity: Date.now(),
    }, disconnectedId);
    const [, message] = await queuedMessage;
    assert.equal(message.id, "no-self-mailbox-remap");
  } finally {
    await sender.disconnect().catch(() => undefined);
    await replacement.disconnect().catch(() => undefined);
    await cleanup();
  }
});

test("broker does not treat runtime fallback aliases as reconnect identities", { concurrency: false }, async () => {
  const { orchestrator, cleanup } = await setupClients();
  const original = new IntercomClient();
  const unrelated = new IntercomClient();
  const replacement = new IntercomClient();
  const fallbackAlias = "subagent-chat-019fe418-248e-7447";
  const originalId = "runtime-fallback-original";

  try {
    await original.connect({
      name: fallbackAlias,
      runtimeFallbackAlias: true,
      cwd: repoDir,
      model: "test-model",
      pid: process.pid,
      startedAt: Date.now(),
      lastActivity: Date.now(),
    }, originalId);
    await original.disconnect();

    const unrelatedDeliveries: Message[] = [];
    unrelated.on("message", (_from: SessionInfo, message: Message) => unrelatedDeliveries.push(message));
    await unrelated.connect({
      name: fallbackAlias,
      runtimeFallbackAlias: true,
      cwd: repoDir,
      model: "test-model",
      pid: process.pid,
      startedAt: Date.now(),
      lastActivity: Date.now(),
    });

    assert.equal((await orchestrator.send(originalId, {
      messageId: "fallback-alias-mail",
      text: "Only the original session should receive this.",
    })).delivered, true);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(unrelatedDeliveries, []);

    const queuedMessage = once(replacement, "message") as Promise<[SessionInfo, Message]>;
    await replacement.connect({
      name: fallbackAlias,
      runtimeFallbackAlias: true,
      cwd: repoDir,
      model: "test-model",
      pid: process.pid,
      startedAt: Date.now(),
      lastActivity: Date.now(),
    }, originalId);
    const [, message] = await queuedMessage;
    assert.equal(message.id, "fallback-alias-mail");
  } finally {
    await original.disconnect().catch(() => undefined);
    await unrelated.disconnect().catch(() => undefined);
    await replacement.disconnect().catch(() => undefined);
    await cleanup();
  }
});

test("broker does not deliver explicit mailbox mail to a matching fallback alias", { concurrency: false }, async () => {
  const { orchestrator, cleanup } = await setupClients();
  const original = new IntercomClient();
  const fallback = new IntercomClient();
  const replacement = new IntercomClient();
  const sharedName = "subagent-chat-shared-worker";
  const originalId = "explicit-mailbox-original";

  try {
    await original.connect({
      name: sharedName,
      runtimeFallbackAlias: false,
      cwd: repoDir,
      model: "test-model",
      pid: process.pid,
      startedAt: Date.now(),
      lastActivity: Date.now(),
    }, originalId);
    await original.disconnect();

    const fallbackDeliveries: Message[] = [];
    fallback.on("message", (_from: SessionInfo, message: Message) => fallbackDeliveries.push(message));
    await fallback.connect({
      name: sharedName,
      runtimeFallbackAlias: true,
      cwd: repoDir,
      model: "test-model",
      pid: process.pid,
      startedAt: Date.now(),
      lastActivity: Date.now(),
    });

    assert.equal((await orchestrator.send(originalId, {
      messageId: "explicit-mailbox-not-fallback",
      text: "Keep this message for the explicit identity.",
    })).delivered, true);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(fallbackDeliveries, []);

    const queuedMessage = once(replacement, "message") as Promise<[SessionInfo, Message]>;
    await replacement.connect({
      name: sharedName,
      runtimeFallbackAlias: false,
      cwd: repoDir,
      model: "test-model",
      pid: process.pid,
      startedAt: Date.now(),
      lastActivity: Date.now(),
    }, originalId);
    const [, message] = await queuedMessage;
    assert.equal(message.id, "explicit-mailbox-not-fallback");
  } finally {
    await original.disconnect().catch(() => undefined);
    await fallback.disconnect().catch(() => undefined);
    await replacement.disconnect().catch(() => undefined);
    await cleanup();
  }
});

test("broker preserves mailbox reconnects for explicit subagent-chat names", { concurrency: false }, async () => {
  const { orchestrator, cleanup } = await setupClients();
  const original = new IntercomClient();
  const replacement = new IntercomClient();
  const explicitName = "subagent-chat-explicit-worker";
  const originalId = "explicit-subagent-chat-original";

  try {
    await original.connect({
      name: explicitName,
      runtimeFallbackAlias: false,
      cwd: repoDir,
      model: "test-model",
      pid: process.pid,
      startedAt: Date.now(),
      lastActivity: Date.now(),
    }, originalId);
    await original.disconnect();

    const delivered = once(replacement, "message") as Promise<[SessionInfo, Message]>;
    await replacement.connect({
      name: explicitName,
      runtimeFallbackAlias: false,
      cwd: repoDir,
      model: "test-model",
      pid: process.pid,
      startedAt: Date.now(),
      lastActivity: Date.now(),
    });
    assert.equal((await orchestrator.send(originalId, {
      messageId: "explicit-subagent-chat-mail",
      text: "Explicit names keep mailbox reconnect semantics.",
    })).delivered, true);
    const [, message] = await delivered;
    assert.equal(message.id, "explicit-subagent-chat-mail");
  } finally {
    await original.disconnect().catch(() => undefined);
    await replacement.disconnect().catch(() => undefined);
    await cleanup();
  }
});

test("broker delivers old-id replies to an already reconnected same-name sender", { concurrency: false }, async () => {
  const { planner, orchestrator, cleanup } = await setupClients();
  const replacement = new IntercomClient();

  try {
    const originalPlannerId = planner.sessionId!;
    const receivedAsk = once(orchestrator, "message") as Promise<[SessionInfo, Message]>;
    assert.equal((await planner.send(orchestrator.sessionId!, { messageId: "reconnected-cli-ask", text: "Can you answer after reconnect?", expectsReply: true })).delivered, true);
    await receivedAsk;
    await planner.disconnect();

    await replacement.connect({
      name: "planner",
      cwd: repoDir,
      model: "test-model",
      pid: process.pid,
      startedAt: Date.now(),
      lastActivity: Date.now(),
    });
    const deliveredReply = once(replacement, "message") as Promise<[SessionInfo, Message]>;
    const reply = await orchestrator.send(originalPlannerId, {
      messageId: "reply-after-cli-reconnect",
      text: "Immediate answer after reconnect.",
      replyTo: "reconnected-cli-ask",
    });
    assert.equal(reply.delivered, true);
    const [, message] = await deliveredReply;
    assert.equal(message.id, "reply-after-cli-reconnect");
    assert.equal(message.replyTo, "reconnected-cli-ask");
    assert.equal(message.content.text, "Immediate answer after reconnect.");
  } finally {
    await replacement.disconnect().catch(() => undefined);
    await cleanup();
  }
});

test("broker keeps queued mail away from a same-name session in another cwd", { concurrency: false }, async () => {
  const { planner, orchestrator, cleanup } = await setupClients();
  const otherProject = new IntercomClient();

  try {
    const originalPlannerId = planner.sessionId!;
    const receivedAsk = once(orchestrator, "message") as Promise<[SessionInfo, Message]>;
    assert.equal((await planner.send(orchestrator.sessionId!, { messageId: "cross-cwd-ask", text: "Answer later?", expectsReply: true })).delivered, true);
    await receivedAsk;
    await planner.disconnect();

    assert.equal((await orchestrator.send(originalPlannerId, {
      messageId: "cross-cwd-answer",
      text: "Answer for the original project.",
      replyTo: "cross-cwd-ask",
    })).delivered, true);

    const received: Message[] = [];
    otherProject.on("message", (_from: SessionInfo, message: Message) => received.push(message));
    await otherProject.connect({
      name: "planner",
      cwd: path.join(repoDir, "other-project"),
      model: "test-model",
      pid: process.pid,
      startedAt: Date.now(),
      lastActivity: Date.now(),
    });
    await new Promise((resolve) => setTimeout(resolve, 200));

    assert.deepEqual(received, []);
  } finally {
    await otherProject.disconnect().catch(() => undefined);
    await cleanup();
  }
});

test("broker delivers queued mail to a relaunch reporting the same cwd differently", { concurrency: false }, async () => {
  const { planner, orchestrator, cleanup } = await setupClients();
  const replacement = new IntercomClient();

  try {
    const originalPlannerId = planner.sessionId!;
    const receivedAsk = once(orchestrator, "message") as Promise<[SessionInfo, Message]>;
    assert.equal((await planner.send(orchestrator.sessionId!, { messageId: "cwd-variant-ask", text: "Answer later?", expectsReply: true })).delivered, true);
    await receivedAsk;
    await planner.disconnect();

    assert.equal((await orchestrator.send(originalPlannerId, {
      messageId: "cwd-variant-answer",
      text: "Answer for the same project.",
      replyTo: "cwd-variant-ask",
    })).delivered, true);

    const queuedReply = once(replacement, "message") as Promise<[SessionInfo, Message]>;
    await replacement.connect({
      name: "planner",
      // Same directory as setupClients(), spelled with a ".." segment and a
      // trailing separator. Built by concatenation because path.join would
      // collapse the ".." before the broker ever sees it.
      cwd: `${repoDir}${path.sep}ui${path.sep}..${path.sep}`,
      model: "test-model",
      pid: process.pid,
      startedAt: Date.now(),
      lastActivity: Date.now(),
    });

    const [, message] = await queuedReply;
    assert.equal(message.id, "cwd-variant-answer");
    assert.equal(message.content.text, "Answer for the same project.");
  } finally {
    await replacement.disconnect().catch(() => undefined);
    await cleanup();
  }
});

test("broker does not reroute an id-addressed message to a same-name session in another cwd", { concurrency: false }, async () => {
  const { planner, orchestrator, cleanup } = await setupClients();
  const otherProject = new IntercomClient();

  try {
    const originalPlannerId = planner.sessionId!;
    const receivedAsk = once(orchestrator, "message") as Promise<[SessionInfo, Message]>;
    assert.equal((await planner.send(orchestrator.sessionId!, { messageId: "cross-cwd-live-ask", text: "Answer later?", expectsReply: true })).delivered, true);
    await receivedAsk;
    await planner.disconnect();

    const received: Message[] = [];
    otherProject.on("message", (_from: SessionInfo, message: Message) => received.push(message));
    await otherProject.connect({
      name: "planner",
      cwd: path.join(repoDir, "other-project"),
      model: "test-model",
      pid: process.pid,
      startedAt: Date.now(),
      lastActivity: Date.now(),
    });

    assert.equal((await orchestrator.send(originalPlannerId, {
      messageId: "cross-cwd-live-answer",
      text: "Answer for the original project.",
      replyTo: "cross-cwd-live-ask",
    })).delivered, true);
    await new Promise((resolve) => setTimeout(resolve, 200));

    assert.deepEqual(received, []);
  } finally {
    await otherProject.disconnect().catch(() => undefined);
    await cleanup();
  }
});

test("intercom reply queues mail for a disconnected named sender", { concurrency: false }, async () => {
  const { planner, cleanup } = await setupClients();
  const { default: piIntercomExtension } = await import("./index.ts");
  const harness = createExtensionHarness("stale-reply-worker");
  const replacement = new IntercomClient();

  try {
    piIntercomExtension(harness.pi as never);
    await harness.emitLifecycle("session_start");
    const worker = await waitForSessionByName(planner, "stale-reply-worker");
    assert.equal((await planner.send(worker.id, { messageId: "stale-reply-ask", text: "Still there?", expectsReply: true })).delivered, true);
    await new Promise((resolve) => setTimeout(resolve, 50));
    await planner.disconnect();

    const intercomTool = harness.tools.find((tool) => tool.name === "intercom")!;
    const result = await intercomTool.execute("reply-stale", {
      action: "reply",
      message: "No sender remains.",
      replyTo: "stale-reply-ask",
    }, new AbortController().signal, undefined, harness.ctx);
    assert.equal(result.details?.delivered, true);

    const pending = await intercomTool.execute("pending-after-stale", { action: "pending" }, new AbortController().signal, undefined, harness.ctx);
    assert.match(pending.content[0]?.text ?? "", /No unresolved inbound asks/);

    const queuedReply = once(replacement, "message") as Promise<[SessionInfo, Message]>;
    await replacement.connect({
      name: "planner",
      cwd: repoDir,
      model: "test-model",
      pid: process.pid,
      startedAt: Date.now(),
      lastActivity: Date.now(),
    });
    const [, message] = await queuedReply;
    assert.equal(message.replyTo, "stale-reply-ask");
    assert.equal(message.content.text, "No sender remains.");
  } finally {
    await replacement.disconnect().catch(() => undefined);
    await harness.emitLifecycle("session_shutdown");
    await cleanup();
  }
});

test("subagent control intercom events reach the current orchestrator session", async () => {
  const { default: piIntercomExtension } = await import("./index.ts");
  const events = new EventEmitter();
  const sentMessages: Array<{ message: { customType?: string; content?: string }; options?: { triggerTurn?: boolean } }> = [];
  const pi = {
    getSessionName: () => "orchestrator",
    events: {
      on: (channel: string, handler: (payload: unknown) => void) => {
        events.on(channel, handler);
        return () => events.off(channel, handler);
      },
      emit: (channel: string, payload: unknown) => events.emit(channel, payload),
    },
    on: () => undefined,
    registerMessageRenderer: () => undefined,
    registerTool: () => undefined,
    registerCommand: () => undefined,
    registerShortcut: () => undefined,
    sendMessage: (message: { customType?: string; content?: string }, options?: { triggerTurn?: boolean }) => {
      sentMessages.push({ message, options });
    },
    appendEntry: () => undefined,
  };

  piIntercomExtension(pi as never);
  pi.events.emit("subagent:control-intercom", {
    to: "orchestrator",
    message: "subagent needs attention\n\nworker needs attention in run 78f659a3.",
  });
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(sentMessages.length, 1);
  assert.equal(sentMessages[0]?.message.customType, "intercom_message");
  assert.match(sentMessages[0]?.message.content ?? "", /From subagent-control/);
  assert.match(sentMessages[0]?.message.content ?? "", /worker needs attention in run 78f659a3/);
});

test("subagent result intercom events reach the current orchestrator session", async () => {
  const { default: piIntercomExtension } = await import("./index.ts");
  const events = new EventEmitter();
  const sentMessages: Array<{ message: { customType?: string; content?: string }; options?: { triggerTurn?: boolean } }> = [];
  const deliveryAcks: unknown[] = [];
  events.on("subagent:result-intercom-delivery", (payload) => deliveryAcks.push(payload));
  const pi = {
    getSessionName: () => "orchestrator",
    events: {
      on: (channel: string, handler: (payload: unknown) => void) => {
        events.on(channel, handler);
        return () => events.off(channel, handler);
      },
      emit: (channel: string, payload: unknown) => events.emit(channel, payload),
    },
    on: () => undefined,
    registerMessageRenderer: () => undefined,
    registerTool: () => undefined,
    registerCommand: () => undefined,
    registerShortcut: () => undefined,
    sendMessage: (message: { customType?: string; content?: string }, options?: { triggerTurn?: boolean }) => {
      sentMessages.push({ message, options });
    },
    appendEntry: () => undefined,
  };

  piIntercomExtension(pi as never);
  pi.events.emit("subagent:result-intercom", {
    to: "orchestrator",
    requestId: "result-1",
    message: "subagent result\n\nRun: 78f659a3\nAgent: worker\nStatus: completed",
  });
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(sentMessages.length, 1);
  assert.equal(sentMessages[0]?.message.customType, "intercom_message");
  assert.match(sentMessages[0]?.message.content ?? "", /From subagent-result/);
  assert.match(sentMessages[0]?.message.content ?? "", /Status: completed/);
  assert.deepEqual(deliveryAcks, [{ requestId: "result-1", delivered: true }]);
});

for (const event of ["subagent:result-intercom", "subagent:control-intercom"]) {
  test(`${event} retains actionable intent across sessions without overriding receiver policy`, { concurrency: false }, async () => {
    for (const [policy, busy] of [["replies", false], ["replies", true], ["never", false]] as const) {
      await withIntercomConfig({ inboundTrigger: policy }, async () => {
        const { default: register } = await import("./index.ts");
        const fixture = await setupClients();
        const source = createExtensionHarness("relay-source", { hasUI: true, sessionId: "relay-source-id" });
        const target = createExtensionHarness("relay-target", {
          hasUI: true, sessionId: "relay-target-id", isIdle: () => !busy,
        });
        const deliveryAcks: unknown[] = [];
        source.pi.events.on("subagent:result-intercom-delivery", (payload) => deliveryAcks.push(payload));
        try {
          register(source.pi as never);
          register(target.pi as never);
          await source.emitLifecycle("session_start");
          await target.emitLifecycle("session_start");
          const receiver = await waitForSessionByName(fixture.planner, "relay-target");
          if (busy) await target.emitLifecycle("agent_start");

          await fixture.planner.send(receiver.id, { text: "Progress only" });
          await waitForCondition(() => target.sentMessages.length === 1, "quiet progress injection");
          assert.deepEqual(target.sentMessages[0]?.options, { triggerTurn: false });
          assert.deepEqual(target.userMessages, [], "ordinary progress must not wake even a busy receiver");
          if (busy) {
            const contextOnlySettle = await target.emitLifecycleResults("agent_before_settle", {
              context: {
                canContinue: true,
                contextMessages: [],
                pendingMessages: [{ role: "custom", ...target.sentMessages[0]!.message }],
              },
            });
            assert.deepEqual(contextOnlySettle, [undefined], "context-only progress must not trigger agent_before_settle continuation");
          }

          source.pi.events.emit(event, {
            to: receiver.id, requestId: "relay-attention", message: "Continue after this result or decision request",
          });
          await waitForCondition(() => target.sentMessages.length === 2, "cross-session relay injection");
          const entry = target.sentMessages[1]!;
          const message = (entry.message.details as { message: Message }).message;
          assert.equal(message.wakeProtocol, 1);
          assert.equal(message.wake, true, "an actionable relay must not become a modern context-only send");
          assert.equal(message.expectsReply, undefined, "attention must not invent a pending ask");
          assert.equal(message.replyTo, undefined);
          assert.equal(nativeWakeCount(target), policy === "replies" && !busy ? 1 : 0);
          // Upstream #241: on Pi >= 0.87, busy messages inject with triggerTurn: false and wake via agent_before_settle.
          assert.deepEqual(entry.options, policy === "never" || busy ? { triggerTurn: false } : { triggerTurn: true });
          if (busy) {
            const actionableSettle = await target.emitLifecycleResults("agent_before_settle", {
              context: {
                canContinue: true,
                contextMessages: [],
                pendingMessages: [{ role: "custom", ...entry.message }],
              },
            });
            assert.deepEqual(actionableSettle, [policy === "replies" ? { continue: true } : undefined]);
          }
          assert.deepEqual(await fixture.planner.listPendingAsks(), []);
          if (event === "subagent:result-intercom") {
            await waitForCondition(() => deliveryAcks.length === 1, "relay transport acknowledgement");
            assert.deepEqual(deliveryAcks, [{ requestId: "relay-attention", delivered: true }]);
          }
        } finally {
          await source.emitLifecycle("session_shutdown");
          await target.emitLifecycle("session_shutdown");
          await fixture.cleanup();
        }
      });
    }
  });
}

test("local actionable relay respects never just like its cross-session path", { concurrency: false }, async () => {
  await withIntercomConfig({ inboundTrigger: "never" }, async () => {
    const { default: register } = await import("./index.ts");
    const fixture = await setupClients();
    const harness = createExtensionHarness("local-never-relay", { hasUI: true });
    try {
      register(harness.pi as never);
      await harness.emitLifecycle("session_start");
      harness.pi.events.emit("subagent:result-intercom", {
        to: "local-never-relay", requestId: "never-result", message: "Result ready",
      });
      await waitForCondition(() => harness.sentMessages.length === 1, "local never relay injection");
      assert.deepEqual(harness.userMessages, [], "local routing is not permission to bypass never");
      assert.deepEqual(harness.sentMessages[0]?.options, { triggerTurn: false });
      const message = (harness.sentMessages[0]?.message.details as { message: Message }).message;
      assert.equal(message.wakeProtocol, 1);
      assert.equal(message.wake, true, "sender intent is separate from receiver policy");
    } finally {
      await harness.emitLifecycle("session_shutdown");
      await fixture.cleanup();
    }
  });
});

test("subagent relay events wake an idle orchestrator and steer a busy one", { concurrency: false }, async () => {
  const { default: piIntercomExtension } = await import("./index.ts");
  const { cleanup } = await setupClients();
  let idle = true;
  const harness = createExtensionHarness("relay-orchestrator", { hasUI: true, isIdle: () => idle });
  try {
    piIntercomExtension(harness.pi as never);
    await harness.emitLifecycle("session_start");

    harness.pi.events.emit("subagent:result-intercom", { to: "relay-orchestrator", requestId: "idle-result", message: "subagent result\n\nStatus: completed" });
    await waitForCondition(() => harness.sentMessages.length === 1, "idle relay message");
    assert.deepEqual(harness.sentMessages[0]?.options, { triggerTurn: true });
    assert.equal(nativeWakeCount(harness), 1);

    await harness.emitLifecycle("agent_start");
    idle = false;
    harness.pi.events.emit("subagent:control-intercom", { to: "relay-orchestrator", message: "subagent needs attention" });
    await waitForCondition(() => harness.sentMessages.length === 2, "busy relay message");
    assert.equal(harness.sentMessages[1]?.options, undefined, "Pi steers untriggered messages while streaming");
    assert.equal(nativeWakeCount(harness), 1, "a busy session must not get a wake prompt");
  } finally {
    await harness.emitLifecycle("session_shutdown");
    await cleanup();
  }
});

test("a wake prompt that never starts a run stops blocking later wakes after its window", { concurrency: false }, async (t) => {
  const { default: piIntercomExtension } = await import("./index.ts");
  const { cleanup } = await setupClients();
  const realNow = Date.now.bind(Date);
  let offset = 0;
  t.mock.method(Date, "now", () => realNow() + offset);
  const harness = createExtensionHarness("unstarted-wake", { hasUI: true, isIdle: () => true });
  const relay = (message: string) => harness.pi.events.emit("subagent:control-intercom", { to: "unstarted-wake", message });
  try {
    piIntercomExtension(harness.pi as never);
    await harness.emitLifecycle("session_start");

    // A failed custom-turn preflight can finish without agent_start.
    relay("first");
    await waitForCondition(() => harness.sentMessages.length === 1, "first relay message");
    relay("second");
    await waitForCondition(() => harness.sentMessages.length === 2, "second relay message");
    assert.equal(nativeWakeCount(harness), 1, "a recent wake may still be starting");

    offset += 10_001;
    relay("third");
    await waitForCondition(() => harness.sentMessages.length === 3, "third relay message");
    assert.equal(nativeWakeCount(harness), 2, "an expired wake must not block the next one");
  } finally {
    await harness.emitLifecycle("session_shutdown");
    await cleanup();
  }
});

test("async ask can be replied to later from the single pending ask fallback", { concurrency: false }, async () => {
  const { planner, orchestrator, cleanup } = await setupClients();
  const replyTracker = new ReplyTracker();

  try {
    const askId = "ask-later";
    const askPromise = once(orchestrator, "message") as Promise<[SessionInfo, Message]>;
    const replyPromise = waitForReply(planner, askId);

    const delivered = await planner.send(orchestrator.sessionId!, {
      messageId: askId,
      text: "Need an answer later.",
      expectsReply: true,
    });
    assert.equal(delivered.delivered, true);

    const [from, message] = await askPromise;
    replyTracker.recordIncomingMessage(from, message, Date.now());

    const target = replyTracker.resolveReplyTarget({}, Date.now());
    const sent = await orchestrator.send(target.from.id, {
      text: "Answering later worked.",
      replyTo: target.message.id,
    });
    assert.equal(sent.delivered, true);
    replyTracker.markReplied(target.message.id);

    const reply = await replyPromise;
    assert.equal(reply.message.content.text, "Answering later worked.");
    assert.equal(reply.message.replyTo, askId);
  } finally {
    await cleanup();
  }
});

test("presence carries context usage to peers, and an explicit null clears a stale value", { concurrency: false }, async () => {
  // Peers should see each other's live context-window usage without a separate
  // query, and a post-compaction null must CLEAR the value rather than leave a
  // stale-high percentage frozen in the list.
  const { planner, orchestrator, cleanup } = await setupClients();
  try {
    planner.updatePresence({ contextPct: 50, contextTokens: 100000, contextWindow: 200000 });
    // Flush barrier: a round-trip on planner's OWN socket guarantees the broker
    // processed the presence (FIFO per socket) before the peer probes.
    await planner.send(orchestrator.sessionId!, { text: "flush" });
    let sessions = await orchestrator.listSessions();
    let p = sessions.find(s => s.id === planner.sessionId);
    assert.equal(p?.contextPct, 50);
    assert.equal(p?.contextTokens, 100000);
    assert.equal(p?.contextWindow, 200000);

    // Post-compaction: null contextPct/tokens must CLEAR (not freeze the old %).
    planner.updatePresence({ contextPct: null, contextTokens: null });
    await planner.send(orchestrator.sessionId!, { text: "flush" });
    sessions = await orchestrator.listSessions();
    p = sessions.find(s => s.id === planner.sessionId);
    assert.equal(p?.contextPct, undefined, "null contextPct must CLEAR the field, not freeze the old value");
    assert.equal(p?.contextTokens, undefined);
    // contextWindow (the denominator, not nulled here) is retained.
    assert.equal(p?.contextWindow, 200000);
  } finally {
    await cleanup();
  }
});

test("public send infers a reply from the sole pending ask, resolves the waiter, and dismisses it", { concurrency: false }, async () => {
  const { planner, orchestrator, cleanup } = await setupClients();
  const { default: piIntercomExtension } = await import("./index.ts");
  const harness = createExtensionHarness("infer-send-worker");

  try {
    piIntercomExtension(harness.pi as never);
    await harness.emitLifecycle("session_start");
    const worker = await waitForSessionByName(orchestrator, "infer-send-worker");

    const askId = "infer-ask-1";
    assert.equal((await planner.send(worker.id, { messageId: askId, text: "What's next?", expectsReply: true })).delivered, true);
    await new Promise((resolve) => setTimeout(resolve, 50));

    const intercomTool = harness.tools.find((tool) => tool.name === "intercom")!;
    const replyReceived = waitForReply(planner, askId);
    const result = await intercomTool.execute("infer-send", {
      action: "send",
      to: "planner",
      message: "Ship it.",
    }, new AbortController().signal, undefined, harness.ctx);

    assert.notEqual(result.details?.error, true);
    assert.equal(result.details?.delivered, true);
    assert.equal(result.details?.replyTo, askId);
    assert.match(result.content[0]?.text ?? "", /Reply sent to planner \(inferred from pending ask\)/);

    const reply = await replyReceived;
    assert.equal(reply.message.content.text, "Ship it.");
    assert.equal(reply.message.replyTo, askId);

    const sentEntry = harness.entries.find((entry) => entry.type === "intercom_sent");
    assert.equal((sentEntry?.data as { message: { replyTo?: string } }).message.replyTo, askId);

    const pending = await intercomTool.execute("pending-after-infer", { action: "pending" }, new AbortController().signal, undefined, harness.ctx);
    assert.equal(pending.content[0]?.text, "No unresolved inbound asks.");
  } finally {
    await harness.emitLifecycle("session_shutdown");
    await cleanup();
  }
});

test("an intentional unrelated public notification during a sole pending ask is still inferred as its reply", { concurrency: false }, async () => {
  const { planner, orchestrator, cleanup } = await setupClients();
  const { default: piIntercomExtension } = await import("./index.ts");
  const harness = createExtensionHarness("notify-during-ask-worker");

  try {
    piIntercomExtension(harness.pi as never);
    await harness.emitLifecycle("session_start");
    const worker = await waitForSessionByName(orchestrator, "notify-during-ask-worker");

    const askId = "notify-ask-1";
    assert.equal((await planner.send(worker.id, { messageId: askId, text: "Can you take this task?", expectsReply: true })).delivered, true);
    await new Promise((resolve) => setTimeout(resolve, 50));

    const intercomTool = harness.tools.find((tool) => tool.name === "intercom")!;
    const replyReceived = waitForReply(planner, askId);
    // Unrelated to the ask's content — proves the accepted trade-off: any public
    // send to the sole pending asker is reclassified as its answer.
    const result = await intercomTool.execute("notify-during-ask", {
      action: "send",
      to: "planner",
      message: "Deploying build 42 now.",
    }, new AbortController().signal, undefined, harness.ctx);

    assert.equal(result.details?.replyTo, askId);
    assert.match(result.content[0]?.text ?? "", /inferred from pending ask/);
    const reply = await replyReceived;
    assert.equal(reply.message.content.text, "Deploying build 42 now.");
    assert.equal(reply.message.replyTo, askId);
  } finally {
    await harness.emitLifecycle("session_shutdown");
    await cleanup();
  }
});

test("confirmSend still gates an inferred reply; cancellation preserves the pending ask", { concurrency: false }, async () => {
  await withConfirmSendEnabled(async () => {
    const { planner, orchestrator, cleanup } = await setupClients();
    const { default: piIntercomExtension } = await import("./index.ts");
    const confirmCalls: Array<[string, string]> = [];
    const harness = createExtensionHarness("confirm-infer-worker", {
      hasUI: true,
      ui: {
        confirm: async (title: string, text: string) => {
          confirmCalls.push([title, text]);
          return false;
        },
      },
    });

    try {
      piIntercomExtension(harness.pi as never);
      await harness.emitLifecycle("session_start");
      const worker = await waitForSessionByName(orchestrator, "confirm-infer-worker");

      const askId = "confirm-infer-ask-1";
      assert.equal((await planner.send(worker.id, { messageId: askId, text: "Ready?", expectsReply: true })).delivered, true);
      await new Promise((resolve) => setTimeout(resolve, 50));

      const intercomTool = harness.tools.find((tool) => tool.name === "intercom")!;
      const result = await intercomTool.execute("confirm-infer", {
        action: "send",
        to: "planner",
        message: "Yes, ready.",
      }, new AbortController().signal, undefined, harness.ctx);

      assert.equal(confirmCalls.length, 1);
      assert.equal(result.content[0]?.text, "Message cancelled by user");
      assert.equal(result.details?.delivered, undefined);

      const pending = await intercomTool.execute("pending-after-cancel", { action: "pending" }, new AbortController().signal, undefined, harness.ctx);
      assert.match(pending.content[0]?.text ?? "", /confirm-infer-ask-1/);
    } finally {
      await harness.emitLifecycle("session_shutdown");
      await cleanup();
    }
  });
});

test("confirmSend decline blocks explicit cross-machine transport after fail-closed validation", { concurrency: false }, async () => {
  await withConfirmSendEnabled(async () => {
    const { cleanup } = await setupClients();
    const { default: piIntercomExtension } = await import("./index.ts");
    const temp = mkdtempSync(path.join(repoDir, ".cross-machine-confirm-"));
    const marker = path.join(temp, "transport-called");
    const herdr = path.join(temp, "herdr");
    const previousHerdrBin = process.env.HERDR_BIN_PATH;
    writeFileSync(herdr, `#!/bin/sh\ntouch ${JSON.stringify(marker)}\nexit 1\n`);
    chmodSync(herdr, 0o755);
    process.env.HERDR_BIN_PATH = herdr;
    const confirmCalls: Array<[string, string]> = [];
    const harness = createExtensionHarness("cross-machine-confirm-worker", {
      hasUI: true,
      ui: {
        confirm: async (title: string, text: string) => {
          confirmCalls.push([title, text]);
          return false;
        },
      },
    });

    try {
      piIntercomExtension(harness.pi as never);
      await harness.emitLifecycle("session_start");
      const intercomTool = harness.tools.find((tool) => tool.name === "intercom")!;

      const unsupported = await intercomTool.execute("remote-unsupported", {
        action: "send",
        to: "reviewer@workstation",
        message: "hello",
        attachments: [{ type: "snippet", name: "note", content: "body" }],
      }, new AbortController().signal, undefined, harness.ctx);
      assert.equal(unsupported.details?.error, true);

      const malformed = await intercomTool.execute("remote-malformed", {
        action: "send",
        to: "review er@workstation",
        message: "hello",
      }, new AbortController().signal, undefined, harness.ctx);
      assert.equal(malformed.details?.error, true);

      const remoteAsk = await intercomTool.execute("remote-ask", {
        action: "ask",
        to: "reviewer@workstation",
        message: "hello?",
      }, new AbortController().signal, undefined, harness.ctx);
      assert.equal(remoteAsk.details?.error, true);
      assert.match(remoteAsk.content[0]?.text ?? "", /Use send to reviewer@workstation/);
      assert.equal(confirmCalls.length, 0);

      const declined = await intercomTool.execute("remote-declined", {
        action: "send",
        to: "reviewer@workstation",
        message: "hello",
      }, new AbortController().signal, undefined, harness.ctx);
      assert.equal(declined.content[0]?.text, "Message cancelled by user");
      assert.equal(confirmCalls.length, 1);
      assert.match(confirmCalls[0]![1], /reviewer@workstation/);
      assert.equal(existsSync(marker), false);
    } finally {
      await harness.emitLifecycle("session_shutdown");
      await cleanup();
      if (previousHerdrBin === undefined) delete process.env.HERDR_BIN_PATH;
      else process.env.HERDR_BIN_PATH = previousHerdrBin;
      rmSync(temp, { recursive: true, force: true });
    }
  });
});

test("contact_supervisor progress_update stays unthreaded despite a pending ask; a later inferred send resolves it", { concurrency: false }, async () => {
  const { orchestrator, cleanup } = await setupClients();

  try {
    await withChildOrchestratorEnv({
      orchestratorTarget: "orchestrator",
      runId: "aa11bb22",
      agent: "worker",
      index: "0",
      sessionName: "subagent-worker-aa11bb22-1",
    }, async () => {
      const { default: piIntercomExtension } = await import("./index.ts");
      const harness = createExtensionHarness("subagent-worker-aa11bb22-1");
      piIntercomExtension(harness.pi as never);
      await harness.emitLifecycle("session_start");
      const worker = await waitForSessionByName(orchestrator, "subagent-worker-aa11bb22-1");

      const askId = "boundary-ask-1";
      assert.equal((await orchestrator.send(worker.id, { messageId: askId, text: "Any blockers?", expectsReply: true })).delivered, true);
      await new Promise((resolve) => setTimeout(resolve, 50));

      const supervisorTool = harness.tools.find((tool) => tool.name === "contact_supervisor")!;
      const updateReceived = once(orchestrator, "message") as Promise<[SessionInfo, Message]>;
      const updateResult = await supervisorTool.execute("update-1", { reason: "progress_update", message: "Still working." }, new AbortController().signal, undefined, harness.ctx);
      const [, updateMessage] = await updateReceived;
      assert.notEqual(updateResult.details?.error, true);
      assert.equal(updateMessage.replyTo, undefined);

      const intercomTool = harness.tools.find((tool) => tool.name === "intercom")!;
      const pendingAfterUpdate = await intercomTool.execute("pending-after-update", { action: "pending" }, new AbortController().signal, undefined, harness.ctx);
      assert.match(pendingAfterUpdate.content[0]?.text ?? "", /boundary-ask-1/);

      const replyReceived = waitForReply(orchestrator, askId);
      const sendResult = await intercomTool.execute("infer-after-update", { action: "send", to: "orchestrator", message: "No blockers." }, new AbortController().signal, undefined, harness.ctx);
      assert.equal(sendResult.details?.replyTo, askId);
      const reply = await replyReceived;
      assert.equal(reply.message.replyTo, askId);

      await harness.emitLifecycle("session_shutdown");
    });
  } finally {
    await cleanup();
  }
});

test("caller-supplied replyTo takes precedence over inference and skips the inferred result text", { concurrency: false }, async () => {
  const { planner, orchestrator, cleanup } = await setupClients();
  const { default: piIntercomExtension } = await import("./index.ts");
  const harness = createExtensionHarness("precedence-worker");

  try {
    piIntercomExtension(harness.pi as never);
    await harness.emitLifecycle("session_start");
    const worker = await waitForSessionByName(orchestrator, "precedence-worker");

    const inferableAskId = "precedence-inferable-ask";
    assert.equal((await planner.send(worker.id, { messageId: inferableAskId, text: "Sole pending ask", expectsReply: true })).delivered, true);
    // A second, distinct pending ask that the caller explicitly targets below —
    // it must be a real ask (broker rejects a replyTo that isn't a pending ask;
    // see "broker rejects unknown replyTo values..."), and it proves the explicit
    // choice isn't just whatever inference would have picked.
    const explicitReplyTo = "precedence-explicit-target";
    assert.equal((await planner.send(worker.id, { messageId: explicitReplyTo, text: "Explicit target ask", expectsReply: true })).delivered, true);
    await new Promise((resolve) => setTimeout(resolve, 50));

    const intercomTool = harness.tools.find((tool) => tool.name === "intercom")!;
    const replyReceived = waitForReply(planner, explicitReplyTo);
    const result = await intercomTool.execute("precedence-send", {
      action: "send",
      to: "planner",
      message: "Explicit wins.",
      replyTo: explicitReplyTo,
    }, new AbortController().signal, undefined, harness.ctx);

    assert.equal(result.details?.replyTo, explicitReplyTo);
    assert.equal(result.content[0]?.text, "Message sent to planner");
    const reply = await replyReceived;
    assert.equal(reply.message.replyTo, explicitReplyTo);

    const pending = await intercomTool.execute("pending-after-precedence", { action: "pending" }, new AbortController().signal, undefined, harness.ctx);
    assert.match(pending.content[0]?.text ?? "", /precedence-inferable-ask/);
  } finally {
    await harness.emitLifecycle("session_shutdown");
    await cleanup();
  }
});

test("multiple pending asks from the same sender leave a send unthreaded and preserve every ask", { concurrency: false }, async () => {
  const { planner, orchestrator, cleanup } = await setupClients();
  const { default: piIntercomExtension } = await import("./index.ts");
  const harness = createExtensionHarness("ambiguous-worker");

  try {
    piIntercomExtension(harness.pi as never);
    await harness.emitLifecycle("session_start");
    const worker = await waitForSessionByName(orchestrator, "ambiguous-worker");

    assert.equal((await planner.send(worker.id, { messageId: "ambiguous-ask-1", text: "First?", expectsReply: true })).delivered, true);
    assert.equal((await planner.send(worker.id, { messageId: "ambiguous-ask-2", text: "Second?", expectsReply: true })).delivered, true);
    await new Promise((resolve) => setTimeout(resolve, 50));

    const intercomTool = harness.tools.find((tool) => tool.name === "intercom")!;
    const result = await intercomTool.execute("ambiguous-send", {
      action: "send",
      to: "planner",
      message: "Unthreaded update.",
    }, new AbortController().signal, undefined, harness.ctx);

    assert.equal(result.details?.replyTo, undefined);
    assert.equal(result.content[0]?.text, "Message sent to planner");

    const pending = await intercomTool.execute("pending-after-ambiguous", { action: "pending" }, new AbortController().signal, undefined, harness.ctx);
    assert.match(pending.content[0]?.text ?? "", /ambiguous-ask-1/);
    assert.match(pending.content[0]?.text ?? "", /ambiguous-ask-2/);
  } finally {
    await harness.emitLifecycle("session_shutdown");
    await cleanup();
  }
});

test("send to a disconnected named session says the message is waiting in the mailbox, not sent", { concurrency: false }, async () => {
  const { orchestrator, cleanup } = await setupClients();
  const { default: piIntercomExtension } = await import("./index.ts");
  const harness = createExtensionHarness("queued-sender");
  const offline = new IntercomClient();

  try {
    piIntercomExtension(harness.pi as never);
    await harness.emitLifecycle("session_start");
    await waitForSessionByName(orchestrator, "queued-sender");
    await offline.connect({ name: "offline-target", cwd: repoDir, model: "test-model", pid: process.pid, startedAt: Date.now(), lastActivity: Date.now() });
    await waitForSessionByName(orchestrator, "offline-target");
    await offline.disconnect();

    const intercomTool = harness.tools.find((tool) => tool.name === "intercom")!;
    const result = await intercomTool.execute("queued-send", {
      action: "send",
      to: "offline-target",
      message: "For when you are back.",
    }, new AbortController().signal, undefined, harness.ctx);

    assert.equal(result.details?.delivery, "queued");
    assert.equal(result.content[0]?.text, 'Session "offline-target" is not connected. The message is waiting in the broker mailbox until that session reconnects.');
  } finally {
    await offline.disconnect().catch(() => undefined);
    await harness.emitLifecycle("session_shutdown");
    await cleanup();
  }
});

test("late lifecycle events ignore a disposed session context", { concurrency: false }, async () => {
  // turn_end reads the event ctx only under human-first.
  await withIntercomConfig({ busyDelivery: "human-first" }, async () => {
    const { default: piIntercomExtension } = await import("./index.ts");
    const harness = createExtensionHarness("stale-lifecycle");
    piIntercomExtension(harness.pi as never);
    const staleContext = {
      get sessionManager() { throw new Error("ctx is stale"); },
      get hasUI() { throw new Error("ctx is stale"); },
    };

    try {
      await harness.emitLifecycle("session_start");
      for (const event of ["turn_start", "agent_start", "turn_end"]) {
        await harness.emitLifecycle(event, {}, staleContext);
      }
    } finally {
      await harness.emitLifecycle("session_shutdown");
    }
  });
});

test("a message reaching a session whose context went stale reports an expired receipt", { concurrency: false }, async () => {
  const { planner, cleanup } = await setupClients();
  const { default: piIntercomExtension } = await import("./index.ts");
  let sessionId = "stale-receiver-session";
  const harness = createExtensionHarness("stale-receiver", { sessionId: () => sessionId });
  const receipts: string[] = [];
  const unsubscribe = planner.onMessageReceipt((_from, receipt) => {
    if (receipt.messageId === "stale-receiver-message") receipts.push(receipt.status);
  });

  try {
    piIntercomExtension(harness.pi as never);
    await harness.emitLifecycle("session_start");
    const target = await waitForSessionByName(planner, "stale-receiver");
    sessionId = "stale-receiver-replaced";
    // Not awaited: the expired receipt is the outcome under test; the broker turns it into a refused delivery.
    void planner.send(target.id, { messageId: "stale-receiver-message", text: "Dropped" }).catch(() => undefined);
    await waitForCondition(() => receipts.includes("expired"), "stale-context expired receipt");
    assert.equal(harness.sentMessages.length, 0);
  } finally {
    unsubscribe();
    await harness.emitLifecycle("session_shutdown");
    await cleanup();
  }
});

test("an expired pending ask is not inferred; the send remains ordinary", { concurrency: false }, async () => {
  await withAskTimeoutMs(50, async () => {
    const { planner, orchestrator, cleanup } = await setupClients();
    const { default: piIntercomExtension } = await import("./index.ts");
    const harness = createExtensionHarness("expiry-worker");

    try {
      piIntercomExtension(harness.pi as never);
      await harness.emitLifecycle("session_start");
      const worker = await waitForSessionByName(orchestrator, "expiry-worker");

      assert.equal((await planner.send(worker.id, { messageId: "expiry-ask-1", text: "Answer soon?", expectsReply: true })).delivered, true);
      await new Promise((resolve) => setTimeout(resolve, 150));

      const intercomTool = harness.tools.find((tool) => tool.name === "intercom")!;
      const result = await intercomTool.execute("expiry-send", {
        action: "send",
        to: "planner",
        message: "Unrelated now.",
      }, new AbortController().signal, undefined, harness.ctx);

      assert.equal(result.details?.replyTo, undefined);
      assert.equal(result.content[0]?.text, "Message sent to planner");
    } finally {
      await harness.emitLifecycle("session_shutdown");
      await cleanup();
    }
  });
});

test("intercom ask fails fast when the target is not connected", { concurrency: false }, async () => {
  const { planner, orchestrator, cleanup } = await setupClients();
  const { default: piIntercomExtension } = await import("./index.ts");
  const harness = createExtensionHarness("offline-ask-worker");

  try {
    piIntercomExtension(harness.pi as never);
    await harness.emitLifecycle("session_start");
    await waitForSessionByName(orchestrator, "offline-ask-worker");
    const disconnectedId = planner.sessionId!;
    await planner.disconnect();

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 250);
    const intercomTool = harness.tools.find((tool) => tool.name === "intercom")!;
    const result = await intercomTool.execute("ask-offline", {
      action: "ask",
      to: disconnectedId,
      message: "This must not wait in the disconnected mailbox.",
    }, controller.signal, undefined, harness.ctx);
    clearTimeout(timeout);

    assert.match(result.content[0]?.text ?? "", /not currently connected/i);
    assert.equal(result.details?.error, true);
  } finally {
    await harness.emitLifecycle("session_shutdown");
    await cleanup();
  }
});

test("send falls back to an exact stored ID or name for a disconnected asker but never guesses from an ID prefix", { concurrency: false }, async () => {
  const { planner, orchestrator, cleanup } = await setupClients();
  const { default: piIntercomExtension } = await import("./index.ts");
  const harness = createExtensionHarness("disconnected-asker-worker");

  try {
    piIntercomExtension(harness.pi as never);
    await harness.emitLifecycle("session_start");
    const worker = await waitForSessionByName(orchestrator, "disconnected-asker-worker");

    const askId = "disconnected-ask-1";
    const originalPlannerId = planner.sessionId!;
    assert.equal((await planner.send(worker.id, { messageId: askId, text: "Any concerns before I disconnect?", expectsReply: true })).delivered, true);
    await new Promise((resolve) => setTimeout(resolve, 50));
    await planner.disconnect();

    const intercomTool = harness.tools.find((tool) => tool.name === "intercom")!;

    const prefixResult = await intercomTool.execute("send-prefix", {
      action: "send",
      to: originalPlannerId.slice(0, 8),
      message: "Should not infer from a bare prefix.",
    }, new AbortController().signal, undefined, harness.ctx);
    assert.doesNotMatch(prefixResult.content[0]?.text ?? "", /inferred from pending ask/);
    assert.equal(prefixResult.details?.replyTo, undefined);

    const pendingAfterPrefix = await intercomTool.execute("pending-after-prefix", { action: "pending" }, new AbortController().signal, undefined, harness.ctx);
    assert.match(pendingAfterPrefix.content[0]?.text ?? "", /disconnected-ask-1/);

    const replacement = new IntercomClient();
    const queuedReply = waitForReply(replacement, askId);

    const exactResult = await intercomTool.execute("send-exact-id", {
      action: "send",
      to: originalPlannerId,
      message: "Reconnect and see this.",
    }, new AbortController().signal, undefined, harness.ctx);
    assert.match(exactResult.content[0]?.text ?? "", /inferred from pending ask/);
    assert.equal(exactResult.details?.replyTo, askId);

    await replacement.connect({ name: "planner", cwd: repoDir, model: "test-model", pid: process.pid, startedAt: Date.now(), lastActivity: Date.now() });
    const queuedMessage = await queuedReply;
    assert.equal(queuedMessage.message.replyTo, askId);

    const pendingAfterExact = await intercomTool.execute("pending-after-exact-id", { action: "pending" }, new AbortController().signal, undefined, harness.ctx);
    assert.equal(pendingAfterExact.content[0]?.text, "No unresolved inbound asks.");

    await replacement.disconnect().catch(() => undefined);
  } finally {
    await harness.emitLifecycle("session_shutdown");
    await cleanup();
  }
});

test("failed delivery from an inferred reply preserves the pending ask", { concurrency: false }, async () => {
  const { planner, orchestrator, cleanup } = await setupClients();
  const impostor = new IntercomClient();
  const { default: piIntercomExtension } = await import("./index.ts");
  const harness = createExtensionHarness("delivery-failure-worker");

  try {
    piIntercomExtension(harness.pi as never);
    await harness.emitLifecycle("session_start");
    const worker = await waitForSessionByName(orchestrator, "delivery-failure-worker");

    const askId = "delivery-failure-ask-1";
    assert.equal((await planner.send(worker.id, { messageId: askId, text: "Ping before disconnect", expectsReply: true })).delivered, true);
    await new Promise((resolve) => setTimeout(resolve, 50));
    await planner.disconnect();

    await impostor.connect({ name: "planner", cwd: repoDir, model: "test-model", pid: process.pid, startedAt: Date.now(), lastActivity: Date.now() });
    await impostor.disconnect();

    const intercomTool = harness.tools.find((tool) => tool.name === "intercom")!;
    const result = await intercomTool.execute("send-ambiguous-disconnected", {
      action: "send",
      to: "planner",
      message: "Should not deliver.",
    }, new AbortController().signal, undefined, harness.ctx);

    assert.equal(result.details?.delivered, false);
    assert.equal(result.details?.delivery, "failed");
    assert.equal(result.details?.code, "E_AMBIGUOUS_TARGET");
    assert.equal(result.details?.retryable, false);
    assert.equal(result.details?.outcomeKnown, true);
    assert.match(result.content[0]?.text ?? "", /Multiple disconnected sessions named/);

    const pending = await intercomTool.execute("pending-after-failure", { action: "pending" }, new AbortController().signal, undefined, harness.ctx);
    assert.match(pending.content[0]?.text ?? "", /delivery-failure-ask-1/);
  } finally {
    await harness.emitLifecycle("session_shutdown");
    await cleanup();
  }
});

test("legacy unmarked sends wake a reply-driven receiver once without inventing an ask", { concurrency: false }, async () => {
  await withIntercomConfig({ inboundTrigger: "replies" }, async () => {
    const { default: register } = await import("./index.ts");
    const fixture = await setupClients();
    const harness = createExtensionHarness("legacy-wake-worker", { hasUI: true });
    const legacy = await connectRawRegistered("legacy-sender", "legacy-sender");
    try {
      register(harness.pi as never);
      await harness.emitLifecycle("session_start");
      const receiver = await waitForSessionByName(fixture.planner, "legacy-wake-worker");
      const send = () => legacy.writeMessage(legacy.socket, {
        type: "send", to: receiver.id,
        message: { id: "legacy-unmarked-task", timestamp: 1, content: { text: "Continue the assigned task" } },
      });
      send();
      await waitForCondition(() => harness.sentMessages.length === 1, "legacy task injection");
      assert.equal((harness.sentMessages[0].message.details as { message: Message }).message.wake, undefined);
      assert.equal(nativeWakeCount(harness), 1, "omitted wake retains the pre-upgrade sender contract");
      assert.deepEqual(await fixture.planner.listPendingAsks(), [], "legacy compatibility must not manufacture a blocking ask");
      await harness.emitLifecycle("agent_start");
      await harness.emitLifecycle("agent_end");
      send();
      await new Promise((resolve) => setTimeout(resolve, 30));
      assert.equal(harness.sentMessages.length, 1, "legacy replay is still deduplicated");
      assert.equal(nativeWakeCount(harness), 1);
    } finally {
      legacy.socket.destroy();
      await harness.emitLifecycle("session_shutdown");
      await fixture.cleanup();
    }
  });
});

test("modern outbound sends distinguish quiet context from an explicit task and inferred reply", { concurrency: false }, async () => {
  await withIntercomConfig({ inboundTrigger: "replies" }, async () => {
    const { default: register } = await import("./index.ts");
    const fixture = await setupClients();
    const harness = createExtensionHarness("modern-wake-sender", { hasUI: true });
    try {
      register(harness.pi as never);
      await harness.emitLifecycle("session_start");
      const sender = await waitForSessionByName(fixture.planner, "modern-wake-sender");
      const tool = harness.tools.find((entry) => entry.name === "intercom")!;
      for (const wake of [undefined, true, false]) {
        const received = once(fixture.planner, "message") as Promise<[SessionInfo, Message]>;
        const result = await tool.execute("modern-send", {
          action: "send", to: fixture.planner.sessionId, message: "Context or task",
          ...(wake === undefined ? {} : { wake }),
        }, new AbortController().signal, undefined, harness.ctx);
        const message = (await received)[1];
        assert.equal(message.wakeProtocol, 1, "new status sends must not look like legacy implicit tasks");
        assert.equal(message.wake, wake);
        assert.equal(result.details?.attention, wake ? "wake_requested" : "context_only");
        assert.match(result.content.map((block) => block.text).join("\n"), wake ? /not.*started|not.*execution/i : /context.only/i);
      }
      await fixture.planner.send(sender.id, { messageId: "modern-inferred-ask", text: "Ready?", expectsReply: true });
      await waitForCondition(() => harness.sentMessages.length === 1, "pending ask injection");
      const received = once(fixture.planner, "message") as Promise<[SessionInfo, Message]>;
      const reply = await tool.execute("modern-inferred-reply", {
        action: "send", to: fixture.planner.sessionId, message: "Ready.",
      }, new AbortController().signal, undefined, harness.ctx);
      const message = (await received)[1];
      assert.equal(message.replyTo, "modern-inferred-ask");
      assert.equal(message.wake, true, "an inferred reply remains actionable");
      assert.equal(reply.details?.attention, "wake_requested");
    } finally {
      await harness.emitLifecycle("session_shutdown");
      await fixture.cleanup();
    }
  });
});

test("never policy suppresses legacy unmarked messages as well as explicit wake", { concurrency: false }, async () => {
  await withIntercomConfig({ inboundTrigger: "never" }, async () => {
    const { default: register } = await import("./index.ts");
    const fixture = await setupClients();
    const harness = createExtensionHarness("legacy-never-worker", { hasUI: true });
    try {
      register(harness.pi as never);
      await harness.emitLifecycle("session_start");
      const receiver = await waitForSessionByName(fixture.planner, "legacy-never-worker");
      await fixture.planner.send(receiver.id, { text: "Legacy task" });
      await fixture.planner.send(receiver.id, { text: "Explicit task", wake: true });
      await waitForCondition(() => harness.sentMessages.length === 2, "never-policy injections");
      assert.deepEqual(harness.userMessages, []);
      assert.ok(harness.sentMessages.every((entry) => entry.options?.triggerTurn === false));
    } finally {
      await harness.emitLifecycle("session_shutdown");
      await fixture.cleanup();
    }
  });
});

test("modern CLI status sends carry explicit wake protocol metadata", { concurrency: false }, async () => {
  const fixture = await setupClients();
  try {
    const received = once(fixture.planner, "message") as Promise<[SessionInfo, Message]>;
    const code = await runCli(["send", "--to", fixture.planner.sessionId!, "--text", "Status only"], {
      client: new IntercomClient(), out: { write() {} }, err: { write() {} },
    });
    assert.equal(code, 0);
    const message = (await received)[1];
    assert.equal(message.wakeProtocol, 1);
    assert.equal(message.wake, undefined);
  } finally {
    await fixture.cleanup();
  }
});

test("prefix fallback ask cannot steal or reject a concurrent exact-target waiter", { concurrency: false, timeout: 15000 }, async (t) => {
  const { default: register } = await import("./index.ts");
  const { planner, orchestrator, cleanup } = await setupClients();
  const harness = createExtensionHarness("prefix-waiter-worker");
  let release!: () => void;
  const barrier = new Promise<void>((resolve) => { release = resolve; });
  let entered!: () => void;
  const paused = new Promise<void>((resolve) => { entered = resolve; });
  const controllers = [new AbortController(), new AbortController()];
  const pending: Array<Promise<CapturedToolResult>> = [];
  try {
    register(harness.pi as never);
    await harness.emitLifecycle("session_start");
    const worker = await waitForSessionByName(orchestrator, "prefix-waiter-worker");
    const originalList = IntercomClient.prototype.listSessions;
    const originalSend = IntercomClient.prototype.send;
    let pauseFallback = false;
    t.mock.method(IntercomClient.prototype, "send", async function (this: InstanceType<typeof IntercomClient>, ...args: Parameters<InstanceType<typeof IntercomClient>["send"]>) {
      const result = await originalSend.apply(this, args);
      if (this.sessionId === worker.id && args[0] === "plan" && result.code === "E_TARGET_NOT_FOUND") pauseFallback = true;
      return result;
    });
    t.mock.method(IntercomClient.prototype, "listSessions", async function (this: InstanceType<typeof IntercomClient>) {
      const sessions = await originalList.call(this);
      if (this.sessionId === worker.id && pauseFallback) { pauseFallback = false; entered(); await barrier; }
      return sessions;
    });
    const orphans: Message[] = [];
    planner.on("message", (_from, message) => { orphans.push(message); });
    const tool = harness.tools.find((entry) => entry.name === "intercom")!;
    const first = tool.execute("prefix-first", { action: "ask", to: "plan", message: "Prefix question" }, controllers[0].signal, undefined, harness.ctx);
    pending.push(first);
    await paused;
    const exactReceived = once(orchestrator, "message") as Promise<[SessionInfo, Message]>;
    const second = tool.execute("exact-second", { action: "ask", to: orchestrator.sessionId, message: "Exact question" }, controllers[1].signal, undefined, harness.ctx);
    pending.push(second);
    const [from, question] = await exactReceived;
    release();
    const refused = await first;
    assert.equal(refused.details?.error, true);
    assert.match(refused.content[0]?.text ?? "", /Already waiting/);
    assert.equal(orphans.length, 0, "failed waiter registration must not send an orphan prefix ask");
    await orchestrator.send(from.id, { text: "Exact answer", replyTo: question.id });
    const answered = await second;
    assert.notEqual(answered.details?.error, true, "a prefix retry must not reject the other request's waiter");
    assert.match(answered.content[0]?.text ?? "", /Exact answer/);
  } finally {
    release(); controllers.forEach((controller) => controller.abort());
    await Promise.allSettled(pending);
    t.mock.restoreAll();
    await harness.emitLifecycle("session_shutdown");
    await cleanup();
  }
});

test("unique name prefix send infers the resolved peer's sole pending ask and wake intent", { concurrency: false, timeout: 15000 }, async () => {
  await withIntercomConfig({ inboundTrigger: "replies" }, async () => {
    const { default: register } = await import("./index.ts");
    const { planner, orchestrator, cleanup } = await setupClients();
    const harness = createExtensionHarness("prefix-infer-worker");
    try {
      register(harness.pi as never);
      await harness.emitLifecycle("session_start");
      const worker = await waitForSessionByName(orchestrator, "prefix-infer-worker");
      const askId = "prefix-inference-ask";
      await planner.send(worker.id, { messageId: askId, text: "Ready?", expectsReply: true });
      await waitForCondition(() => harness.sentMessages.length === 1, "pending prefix ask injection");
      const received = once(planner, "message") as Promise<[SessionInfo, Message]>;
      const tool = harness.tools.find((entry) => entry.name === "intercom")!;
      const result = await tool.execute("prefix-inferred-send", { action: "send", to: "plan", message: "Ready." }, new AbortController().signal, undefined, harness.ctx);
      const message = (await received)[1];
      assert.equal(message.replyTo, askId);
      assert.equal(message.wake, true);
      assert.equal(result.details?.replyTo, askId);
      assert.equal(result.details?.attention, "wake_requested");
      const sent = harness.entries.find((entry) => entry.type === "intercom_sent")?.data as { to: string; message: Message };
      assert.equal(sent.to, "planner");
      assert.equal(sent.message.replyTo, askId);
      assert.equal(sent.message.wake, true);
      const pending = await tool.execute("prefix-pending", { action: "pending" }, new AbortController().signal, undefined, harness.ctx);
      assert.equal(pending.content[0]?.text, "No unresolved inbound asks.");
    } finally { await harness.emitLifecycle("session_shutdown"); await cleanup(); }
  });
});

test("runtime metadata reaches roster and messages without changing authored text or wake", { concurrency: false }, async () => {
  const { default: register } = await import("./index.ts");
  const { LOADED_INTERCOM_VERSION } = await import("./runtime-version.ts");
  const fixture = await setupClients();
  const harness = createExtensionHarness("runtime-metadata-worker");
  try {
    register(harness.pi as never);
    await harness.emitLifecycle("session_start");
    const self = await waitForSessionByName(fixture.planner, "runtime-metadata-worker");
    assert.equal(self.intercomVersion, LOADED_INTERCOM_VERSION);
    const received = once(fixture.planner, "message") as Promise<[SessionInfo, Message]>;
    const tool = harness.tools.find((item) => item.name === "intercom")!;
    await tool.execute("runtime-send", { action: "send", to: fixture.planner.sessionId, message: "Exact authored text", wake: false }, new AbortController().signal, undefined, harness.ctx);
    const message = (await received)[1];
    assert.equal(message.content.text, "Exact authored text");
    assert.equal(message.intercomVersion, LOADED_INTERCOM_VERSION);
    assert.equal(message.wake, false);
    const status = await tool.execute("runtime-status", { action: "status" }, new AbortController().signal, undefined, harness.ctx);
    assert.match(status.content[0].text, new RegExp(`Loaded runtime: Intercom ${LOADED_INTERCOM_VERSION}`));
    assert.match(status.content[0].text, new RegExp(`Broker runtime: Intercom ${LOADED_INTERCOM_VERSION}`));
    assert.match(status.content[0].text, /Maintenance: coreIdle=/);
    const maintenance = status.details?.maintenance as Record<string, unknown>;
    assert.equal(maintenance.loadedVersion, LOADED_INTERCOM_VERSION);
    assert.equal(maintenance.children, "unknown");
    assert.equal(maintenance.reload, "manual_after_child_and_task_checkpoint");
    const roster = await tool.execute("runtime-list", { action: "list" }, new AbortController().signal, undefined, harness.ctx);
    assert.match(roster.content[0].text, /Intercom unknown/);
  } finally { await harness.emitLifecycle("session_shutdown"); await fixture.cleanup(); }
});

test("cwd targeting uses current known peer runtime without an unknown upgrade hint", { concurrency: false }, async () => {
  const { default: register } = await import("./index.ts");
  const { LOADED_INTERCOM_VERSION } = await import("./runtime-version.ts");
  const fixture = await setupClients(); const peer = new IntercomClient();
  const harness = createExtensionHarness("cwd-version-sender");
  try {
    register(harness.pi as never); await harness.emitLifecycle("session_start");
    await waitForSessionByName(fixture.planner, "cwd-version-sender");
    await peer.connect({ name: "cwd-version-peer", cwd: "/synthetic-version-cwd", model: "fixture", pid: process.pid, startedAt: Date.now(), lastActivity: Date.now(), intercomVersion: LOADED_INTERCOM_VERSION });
    const tool = harness.tools.find(item => item.name === "intercom")!;
    const result = await tool.execute("cwd-version", { action: "send", cwd: "/synthetic-version-cwd", message: "Unchanged", wake: false }, new AbortController().signal, undefined, harness.ctx);
    assert.equal(result.details?.delivered, true);
    assert.equal(result.details?.runtimeUpgradeAdvice, undefined);
    assert.ok(result.content.every(block => !block.text.includes("runtime is unknown")));
  } finally { await peer.disconnect().catch(() => undefined); await harness.emitLifecycle("session_shutdown"); await fixture.cleanup(); }
});

test("newer peer advice adds no extra wake and is bounded per version", { concurrency: false }, async () => {
  await withIntercomConfig({ inboundTrigger: "replies" }, async () => {
    const { default: register } = await import("./index.ts");
    const fixture = await setupClients();
    const sender = new IntercomClient();
    const notices: string[] = [];
    const harness = createExtensionHarness("runtime-advice-worker", { hasUI: true, ui: { notify: (message: string) => notices.push(message) } });
    try {
      register(harness.pi as never);
      await harness.emitLifecycle("session_start");
      const self = await waitForSessionByName(fixture.planner, "runtime-advice-worker");
      await sender.connect({ name: "newer-runtime", cwd: repoDir, model: "fixture", pid: process.pid, startedAt: Date.now(), lastActivity: Date.now(), intercomVersion: "99.0.0-fork.1" });
      for (let i = 0; i < 2; i++) await sender.send(self.id, { text: `Status ${i}`, wake: false });
      await waitForCondition(() => harness.sentMessages.filter(item => item.message.customType === "intercom_message").length === 2, "versioned status injection");
      const advice = notices.filter(message => message.includes("safe idle"));
      assert.equal(advice.length, 1);
      assert.equal(harness.sentMessages.filter(item => item.message.customType === "intercom-runtime-advisory").length, 0);
      assert.deepEqual(harness.userMessages, []);
      assert.ok(harness.sentMessages.every(item => item.options?.triggerTurn === false));
    } finally { await sender.disconnect().catch(() => undefined); await harness.emitLifecycle("session_shutdown"); await fixture.cleanup(); }
  });
});

function freezeRendererFixture<T>(value: T): T {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) freezeRendererFixture(child);
    Object.freeze(value);
  }
  return value;
}

function rendererMessage(id?: string): Parameters<MessageRenderer>[0] {
  return freezeRendererFixture({
    role: "custom", customType: "intercom_message", content: "unchanged synthetic context", display: true, timestamp: 0,
    details: {
      from: { id: "synthetic-sender", name: "synthetic", cwd: "/synthetic", model: "test", pid: 1, startedAt: 0, lastActivity: 0 },
      message: { ...(id === undefined ? {} : { id }), timestamp: 0, content: { text: "Preview " + "long body words ".repeat(40) + "RENDERER_TAIL" } },
      replyCommand: "intercom reply",
    },
  });
}

function rendererClick(component: Component, y = 0) {
  const event: TuiMouseEvent = { type: "click", button: "left", x: 4, y, screenX: 4, screenY: y + 1, width: 100, height: component.render(100).length, shift: false, alt: false, ctrl: false, clickCount: 1 };
  return component.handleMouse?.(event);
}

function rendererExpanded(component: Component): boolean {
  return component.render(100).join("\n").includes("RENDERER_TAIL");
}

async function registeredIntercomRenderer() {
  const { default: factory } = await import("./index.ts");
  const harness = createExtensionHarness();
  factory(harness.pi as never);
  const renderer = harness.messageRenderers.get("intercom_message");
  assert.ok(renderer, "official factory registered the renderer");
  return { harness, renderer };
}

test("registered inline renderer retains local choice across child rebuild and resize without mutating frozen details", async () => {
  const { renderer, harness } = await registeredIntercomRenderer();
  const message = rendererMessage();
  const snapshot = structuredClone(message);
  const child = renderer(message, { expanded: false, outputPad: 1 }, renderTheme as never)!;
  assert.ok(child instanceof InlineMessageComponent);
  rendererClick(child, 1);
  const rebuilt = renderer(message, { expanded: false, outputPad: 1 }, renderTheme as never)!;
  assert.equal(rendererExpanded(rebuilt), true, "same outer message retains local expansion after callback rebuild");
  for (const width of [1, 2, 30, 120]) rebuilt.render(width);
  rebuilt.invalidate();
  assert.equal(rendererExpanded(rebuilt), true);
  assert.deepEqual(message, snapshot);
  assert.deepEqual(harness.entries, []);
  assert.deepEqual(harness.sentMessages, []);
});

test("registered inline renderer resets local choice permanently on rapid global false true false callbacks", async () => {
  const { renderer } = await registeredIntercomRenderer();
  const message = rendererMessage();
  const child = renderer(message, { expanded: false, outputPad: 1 }, renderTheme as never)!;
  rendererClick(child);
  // Deliberately do not render either callback result between the global changes.
  renderer(message, { expanded: true, outputPad: 1 }, renderTheme as never);
  const collapsed = renderer(message, { expanded: false, outputPad: 1 }, renderTheme as never)!;
  assert.equal(rendererExpanded(collapsed), false, "final global false clears the old local expansion");
  rendererClick(collapsed);
  assert.equal(rendererExpanded(renderer(message, { expanded: false, outputPad: 1 }, renderTheme as never)!), true, "new local choice survives rebuild after the reset");
  renderer(message, { expanded: true, outputPad: 1 }, renderTheme as never);
  const expanded = renderer(message, { expanded: true, outputPad: 1 }, renderTheme as never)!;
  rendererClick(expanded);
  assert.equal(rendererExpanded(renderer(message, { expanded: true, outputPad: 1 }, renderTheme as never)!), false, "local collapse is independent of global true");
  renderer(message, { expanded: false, outputPad: 1 }, renderTheme as never);
  assert.equal(rendererExpanded(renderer(message, { expanded: true, outputPad: 1 }, renderTheme as never)!), true, "global round trip also clears local collapse");
});

test("registered inline renderer isolates outer messages with duplicate or missing envelope ids and factory runtimes", async () => {
  const { renderer } = await registeredIntercomRenderer();
  const otherRuntime = await registeredIntercomRenderer();
  for (const id of ["duplicate-id", undefined]) {
    const a = rendererMessage(id);
    const b = rendererMessage(id);
    const childA = renderer(a, { expanded: false, outputPad: 1 }, renderTheme as never)!;
    const childB = renderer(b, { expanded: false, outputPad: 1 }, renderTheme as never)!;
    rendererClick(childA, 2);
    assert.equal(rendererExpanded(childA), true, `${id}: A expands`);
    assert.equal(rendererExpanded(childB), false, `${id}: B stays collapsed`);
    assert.equal(rendererExpanded(renderer(b, { expanded: false, outputPad: 1 }, renderTheme as never)!), false);
    assert.equal(rendererExpanded(otherRuntime.renderer(a, { expanded: false, outputPad: 1 }, renderTheme as never)!), false, "another factory does not inherit A's choice");
    assert.equal(rendererExpanded(renderer(a, { expanded: false, outputPad: 1 }, renderTheme as never)!), true);
  }
  assert.equal(rendererExpanded(renderer(rendererMessage(), { expanded: true, outputPad: 1 }, renderTheme as never)!), true, "new outer message starts with current global value");
});

test("registered inline renderer follows real CustomMessageComponent rebuild and no-frame global reset lifecycle", async () => {
  const { renderer } = await registeredIntercomRenderer();
  // Use the real host wrapper; only its palette is synthetic.
  const { CustomMessageComponent, Theme } = await import("@earendil-works/pi-coding-agent");
  const sdkDist = path.dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent")));
  const { setThemeInstance } = await import(pathToFileURL(path.join(sdkDist, "modes/interactive/theme/theme.js")).href);
  // Built-in theme parsing in the locked SDK requires a separately registered
  // color resolver. This test uses a real in-memory Theme and restores globals.
  const keys = [Symbol.for("@earendil-works/pi-coding-agent:theme"), Symbol.for("@mariozechner/pi-coding-agent:theme")];
  const previous = keys.map((key) => Object.getOwnPropertyDescriptor(globalThis, key));
  const palette = { toolTitle: 32, text: 33, muted: 34, dim: 35, thinkingXhigh: 36 };
  setThemeInstance(new Theme(palette as never, { selectedBg: 0 } as never, "256color"));
  try {
    const message = rendererMessage();
    const snapshot = structuredClone(message);
    let child: Component | undefined;
    const children: Component[] = [];
    const capture: MessageRenderer = (entry, options, theme) => {
      child = renderer(entry, options, theme);
      assert.ok(child instanceof InlineMessageComponent, "host uses the actual registered inline child");
      children.push(child);
      return child;
    };
    const host = new CustomMessageComponent(message, capture);
    assert.ok(child);
    rendererClick(child, 1);
    host.setOutputPad(2);
    assert.equal(rendererExpanded(host), true, "outputPad rebuild preserves local choice");
    assert.notEqual(children[0], children[1], "real host actually rebuilt its child");
    const beforeTheme = host.render(100).join("\n");
    setThemeInstance(new Theme({ ...palette, text: 97 } as never, { selectedBg: 0 } as never, "256color"));
    host.invalidate();
    assert.equal(rendererExpanded(host), true, "theme invalidation rebuild preserves choice");
    assert.notEqual(host.render(100).join("\n"), beforeTheme, "rebuilt child uses the new theme");
    host.render(32);
    assert.equal(rendererExpanded(host), true, "resize preserves choice");
    host.setExpanded(true);
    host.setExpanded(false);
    assert.equal(rendererExpanded(host), false, "two global updates without a frame discard old choice");
    host.invalidate();
    assert.equal(rendererExpanded(host), false, "discarded local expansion cannot resurrect");
    assert.deepEqual(message, snapshot);
    const reconstructed = new CustomMessageComponent(structuredClone(message), capture);
    assert.equal(rendererExpanded(reconstructed), false, "full reconstruction defaults to host global state");
  } finally {
    keys.forEach((key, index) => {
      const descriptor = previous[index];
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    });
  }
});
