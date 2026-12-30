import { createOpenAICompatible } from "@ai-sdk/openai-compatible"
import {
  createUIMessageStream,
  createUIMessageStreamResponse,
  generateText,
  isStepCount,
  type LanguageModel,
  type LanguageModelUsage,
  NoObjectGeneratedError,
  Output,
  streamText,
} from "ai"
import { z } from "zod"
import { assertSameOrigin, requireExistingVisitor } from "../db/auth.server.ts"
import {
  errorResponse,
  getDefaultService,
  type InflightProgress,
  type InflightRef,
  jsonResponse,
  mapErrorToResponse,
  REPAIR_STARTED,
  readJsonBody,
  type VersionsService,
  VersionsServiceError,
} from "../db/versions.server.ts"
import {
  MAX_APP_FILE_BYTES,
  verifyAndApplyComponentPatch,
} from "../editor/validation.ts"
import { getModelEnv, isComponentsFeatureEnabled } from "../lib/env.server.ts"
import type {
  ChatJsonFallbackResponse,
  ChatStreamEvent,
  ProposalStreamData,
} from "../types/api.ts"
import type {
  PublicMessage,
  PublicMessagePart,
  ServerExecutionRecord,
  StagedProposal,
  VersionSnapshot,
} from "../types/project.ts"
import type { ChatRequest, Decision, RepairRequest } from "../types/protocol.ts"
import {
  buildAgentContext,
  buildDecisionPrompt,
  ContextLimitError,
} from "./context.ts"
import { diagnosticSchema } from "./diagnostics.ts"
import { toolPolicy } from "./policy.ts"
import {
  decisionInstructions,
  decisionOutputSchema,
  executionInstructions,
} from "./prompts.ts"
import {
  createToolSession,
  getDiagnostics,
  InvalidToolBatchError,
} from "./tools.ts"

const requestKeys = { projectId: z.uuid(), requestId: z.uuid() }
const selectionFields = {
  sourceKey: z.uuid(),
  start: z.int().nonnegative(),
  end: z.int().positive(),
  originalSource: z.string().min(1).max(MAX_APP_FILE_BYTES),
}
const identifier = z.string().min(1).max(128)
export const chatBodySchema = z
  .strictObject({
    ...requestKeys,
    baseVersionId: z.uuid().nullable(),
    message: z
      .string()
      .max(4000)
      .trim()
      .min(1)
      .refine((value) => !value.includes("\0") && !/\p{Cs}/u.test(value)),
    readOnly: z.boolean().optional(),
    selection: z
      .discriminatedUnion("kind", [
        z.strictObject({
          ...selectionFields,
          kind: z.literal("element"),
          elementId: identifier,
          scope: z.enum(["single", "all-matching"]),
        }),
        z.strictObject({
          ...selectionFields,
          kind: z.literal("component"),
          componentId: identifier,
          componentName: identifier,
          scope: z.literal("all-matching"),
        }),
      ])
      .optional(),
  })
  .refine(
    ({ selection, baseVersionId }) => !selection || baseVersionId !== null
  )
export const repairBodySchema = z.strictObject({
  ...requestKeys,
  baseVersionId: z.uuid().nullable(),
  attempt: z.literal(0),
  candidateId: identifier,
  diagnostic: diagnosticSchema,
})
export const cancelBodySchema = z.strictObject(requestKeys)

const controllers = new Map<string, AbortController>()
function key(input: { projectId: string; requestId: string }) {
  return `${input.projectId}:${input.requestId}`
}

function configuredModel() {
  const { modelId, ...options } = getModelEnv()
  return createOpenAICompatible({
    name: "app-builder",
    ...options,
    includeUsage: true,
    supportsStructuredOutputs: true,
  })(modelId)
}

export type AgentDependencies = {
  service?: VersionsService
  model?: LanguageModel
  maxContextBytes?: number
}

type Run = {
  ref: InflightRef
  execution: ServerExecutionRecord
  history: PublicMessage[]
  baseVersion: VersionSnapshot | null
  readOnly: boolean
  service: VersionsService
  model: LanguageModel
  maxContextBytes?: number
}

type EventPayload =
  | Exclude<PublicMessagePart, { type: "text" }>
  | { type: "data-proposal"; data: ProposalStreamData }
  | { type: "text-start" | "text-end"; id: string }
  | { type: "text-delta"; id: string; delta: string }
  | { type: "finish" }

type Send = (part: EventPayload) => void

