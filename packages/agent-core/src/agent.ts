import { hasToolCall, stepCountIs, streamText, type LanguageModel, type ModelMessage, type ToolSet } from "ai";
import { loadToolApproval } from "./policy/load";

// THE AGENT LOOP. Ported from sourceplane/ai-slackbot's run-agent.ts (itself
// from vercel-labs/ai-sdk-slackbot): the AI SDK loop with a step cap, every
// tool call gated by the OPA policy, and every tool outcome classified for
// the reply footer. What changed for agentdesk: the prompt, the model, the
// step cap and the tools come from the bot's config; the loop streams (the
// caller edits its Slack message as text arrives); and each step is reported
// so the run can be recorded.

export type GrantMode = "allow" | "approve" | "deny";

export interface Grant {
  mode: GrantMode;
  argConstraints?: Record<string, string>;
}

/** Grants keyed by the tool name the model sees. */
export type Grants = Record<string, Grant>;

export interface AgentRuntimeContext {
  orgId: string;
  projectId: string;
  channelId?: string;
  userId?: string;
  grants: Grants;
  [key: string]: unknown;
}

export type ToolStatus = "used" | "denied" | "failed";

export interface ToolOutcome {
  toolName: string;
  status: ToolStatus;
  reason?: string;
}

export interface RunStep {
  kind: "llm" | "tool" | "approval";
  tool?: string;
  policyDecision?: "allow" | "deny" | "approve";
  durationMs: number;
  /** Truncated, secret-free input/output for the trace view. */
  io?: unknown;
}

export interface PendingApproval {
  approvalId: string;
  toolCallId: string;
  toolName: string;
  input: unknown;
  reason?: string;
}

export interface AgentResult {
  text: string;
  outcomes: ToolOutcome[];
  steps: RunStep[];
  usage: { inputTokens: number; outputTokens: number };
  /** Calls waiting for a person (only with pauseOnApproval). Resume by
   *  calling runAgent with `messages` = the input messages + `responseMessages`
   *  + a tool message of `tool-approval-response` parts. */
  pending: PendingApproval[];
  responseMessages: ModelMessage[];
}

/**
 * What to do with a call the policy says needs a human. AD1 has no approval
 * flow, so the default refuses it with a reason the model relays.
 */
export type ApprovalHandler = (call: { toolName: string; input: unknown; reason?: string }) => Promise<
  { approved: true } | { approved: false; reason: string }
>;

const refuseApproval: ApprovalHandler = async ({ toolName }) => ({
  approved: false,
  reason: `${toolName} needs an approval, and approvals in Slack are not enabled for this bot yet.`,
});

export interface RunAgentInput {
  model: LanguageModel;
  system: string;
  messages: ModelMessage[];
  tools: ToolSet;
  runtimeContext: AgentRuntimeContext;
  maxSteps?: number;
  temperature?: number;
  maxOutputTokens?: number;
  /** Called with the whole text so far, as it grows. */
  onText?: (textSoFar: string) => void | Promise<void>;
  onApproval?: ApprovalHandler;
  /** Stop at an "ask first" call and return it as pending (AD2), instead of
   *  asking onApproval inline. */
  pauseOnApproval?: boolean;
  /** Injected in tests; the bundled WASM policy otherwise. */
  toolApproval?: unknown;
  abortSignal?: AbortSignal;
}

const MAX_IO_CHARS = 2000;

