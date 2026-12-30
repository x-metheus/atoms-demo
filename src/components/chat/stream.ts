import { parseJsonEventStream } from "ai"
import { z } from "zod"
import type {
  ApiErrorBody,
  CandidateRef,
  ChatJsonFallbackResponse,
  ChatStreamEvent,
  ChatStreamMeta,
  MessageStatus,
  PendingSaveCandidate,
  ProposalStreamData,
  PublicMessage,
  PublicMessagePart,
  RequestExecutionStatus,
  StagedProposal,
} from "@/types"

const id = z.string().regex(/\S/)
const attempt = z.union([z.literal(0), z.literal(1)])
const status = z.enum([
  "generating",
  "repairing",
  "pending",
  "saved",
  "answered",
  "cancelled",
  "failed",
])
const ref = z.object({
  requestId: id,
  baseVersionId: id.nullable(),
  attempt,
  candidateId: id,
})
const patch = {
  target: z.object({
    baseVersionId: id,
    start: z.int().nonnegative(),
    end: z.int().positive(),
    originalSource: z.string(),
  }),
  replacementSource: z.string().min(1),
  summary: z.string(),
}
const proposal = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("app"),
    title: z.string().optional(),
    files: z.object({ "App.jsx": z.string().min(1), "styles.css": z.string() }),
    summary: z.string(),
  }),
  z.object({
    ...patch,
    kind: z.literal("element"),
    elementId: id,
    scope: z.enum(["single", "all-matching"]),
    change: z.discriminatedUnion("type", [
      z.object({ type: z.literal("text"), text: z.string() }),
      z.object({ type: z.literal("replace"), replacementJsx: z.string() }),
      z.object({
        type: z.literal("style"),
        styles: z.object({
          backgroundColor: z.string().optional(),
          color: z.string().optional(),
          borderRadius: z.number().optional(),
          fontSize: z.number().optional(),
        }),
        prefixIcon: z.literal("plus").optional(),
        text: z.string().optional(),
      }),
    ]),
  }),
  z.object({
    ...patch,
    kind: z.literal("component"),
    componentId: id,
    componentName: id,
  }),
]) satisfies z.ZodType<StagedProposal>

// Only these data parts can enter message history, including replayed messages.
const publicData = [
  z.object({
    type: z.literal("data-plan"),
    data: z.object({
      steps: z.array(z.string()),
      intent: z.enum(["answer", "clarify", "create", "update"]),
    }),
  }),
  z.object({
    type: z.literal("data-tool"),
    data: z.object({
      toolCallId: id,
      toolName: id,
      state: z.enum(["running", "done", "error"]),
      summary: z.string().optional(),
    }),
  }),
  z.object({
    type: z.literal("data-repair"),
    data: z.object({
      attempt: z.literal(1),
      state: z.enum(["repairing", "succeeded", "failed"]),
      message: z.string(),
    }),
  }),
  z.object({
    type: z.literal("data-status"),
    data: z.object({
      status,
      versionId: id.nullish(),
      reason: z.string().optional(),
      message: z.string().optional(),
    }),
  }),
] as const

const candidate = z.object({ ref, proposal })
const streamPart = z.discriminatedUnion("type", [
  ...publicData,
  z.object({ type: z.literal("data-proposal"), data: candidate }),
  z.object({ type: z.literal("text-start"), id: z.string().optional() }),
  z.object({
    type: z.literal("text-delta"),
    id: z.string().optional(),
    delta: z.string(),
  }),
  z.object({ type: z.literal("text-end"), id: z.string().optional() }),
  z.object({ type: z.literal("error"), errorText: z.string() }),
  z.object({ type: z.literal("abort"), reason: z.string().optional() }),
  z.object({ type: z.literal("finish"), finishReason: z.string().optional() }),
])

const jsonResponse = z.union([
  z.object({
    kind: z.literal("replay"),
    requestStatus: ref.extend({
      status,
      candidateId: id.nullable(),
      versionId: id.nullable(),
      proposal: proposal.nullish(),
      stopReason: z.string().optional(),
    }),
    assistantMessage: z
      .object({
        id,
        projectId: id,
        requestId: id,
        role: z.literal("assistant"),
        status,
        versionId: id.nullable(),
        createdAt: z.string(),
        parts: z.array(
          z.discriminatedUnion("type", [
            ...publicData,
            z.object({ type: z.literal("text"), text: z.string() }),
          ])
        ),
      })
      .nullish(),
  }),
  z.object({
    kind: z.literal("repair-ignored"),
    status,
    versionId: id.nullable(),
  }),
  z.object({
    kind: z.literal("repair-stopped"),
    status: z.literal("failed"),
    stopReason: z.string(),
    message: z.string(),
  }),
  z.object({
    error: z.object({ code: id, message: z.string() }),
    status: z.literal("conflict").optional(),
  }),
])