function failure(error: unknown, signal: AbortSignal) {
  if (signal.aborted)
    return {
      reason: "EXECUTION_TIMEOUT",
      message: "本轮请求已超时，请重新生成。",
    }
  if (error instanceof ContextLimitError)
    return { reason: "CONTEXT_LIMIT", message: error.message }
  if (error instanceof InvalidToolBatchError)
    return { reason: "INVALID_TOOL_BATCH", message: error.message }
  if (error instanceof VersionsServiceError)
    return { reason: error.code, message: error.message }
  if (NoObjectGeneratedError.isInstance(error))
    return {
      reason: "INVALID_DECISION",
      message: "无法确定本轮意图，请补充需求后重试。",
    }
  if (
    error &&
    typeof error === "object" &&
    "statusCode" in error &&
    (error.statusCode === 429 || error.statusCode === 402)
  ) {
    return {
      reason: "MODEL_RATE_LIMITED",
      message: "模型请求受限或额度不足，请稍后重试。",
    }
  }
  return { reason: "MODEL_ERROR", message: "本轮生成失败，请稍后重试。" }
}

async function executeTurn(run: Run, send: Send, signal: AbortSignal) {
  const { model, service, ref, execution, baseVersion, readOnly, history } = run
  const { projectId, requestId, attempt } = ref
  const selection = execution.boundSelection
  const message = execution.originalPrompt
  const repair = attempt === 1
  let pending: InflightProgress = {}
  let started: number | undefined
  let textStarted = false
  const appendText = (delta: string) => {
    if (!textStarted) send({ type: "text-start", id: requestId })
    textStarted = true
    send({ type: "text-delta", id: requestId, delta })
  }
  const finishText = () => {
    if (textStarted) send({ type: "text-end", id: requestId })
    textStarted = false
  }
  const reserveCall = async () => {
    signal.throwIfAborted()
    await service.updateInflightProgress(ref, {
      ...pending,
      reserveModelCall: true,
    })
    pending = {}
    signal.throwIfAborted()
    started = performance.now()
  }
  const account = (usage?: LanguageModelUsage) => {
    if (started === undefined) return
    pending.durationMs = Math.round(performance.now() - started)
    pending.inputTokens = usage?.inputTokens
    pending.outputTokens = usage?.outputTokens
    started = undefined
  }
  const answer = async (text: string) => {
    signal.throwIfAborted()
    await service.completeReadOnlyTurn(ref, text, pending)
    if (!textStarted) appendText(text)
    finishText()
    send({ type: "data-status", data: { status: "answered" } })
  }
  try {
    if (!message) throw new InvalidToolBatchError()
    let decision: Decision
    if (repair) {
      send({
        type: "data-repair",
        data: { attempt: 1, state: "repairing", message: REPAIR_STARTED },
      })
      if (execution.intent !== "create" && execution.intent !== "update")
        throw new InvalidToolBatchError()
      decision = { intent: execution.intent, steps: execution.plan ?? [] }
    } else if (readOnly) {
      decision = { intent: "answer" }
    } else {
      await reserveCall()
      const result = await generateText({
        model,
        maxRetries: 0,
        maxOutputTokens: 512,
        abortSignal: signal,
        instructions: decisionInstructions,
        prompt: buildDecisionPrompt(message, history, !!baseVersion, selection),
        output: Output.object({ schema: decisionOutputSchema }),
      })
      account(result.usage)
      decision = result.output.decision
    }
    const { intent } = decision
    pending.intent = intent
    if (decision.intent === "clarify") return await answer(decision.question)
    const policy = toolPolicy(
      intent,
      execution.targetKind,
      !!baseVersion,
      isComponentsFeatureEnabled(),
      readOnly,
      repair
    )
    if (intent !== "answer" && !policy.write) {
      if (repair) throw new InvalidToolBatchError()
      return await answer(
        "该操作与项目或选区状态不符，请检查当前版本与引用后重新说明需求。"
      )
    }
    if (!repair && decision.intent !== "answer") {
      const plan = {
        type: "data-plan",
        data: { intent, steps: decision.steps },
      } as const
      pending.plan = decision.steps
      pending.parts = [plan]
      send(plan)
    }
    // Global writes already require readApp. Offer the optional directory read
    // for component requests, otherwise keep the fourth call free for repair.
    if (
      !repair &&
      intent === "update" &&
      policy.write === "writeApp" &&
      !/组件|目录|页面|component|\bpages?\b/iu.test(message)
    )
      policy.reads = ["readApp"]
    const calledReads = new Set<string>()
    const repairContext = repair
      ? getDiagnostics(execution, policy, calledReads, send)
      : undefined
    if (repairContext) pending.parts = [repairContext.part]
    const context = buildAgentContext({
      message,
      intent,
      selection,
      baseVersion,
      parentVersionDiff:
        intent === "answer" && baseVersion
          ? await service.getParentVersionDiff(baseVersion)
          : undefined,
      history,
      repair: repairContext,
      maxContextBytes: run.maxContextBytes,
    })
    const session = createToolSession({
      baseVersion,
      selection,
      policy,
      calledReads,
      availableToolBytes: context.availableToolBytes,
      onRunning: send,
    })
    let proposal: StagedProposal | undefined
    let fault: unknown
    const result = streamText({
      model,
      instructions: executionInstructions,
      prompt: context.prompt,
      maxRetries: 0,
      maxOutputTokens: policy.write ? 32768 : 2048,
      abortSignal: signal,
      tools: session.tools,
      activeTools: session.activeTools(),
      prepareStep: async () => {
        if (fault || proposal) throw new InvalidToolBatchError()
        await reserveCall()
        return { activeTools: session.activeTools() }
      },
      stopWhen: [isStepCount(repair ? 1 : 3), () => Boolean(fault || proposal)],
      onError: ({ error }) => {
        fault ??= error
      },
      onChunk: ({ chunk }) => {
        if (
          chunk.type === "text-delta" &&
          intent === "answer" &&
          !session.activeTools().length &&
          !signal.aborted
        )
          appendText(chunk.text)
      },
      onStepEnd: (step) => {
        account(step.usage)
        // SDK notification callbacks swallow thrown exceptions. Latch any fault
        // so both stopWhen and the final commit gate see the rejected batch.
        try {
          if (
            fault ||
            (step.finishReason !== "stop" && step.finishReason !== "tool-calls")
          )
            throw new InvalidToolBatchError()
          const batch = session.audit(step)
          proposal = batch.proposal
          pending.parts = batch.parts
          for (const part of batch.parts) send(part)
        } catch (error) {
          fault ??= error
          pending.parts = session.fail()
          for (const part of pending.parts)
            if (part.type === "data-tool") send(part)
        }
      },
    })
    await result.consumeStream({
      onError: (error) => {
        fault ??= error
      },
    })
    if (fault) throw fault
    signal.throwIfAborted()
    if (proposal) {
      if (proposal.kind === "component") {
        if (!baseVersion) throw new InvalidToolBatchError()
        // Preview and diagnostic ranges must use the exact declaration that
        // confirmation materializes, including the original header.
        const { replacementSource } = verifyAndApplyComponentPatch(
          baseVersion.files["App.jsx"],
          baseVersion.id,
          proposal.target,
          proposal.componentName,
          proposal.replacementSource
        )
        proposal = { ...proposal, replacementSource }
      }
      const candidate = await service.stageProposal(ref, proposal, pending)
      send({ type: "data-proposal", data: { ref: candidate, proposal } })
      send({ type: "data-status", data: { status: "pending" } })
      return
    }
    const last = await result.finalStep
    if (repair || last.toolCalls.length || !last.text.trim())
      throw new InvalidToolBatchError()
    await answer(last.text)
  } catch (error) {
    account(NoObjectGeneratedError.isInstance(error) ? error.usage : undefined)
    finishText()
    const stopped = failure(error, signal)
    try {
      stopped.reason = await service.failInflightTurn(
        ref,
        stopped.reason,
        stopped.message,
        pending
      )
    } catch {
      // A cancellation or another terminal transition may have won the row lock.
      const current = await service
        .getRequestStatus({ visitorId: ref.visitorId, projectId, requestId })
        .catch(() => null)
      if (
        current &&
        current.attempt === attempt &&
        current.status !== "generating" &&
        current.status !== "repairing"
      ) {
        send({
          type: "data-status",
          data: {
            status: current.status,
            versionId: current.versionId,
            reason: current.stopReason,
          },
        })
        return
      }
    }
    if (repair)
      send({
        type: "data-repair",
        data: {
          attempt: 1,
          state: "failed",
          message: "修复未成功，已保留上个版本。",
        },
      })
    send({ type: "data-status", data: { status: "failed", ...stopped } })
  }
}