export function redactIo(value: unknown): unknown {
  let s: string;
  try {
    s = typeof value === "string" ? value : JSON.stringify(value);
  } catch {
    s = String(value);
  }
  if (s === undefined) return undefined;
  // Strip anything shaped like a credential before it reaches storage.
  s = s
    .replace(/xox[abprs]-[A-Za-z0-9-]+/g, "xox?-[redacted]")
    .replace(/sk-[A-Za-z0-9_-]{16,}/g, "sk-[redacted]")
    .replace(/(bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi, "$1[redacted]");
  return s.length > MAX_IO_CHARS ? `${s.slice(0, MAX_IO_CHARS)}…[truncated]` : s;
}

export async function runAgent(input: RunAgentInput): Promise<AgentResult> {
  const opa = (input.toolApproval ?? (await loadToolApproval())) as (opts: unknown) => Promise<unknown>;
  const onApproval = input.onApproval ?? refuseApproval;
  const steps: RunStep[] = [];
  const decisions = new Map<string, "allow" | "deny" | "approve">();

  // The policy decides; a "user-approval" answer goes to the approval
  // handler (AD1: refused). The decision is remembered per tool call id so
  // the trace can show it.
  const toolApproval = async (opts: { toolCall: { toolCallId: string; toolName: string; input: unknown } }) => {
    const status = (await opa(opts)) as { type?: string; reason?: string } | string | undefined;
    const type = typeof status === "string" ? status : status?.type;
    const reason = typeof status === "object" ? status?.reason : undefined;
    if (type === "user-approval" && input.pauseOnApproval) {
      decisions.set(opts.toolCall.toolCallId, "approve");
      steps.push({ kind: "approval", tool: opts.toolCall.toolName, policyDecision: "approve", durationMs: 0, io: redactIo({ input: opts.toolCall.input, waiting: "for a person" }) });
      return { type: "user-approval" as const, ...(reason ? { reason } : {}) };
    }
    if (type === "user-approval") {
      decisions.set(opts.toolCall.toolCallId, "approve");
      const started = Date.now();
      const answer = await onApproval({ toolName: opts.toolCall.toolName, input: opts.toolCall.input, ...(reason ? { reason } : {}) });
      steps.push({
        kind: "approval",
        tool: opts.toolCall.toolName,
        policyDecision: "approve",
        durationMs: Date.now() - started,
        io: redactIo({ approved: answer.approved, reason: answer.approved ? undefined : answer.reason }),
      });
      return answer.approved ? { type: "approved" as const } : { type: "denied" as const, reason: answer.reason };
    }
    decisions.set(opts.toolCall.toolCallId, type === "denied" ? "deny" : "allow");
    return (typeof status === "string" ? { type: status } : status) as never;
  };

  let stepStarted = Date.now();
  // The SDK reports a failed model call on the stream, not by throwing, and
  // ends the text with "No output generated" — keep the real cause.
  const streamErrors: unknown[] = [];
  const result = streamText({
    model: input.model,
    system: input.system,
    messages: withoutReplyFooters(input.messages),
    tools: input.tools,
    // A question with buttons ends the turn: the click starts the next one (AD-43).
    stopWhen: [stepCountIs(input.maxSteps ?? 10), hasToolCall("askChoice")],
    ...(input.temperature !== undefined ? { temperature: input.temperature } : {}),
    ...(input.maxOutputTokens !== undefined ? { maxOutputTokens: input.maxOutputTokens } : {}),
    runtimeContext: input.runtimeContext as never,
    toolApproval: toolApproval as never,
    ...(input.abortSignal ? { abortSignal: input.abortSignal } : {}),
    onError: ({ error }: { error: unknown }) => {
      streamErrors.push(error);
    },
    onStepFinish: () => {
      const now = Date.now();
      steps.push({ kind: "llm", durationMs: now - stepStarted });
      stepStarted = now;
    },
  });

  let text = "";
  try {
    for await (const delta of result.textStream) {
      text += delta;
      if (input.onText) await input.onText(text);
    }
    await result.steps;
  } catch (e) {
    if (streamErrors.length) throw new Error(describeModelError(streamErrors[0]), { cause: e });
    throw e;
  }
  if (!text && streamErrors.length) throw new Error(describeModelError(streamErrors[0]));

  const outcomes: ToolOutcome[] = [];
  const allSteps = (await result.steps) ?? [];
  for (const step of allSteps as unknown as { content?: unknown[] }[]) {
    for (const part of (step.content ?? []) as Record<string, any>[]) {
      if (part?.type === "tool-result" || part?.type === "tool-error") {
        const outputType = part.output?.type;
        const failed = part.type === "tool-error" || outputType === "error-text" || outputType === "error-json";
        const reason = failed
          ? String(part.error ?? part.output?.value ?? "unknown error")
          : undefined;
        outcomes.push({ toolName: part.toolName, status: failed ? "failed" : "used", ...(reason ? { reason } : {}) });
        steps.push({
          kind: "tool",
          tool: part.toolName,
          // A tool the model was never given cannot have been allowed: the SDK
          // refused it before any policy ran (AD-23 found the trace said allow).
          policyDecision: decisions.get(part.toolCallId) ?? (input.tools && part.toolName in input.tools ? "allow" : "deny"),
          durationMs: 0,
          io: redactIo({ input: part.input, output: failed ? reason : part.output }),
        });
      } else if (part?.type === "tool-approval-response" && part.approved === false) {
        const toolName = part.toolCall?.toolName ?? "tool";
        outcomes.push({ toolName, status: "denied", reason: part.reason });
        steps.push({
          kind: "tool",
          tool: toolName,
          policyDecision: "deny",
          durationMs: 0,
          io: redactIo({ input: part.toolCall?.input, denied: part.reason }),
        });
      }
    }
  }

  // Calls the run stopped at, waiting for a person.
  const pending: PendingApproval[] = [];
  const calls = new Map<string, { toolName: string; input: unknown }>();
  for (const step of allSteps as unknown as { content?: unknown[] }[]) {
    for (const part of (step.content ?? []) as Record<string, any>[]) {
      if (part?.type === "tool-call") calls.set(part.toolCallId, { toolName: part.toolName, input: part.input });
    }
  }
  for (const step of allSteps as unknown as { content?: unknown[] }[]) {
    for (const part of (step.content ?? []) as Record<string, any>[]) {
      if (part?.type === "tool-approval-request" && !part.isAutomatic) {
        const call = calls.get(part.toolCallId) ?? { toolName: part.toolCall?.toolName ?? "tool", input: part.toolCall?.input };
        pending.push({ approvalId: part.approvalId, toolCallId: part.toolCallId, toolName: call.toolName, input: call.input, ...(part.reason ? { reason: part.reason } : {}) });
      }
    }
  }
  const responseMessages = (((await result.response) as { messages?: ModelMessage[] } | undefined)?.messages ?? []) as ModelMessage[];

  const usage = (await result.totalUsage) as { inputTokens?: number; outputTokens?: number } | undefined;
  return {
    pending,
    responseMessages,
    text: text || ((await result.text) ?? ""),
    outcomes,
    steps,
    usage: { inputTokens: usage?.inputTokens ?? 0, outputTokens: usage?.outputTokens ?? 0 },
  };
}

// The reply footer, upstream's: every tool and its outcome, "🔧 none" when no
// tool ran, so a tool-less (possibly hallucinated) answer is never ambiguous.
export function formatReply(text: string, outcomes: ToolOutcome[]): string {
  const footer =
    outcomes.length > 0 ? `\n\n_🔧 ${[...new Set(outcomes.map(toolLabel))].join(", ")}_` : "\n\n_🔧 none_";
  const answer = toSlackMrkdwn(text);
  const problems = outcomes.filter((o) => o.status !== "used").map((o) => o.reason ?? `${o.toolName} ${o.status}`);
  const anySuccess = outcomes.some((o) => o.status === "used");
  if (problems.length > 0 && !anySuccess) return problems.join("\n") + footer;
  if (problems.length > 0) return [answer, ...problems].join("\n\n") + footer;
  return answer + footer;
}

export function toSlackMrkdwn(text: string): string {
  return text.replace(/\[(.*?)\]\((.*?)\)/g, "<$2|$1>").replace(/\*\*/g, "*");
}

function toolLabel(outcome: ToolOutcome): string {
  if (outcome.status === "used") return outcome.toolName;
  return `${outcome.toolName} (${outcome.status === "denied" ? "blocked by policy" : "failed"})`;
}

/** The first useful line of a model-call failure: provider message, status, cause. */
export function describeModelError(error: unknown): string {
  const e = error as { message?: string; statusCode?: number; responseBody?: string; cause?: unknown; name?: string };
  const parts: string[] = [];
  if (e?.statusCode) parts.push(`HTTP ${e.statusCode}`);
  parts.push(e?.message || String(error));
  if (e?.responseBody) parts.push(String(e.responseBody).slice(0, 200));
  const cause = e?.cause as { message?: string } | undefined;
  if (cause?.message && cause.message !== e?.message) parts.push(`cause: ${cause.message}`);
  return `model call failed: ${parts.join(" — ")}`.slice(0, 400);
}

/** formatReply's "_🔧 …_" footers, at the end of a reply (one or several, from older turns). */
const REPLY_FOOTERS = /(?:\s*\n\s*_🔧 [^\n]*_)+\s*$/u;

/** A past reply as the model wrote it: without the footers formatReply added for people. */
export function stripReplyFooter(text: string): string {
  return text.replace(REPLY_FOOTERS, "").trimEnd();
}

/**
 * AD-31: the playground sends back, and a Slack thread stores, each reply with
 * its "_🔧 none_" footer. Seen in history, the model learned to write the
 * footer itself, and replies came out with two. Strip it from assistant turns.
 */
export function withoutReplyFooters(messages: ModelMessage[]): ModelMessage[] {
  return messages.map((m) => {
    if (m.role !== "assistant") return m;
    if (typeof m.content === "string") return { ...m, content: stripReplyFooter(m.content) };
    if (Array.isArray(m.content)) {
      return { ...m, content: m.content.map((p) => (p.type === "text" ? { ...p, text: stripReplyFooter(p.text) } : p)) } as ModelMessage;
    }
    return m;
  });
}