function matchesStream(value: unknown, meta: ChatStreamMeta) {
  if (!value || typeof value !== "object") return true
  return (
    (!("projectId" in value) || value.projectId === meta.projectId) &&
    (!("requestId" in value) || value.requestId === meta.requestId) &&
    (!("attempt" in value) || value.attempt === meta.attempt)
  )
}

/** SSE is delivered incrementally. JSON replays and errors go back to the workspace. */
export async function consumeChatResponse(
  response: Response,
  meta: ChatStreamMeta,
  onEvent: (event: ChatStreamEvent) => void
): Promise<ChatJsonFallbackResponse | ApiErrorBody | null> {
  const contentType = response.headers
    .get("content-type")
    ?.split(";")[0]
    .trim()
    .toLowerCase()
  if (contentType === "application/json") {
    const result = jsonResponse.safeParse(await response.json())
    if (!result.success) throw new Error("无效的对话响应")
    const body = result.data
    if ("kind" in body && body.kind === "replay") {
      const message = body.assistantMessage
      // An idempotent replay can already be on the repair attempt.
      if (
        body.requestStatus.requestId !== meta.requestId ||
        (message &&
          (message.projectId !== meta.projectId ||
            message.requestId !== meta.requestId))
      ) {
        throw new Error("对话响应与当前请求不匹配")
      }
    }
    return body
  }
  if (contentType !== "text/event-stream" || !response.body || !response.ok) {
    throw new Error(`无法读取对话流（HTTP ${response.status}）`)
  }

  // The SDK decodes split UTF-8 characters, SSE framing, keepalives and [DONE].
  const chunks = parseJsonEventStream({
    stream: response.body,
    schema: z.looseObject({ type: z.string() }),
  })
  for await (const chunk of chunks) {
    if (!chunk.success) throw new Error("无效的对话事件")
    const frame = chunk.value
    if (!matchesStream(frame, meta) || !matchesStream(frame.data, meta)) {
      continue
    }
    if (
      ["start", "start-step", "finish-step", "message-metadata"].includes(
        frame.type
      )
    ) {
      continue
    }
    const part = streamPart.safeParse(frame)
    if (!part.success) throw new Error("无效的对话事件")
    const { projectId, requestId, attempt } = meta
    onEvent({ projectId, requestId, attempt, ...part.data })
    if (part.data.type === "finish") break
  }
  return null
}

export type ChatStreamState = ChatStreamMeta & {
  baseVersionId: string | null
  messages: PublicMessage[]
  proposal: ProposalStreamData | null
  previousCandidateId: string | null
  textParts: ReadonlyMap<string, number>
}

/** Bind an existing optimistic or restored assistant row. The workspace owns IDs. */
export function createChatStreamState(
  messages: PublicMessage[],
  {
    projectId,
    requestId,
    attempt,
    baseVersionId,
  }: ChatStreamMeta & Pick<CandidateRef, "baseVersionId">
): ChatStreamState {
  return {
    projectId,
    requestId,
    attempt,
    baseVersionId,
    messages,
    proposal: null,
    previousCandidateId: null,
    textParts: new Map(),
  }
}

export function isTerminalStatus(status: MessageStatus) {
  return (
    status === "saved" ||
    status === "failed" ||
    status === "cancelled" ||
    status === "answered"
  )
}

function matchesBase(proposal: StagedProposal, baseVersionId: string | null) {
  return (
    proposal.kind === "app" || proposal.target.baseVersionId === baseVersionId
  )
}

function upsertPart(
  parts: PublicMessagePart[],
  part: Exclude<PublicMessagePart, { type: "text" }>
) {
  const index = parts.findIndex((item) =>
    part.type === "data-tool"
      ? item.type === "data-tool" &&
        item.data.toolCallId === part.data.toolCallId
      : item.type === part.type
  )
  if (index === -1) parts.push(part)
  else parts[index] = part
}