function streamTurn(run: Run) {
  const { projectId, requestId, attempt, expiresAt } = run.ref
  const controller = new AbortController()
  const id = key(run.ref)
  controllers.set(id, controller)
  const signal = AbortSignal.any([
    controller.signal,
    AbortSignal.timeout(Math.max(0, Date.parse(expiresAt) - Date.now())),
  ])
  const stream = createUIMessageStream({
    async execute({ writer }) {
      const send: Send = (part) => {
        const event = {
          ...part,
          projectId,
          requestId,
          attempt,
        } satisfies ChatStreamEvent
        writer.write(event)
      }
      try {
        await executeTurn(run, send, signal)
      } finally {
        if (controllers.get(id) === controller) controllers.delete(id)
        send({ type: "finish" })
      }
    },
  })
  return createUIMessageStreamResponse({
    stream,
    headers: { "Cache-Control": "no-store" },
  })
}

async function startChat(
  service: VersionsService,
  visitorId: string,
  input: ChatRequest,
  deps: AgentDependencies
) {
  if (input.selection?.kind === "component" && !isComponentsFeatureEnabled())
    return errorResponse(
      400,
      "COMPONENT_EDIT_DISABLED",
      "组件级编辑功能未启用。"
    )
  const { projectId, requestId, baseVersionId } = input
  const started = await service.beginChatTurn({
    ...input,
    visitorId,
    ensureModel: deps.model ? undefined : getModelEnv,
  })
  if (started.action === "replay") {
    return jsonResponse({
      kind: "replay",
      requestStatus: started.requestStatus,
      assistantMessage: started.assistantMessage,
    } satisfies ChatJsonFallbackResponse)
  }
  return streamTurn({
    service,
    model: deps.model ?? configuredModel(),
    maxContextBytes: deps.maxContextBytes,
    ref: {
      visitorId,
      projectId,
      requestId,
      baseVersionId,
      attempt: 0,
      expiresAt: started.expiresAt,
    },
    execution: started.execution,
    history: started.history,
    baseVersion: started.baseVersion,
    readOnly: !!input.readOnly,
  })
}

async function startRepair(
  service: VersionsService,
  visitorId: string,
  input: RepairRequest,
  deps: AgentDependencies
) {
  const { projectId, diagnostic, ...incoming } = input
  const { requestId, baseVersionId } = incoming
  const claim = await service.claimRepairSlot({
    visitorId,
    projectId,
    incoming,
    diagnostic,
    ensureModel: deps.model ? undefined : getModelEnv,
  })
  if (claim.action === "ignore") {
    const { status, versionId } = await service.getRequestStatus({
      visitorId,
      projectId,
      requestId,
    })
    return jsonResponse({
      kind: "repair-ignored",
      status,
      versionId,
    } satisfies ChatJsonFallbackResponse)
  }
  if (claim.action === "stop") {
    return jsonResponse({
      kind: "repair-stopped",
      status: "failed",
      stopReason: claim.stopReason,
      message:
        claim.stopReason === "RESTORE_NOT_REPAIRABLE"
          ? "历史版本无法自动修复，请选择其他版本或手动修改。"
          : claim.stopReason === "REPAIR_BUDGET_EXHAUSTED"
            ? "本轮修复预算已用完。"
            : "无法将错误归因于本轮修改，已停止自动修复。",
    } satisfies ChatJsonFallbackResponse)
  }
  return streamTurn({
    service,
    model: deps.model ?? configuredModel(),
    maxContextBytes: deps.maxContextBytes,
    ref: {
      visitorId,
      projectId,
      requestId,
      baseVersionId,
      attempt: 1,
      expiresAt: claim.expiresAt,
    },
    execution: claim.execution,
    history: [],
    baseVersion: claim.baseVersion,
    readOnly: false,
  })
}

export async function handleChatPost(
  request: Request,
  operation: "chat" | "repair" | "cancel",
  deps: AgentDependencies = {}
) {
  const origin = assertSameOrigin(request)
  if (!origin.ok)
    return errorResponse(403, origin.reason, "Cross-origin request rejected")
  try {
    const visitor = requireExistingVisitor(request)
    if (!visitor)
      return errorResponse(404, "PROJECT_NOT_FOUND", "Project not found")
    // An escaped selection can be up to six JSON bytes per source byte.
    const raw = await readJsonBody(
      request,
      operation === "chat" ? 8 * MAX_APP_FILE_BYTES : 32 * 1024
    )
    const { visitorId } = visitor
    if (operation === "chat") {
      const input = chatBodySchema.parse(raw)
      return await startChat(
        deps.service ?? getDefaultService(),
        visitorId,
        input,
        deps
      )
    }
    if (operation === "repair") {
      const input = repairBodySchema.parse(raw)
      return await startRepair(
        deps.service ?? getDefaultService(),
        visitorId,
        input,
        deps
      )
    }
    const input = cancelBodySchema.parse(raw)
    const result = await (deps.service ?? getDefaultService()).cancelRequest({
      ...input,
      visitorId,
    })
    if (result.status === "cancelled") controllers.get(key(input))?.abort()
    return jsonResponse(result)
  } catch (error) {
    if (error instanceof z.ZodError)
      return errorResponse(
        400,
        "INVALID_REQUEST_BODY",
        "请求格式无效，请检查消息、选区和版本信息。"
      )
    return mapErrorToResponse(error)
  }
}