/** Replace only the matching assistant row. A repair never starts a new turn. */
export function mergeChatStreamEvent(
  state: ChatStreamState,
  { projectId, requestId, attempt, ...event }: ChatStreamEvent
): ChatStreamState {
  if (projectId !== state.projectId || requestId !== state.requestId) {
    return state
  }
  const index = state.messages.findIndex(
    (message) =>
      message.role === "assistant" &&
      message.projectId === state.projectId &&
      message.requestId === state.requestId
  )
  const current = state.messages[index]
  if (!current || isTerminalStatus(current.status)) return state

  const startsRepair =
    attempt === 1 &&
    state.attempt === 0 &&
    current.status === "pending" &&
    ((event.type === "data-repair" && event.data.state === "repairing") ||
      (event.type === "data-status" && event.data.status === "repairing"))
  if (!startsRepair && attempt !== state.attempt) return state

  const next = { ...state }
  const message = { ...current, parts: [...current.parts] }
  if (startsRepair) {
    next.attempt = 1
    next.previousCandidateId = state.proposal?.ref.candidateId ?? null
    next.proposal = null
    next.textParts = new Map()
    message.status = "repairing"
    message.parts = message.parts.filter((part) => part.type !== "data-status")
  }
  const { parts } = message
  switch (event.type) {
    case "text-start":
    case "text-delta":
    case "text-end": {
      const key = event.id ?? ""
      const position = state.textParts.get(key)
      if (event.type === "text-end") {
        const positions = new Map(state.textParts)
        positions.delete(key)
        return { ...state, textParts: positions }
      }
      if (position === undefined) {
        next.textParts = new Map(state.textParts).set(key, parts.length)
        parts.push({
          type: "text",
          text: event.type === "text-delta" ? event.delta : "",
        })
      } else if (event.type === "text-delta") {
        const part = parts[position]
        if (part.type === "text") {
          parts[position] = { type: "text", text: part.text + event.delta }
        }
      }
      break
    }
    case "data-plan":
    case "data-tool":
    case "data-repair": {
      if (
        event.type === "data-repair" &&
        (attempt !== 1 ||
          (message.status === "pending" && event.data.state === "repairing"))
      ) {
        return state
      }
      upsertPart(parts, event)
      break
    }
    case "data-proposal": {
      const { ref, proposal } = event.data
      if (
        next.proposal ||
        !ref.candidateId ||
        ref.candidateId === next.previousCandidateId ||
        ref.requestId !== next.requestId ||
        ref.attempt !== next.attempt ||
        ref.baseVersionId !== next.baseVersionId ||
        !matchesBase(proposal, ref.baseVersionId)
      ) {
        return state
      }
      next.proposal = event.data
      if (message.status !== "pending") {
        message.status = "pending"
        upsertPart(parts, { type: "data-status", data: { status: "pending" } })
      }
      break
    }
    case "abort":
    case "error":
    case "data-status": {
      const data =
        event.type === "data-status"
          ? event.data
          : event.type === "error"
            ? { status: "failed" as const, message: event.errorText }
            : { status: "cancelled" as const, message: event.reason }
      if (
        (data.status === "generating" && message.status !== "generating") ||
        (data.status === "repairing" &&
          (next.attempt !== 1 || message.status === "pending"))
      ) {
        return state
      }
      message.status = data.status
      message.versionId =
        data.status === "saved" ? (data.versionId ?? null) : null
      upsertPart(parts, { type: "data-status", data })
      if (isTerminalStatus(message.status)) {
        next.proposal = null
        next.textParts = new Map()
      }
      break
    }
    case "finish":
      // End of transport is not a save acknowledgement. Recover by GET if needed.
      return { ...state, textParts: new Map() }
  }
  next.messages = [...state.messages]
  next.messages[index] = message
  return next
}

export function planRequestRecovery(
  requestStatus: RequestExecutionStatus,
  currentVersionId: string | null
) {
  const { requestId, status, versionId, baseVersionId } = requestStatus
  switch (status) {
    case "generating":
    case "repairing":
      return { action: "poll", requestId } as const
    case "pending": {
      if (baseVersionId !== currentVersionId) {
        return { action: "stale-conflict" } as const
      }
      const parsed = candidate.safeParse({
        ref: requestStatus,
        proposal: requestStatus.proposal,
      })
      if (
        !parsed.success ||
        !matchesBase(parsed.data.proposal, baseVersionId)
      ) {
        return { action: "invalid-candidate" } as const
      }
      return { action: "verify-candidate", ...parsed.data } as const
    }
    default:
      return { action: "settled", status, versionId } as const
  }
}

/** undefined = no GET yet, null = GET found no such request. Never retry the model. */
export function planSaveRetryAction(
  requestStatus: RequestExecutionStatus | null | undefined,
  pendingSave: PendingSaveCandidate
) {
  const { ref } = pendingSave
  if (requestStatus === undefined) {
    return { action: "query-status", requestId: ref.requestId } as const
  }
  if (
    !requestStatus ||
    requestStatus.requestId !== ref.requestId ||
    requestStatus.baseVersionId !== ref.baseVersionId ||
    requestStatus.attempt !== ref.attempt ||
    requestStatus.candidateId !== ref.candidateId
  ) {
    return {
      action: "discard",
      reason: "STALE_OR_MISMATCHED_CANDIDATE",
    } as const
  }
  if (requestStatus.status === "saved" && requestStatus.versionId) {
    return {
      action: "load-version",
      versionId: requestStatus.versionId,
    } as const
  }
  if (requestStatus.status === "pending") {
    return { action: "resend-confirm", ref } as const
  }
  return {
    action: "discard",
    reason: requestStatus.stopReason ?? requestStatus.status,
  } as const
}
