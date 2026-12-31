import { z } from "zod"
import { buildCandidateFiles } from "../../editor/candidate.ts"
import { isSelectionStale } from "../../editor/selection.ts"
import type {
  ActiveCandidateRun,
  AppFiles,
  CandidateRef,
  ChatRequest,
  ChatStreamMeta,
  ComponentMapping,
  Diagnostic,
  ExecutionOrigin,
  MessageStatus,
  PendingSaveCandidate,
  PreviewPromotionHandle,
  ProjectDetailResponse,
  ProposalStreamData,
  PublicMessage,
  RepairRequest,
  RequestExecutionStatus,
  RestoreProposalResponse,
  RestoreRequest,
  SelectedTargetDisplay,
  VersionSummary,
  WorkspaceStageStatus,
} from "../../types/index.ts"
import {
  type ChatStreamState,
  consumeChatResponse,
  createChatStreamState,
  isTerminalStatus,
  mergeChatStreamEvent,
  planRequestRecovery,
  planSaveRetryAction,
} from "../chat/stream.ts"

const promptSchema = z.object({
  prompt: z.string().trim().min(1).max(4000),
  requestId: z.uuid(),
  createdAt: z.number(),
})
type PendingPrompt = z.infer<typeof promptSchema>

export function consumePendingPrompt(
  projectId: string,
  browser: Pick<Window, "sessionStorage" | "history">,
  fallback: unknown
): PendingPrompt | undefined {
  const key = `atoms:pending-prompt:${projectId}`
  let stored: unknown
  try {
    const raw = browser.sessionStorage.getItem(key)
    if (raw !== null) {
      browser.sessionStorage.removeItem(key)
      stored = JSON.parse(raw)
    }
  } catch {
    // Storage can be disabled, or a previous entry may have been corrupted.
  }
  if (fallback !== undefined) {
    const { pendingPrompt: _, ...state } = browser.history.state ?? {}
    browser.history.replaceState(state, "")
  }
  return (
    promptSchema.safeParse(stored).data ?? promptSchema.safeParse(fallback).data
  )
}

export function getVersionLabel(
  versions: VersionSummary[],
  versionId: string | null
) {
  const index = versions.findIndex((version) => version.id === versionId)
  return index === -1 ? null : `v${versions.length - index}`
}

export function findUnfinishedAssistant(messages: PublicMessage[]) {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]
    if (message.role === "assistant" && !isTerminalStatus(message.status))
      return message
  }
}

const filesSchema = z.object({
  "App.jsx": z.string(),
  "styles.css": z.string(),
})
const restoreSchema = z.object({
  ref: z.object({
    requestId: z.uuid(),
    baseVersionId: z.uuid().nullable(),
    attempt: z.literal(0),
    candidateId: z.string().min(1),
  }),
  proposal: z.object({
    kind: z.literal("app"),
    title: z.string().optional(),
    files: filesSchema,
    summary: z.string(),
  }),
  sourceVersionId: z.uuid(),
  assistantMessage: z.object({
    id: z.string().min(1),
    projectId: z.uuid(),
    requestId: z.uuid(),
    role: z.literal("assistant"),
    status: z.literal("pending"),
    versionId: z.null(),
    createdAt: z.string(),
    parts: z.array(
      z.discriminatedUnion("type", [
        z.object({ type: z.literal("text"), text: z.string() }),
        z.object({
          type: z.literal("data-status"),
          data: z.object({
            status: z.literal("pending"),
            versionId: z.null().optional(),
            message: z.string().optional(),
            reason: z.string().optional(),
          }),
        }),
      ])
    ),
  }),
}) satisfies z.ZodType<RestoreProposalResponse>
const recoveryOriginSchema = z.object({
  origin: z.enum(["generate", "restore"]).optional(),
})
const confirmationSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("saved"),
    versionId: z.uuid(),
    files: filesSchema,
    title: z.string().optional(),
  }),
  z.object({ status: z.literal("failed") }),
  z.object({ status: z.literal("conflict") }),
])
const cancelSchema = z.object({
  status: z.enum(["saved", "cancelled", "answered", "failed"]),
  versionId: z.uuid().nullable(),
})
const conflictMessage =
  "项目版本已更新，已丢弃过期的修改。请刷新页面后重新选择。"
const disconnectedMessage = "无法确认本轮请求的结果，请检查网络并刷新页面。"
const unauthorizedMessage = "登录状态已过期，请重新登录。"

type WorkspaceState = {
  projectTitle: string
  messages: PublicMessage[]
  versions: VersionSummary[]
  activeVersionId: string | null
  activeFiles: AppFiles | null
  activeRequestId: string | null
  activeCandidate: ActiveCandidateRun | null
  stageStatus: WorkspaceStageStatus
  pendingSave: PendingSaveCandidate | null
  selectedTarget: SelectedTargetDisplay | null
  errorBanner: string | null
  canRetryGenerate: boolean
}

export function buildComponentTarget(
  {
    activeVersionId,
    activeFiles,
  }: Pick<WorkspaceState, "activeVersionId" | "activeFiles">,
  component: ComponentMapping
): SelectedTargetDisplay | null {
  if (
    !activeFiles ||
    component.sourceKey !== activeVersionId ||
    component.kind === "root"
  )
    return null
  const { id, name, start, end } = component
  return {
    selection: {
      kind: "component",
      sourceKey: activeVersionId,
      componentId: id,
      componentName: name,
      start,
      end,
      originalSource: activeFiles["App.jsx"].slice(start, end),
      scope: "all-matching",
    },
    label: `App.jsx › ${name}`,
    repeatedContext: true,
  }
}

type Turn = {
  origin: ExecutionOrigin
  stream: ChatStreamState
  controller: AbortController
  poll?: ReturnType<typeof setTimeout>
  closing?: boolean
  repairRequested?: boolean
}

type WorkspaceData = {
  detail: ProjectDetailResponse
  modelConfigured: boolean
}

function assistantFor(stream: ChatStreamState) {
  return stream.messages.find(
    (row) => row.role === "assistant" && row.requestId === stream.requestId
  )
}

function failureMessage(message?: PublicMessage) {
  const status = message?.parts.find(
    (part) => part.type === "data-status"
  )?.data
  if (status?.reason === "VERSION_CONFLICT") return conflictMessage
  if (status?.reason === "EXECUTION_TIMEOUT")
    return "本轮请求已超时，请重新生成。"
  return status?.message || "本轮请求未完成，请稍后重试。"
}

/** One owner for the stream, its preview callbacks, and all follow-up requests. */
export function createWorkspaceController(
  { detail, modelConfigured }: WorkspaceData,
  promotionRef: { current: PreviewPromotionHandle | null },
  fetcher: typeof fetch = fetch,
  options?: { onUnauthorized?: () => void }
) {
  const projectId = detail.project.id
  const projectUrl = `/api/projects/${projectId}`
  const listeners = new Set<() => void>()
  let active: Turn | null = null
  let state: WorkspaceState = {
    projectTitle: detail.project.title,
    messages: detail.messages,
    versions: detail.versions,
    activeVersionId: detail.project.currentVersionId,
    activeFiles: detail.version?.files ?? null,
    activeRequestId: null,
    activeCandidate: null,
    stageStatus: "idle",
    pendingSave: null,
    selectedTarget: null,
    errorBanner: null,
    canRetryGenerate: detail.messages.at(-1)?.status === "failed",
  }

  function update(patch: Partial<WorkspaceState>) {
    state = { ...state, ...patch }
    for (const notify of listeners) notify()
  }

  function dispose() {
    if (!active) return
    clearTimeout(active.poll)
    active.controller.abort()
    active = null
  }

  function begin(
    requestId: string,
    messages: PublicMessage[],
    status: MessageStatus = "generating",
    origin: ExecutionOrigin = "generate"
  ) {
    const repairing = status === "repairing"
    const turn: Turn = {
      origin,
      controller: new AbortController(),
      stream: createChatStreamState(messages, {
        projectId,
        requestId,
        attempt: repairing ? 1 : 0,
        baseVersionId: state.activeVersionId,
      }),
    }
    active = turn
    update({
      messages,
      activeRequestId: requestId,
      stageStatus:
        status === "pending"
          ? "checking"
          : repairing
            ? "repairing"
            : "generating",
      errorBanner: null,
      canRetryGenerate: false,
    })
    return turn
  }

  function finish(
    turn: Turn,
    status: "failed" | "answered" | "cancelled" | "saved",
    message?: string,
    versionId?: string,
    version?: Pick<
      WorkspaceState,
      "activeVersionId" | "activeFiles" | "versions"
    > & { projectTitle?: string }
  ) {
    if (active !== turn) return
    const { requestId, attempt } = turn.stream
    const { messages } = mergeChatStreamEvent(turn.stream, {
      projectId,
      requestId,
      attempt,
      type: "data-status",
      data: { status, message, versionId },
    })
    dispose()
    update({
      ...version,
      selectedTarget: version ? null : state.selectedTarget,
      messages,
      stageStatus:
        status === "saved" ? "saved" : status === "failed" ? "error" : "idle",
      activeRequestId: null,
      activeCandidate: null,
      pendingSave: null,
      errorBanner: message ?? null,
      canRetryGenerate:
        turn.origin === "generate" &&
        status === "failed" &&
        messages.at(-1)?.requestId === requestId &&
        messages.at(-1)?.status === "failed",
    })
  }

  function handleUnauthorized(turn: Turn) {
    if (active !== turn) return
    finish(turn, "failed", unauthorizedMessage)
    options?.onUnauthorized?.()
  }

  function post(turn: Turn, url: string, body: object) {
    return fetcher(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: turn.controller.signal,
    })
  }

  async function getDetail(
    turn: Turn,
    query?: { requestId: string } | { versionId: string }
  ) {
    const url = query
      ? `${projectUrl}?${new URLSearchParams(query)}`
      : projectUrl
    const { signal } = turn.controller
    const response = await fetcher(url, { signal, cache: "no-store" })
    if (response.status === 401) return handleUnauthorized(turn)
    if (!response.ok) throw new Error(disconnectedMessage)
    const data: ProjectDetailResponse = await response.json()
    signal.throwIfAborted()
    if (
      data.project?.id !== projectId ||
      !Array.isArray(data.messages) ||
      !Array.isArray(data.versions) ||
      (data.version && !filesSchema.safeParse(data.version.files).success) ||
      (data.version?.id ?? null) !==
        (query && "versionId" in query
          ? query.versionId
          : data.project.currentVersionId)
    ) {
      throw new Error(disconnectedMessage)
    }
    return data
  }

  async function discardAndRefresh(turn: Turn, message = conflictMessage) {
    if (active !== turn) return
    turn.closing = true
    if (state.activeCandidate)
      promotionRef.current?.discardCandidate(state.activeCandidate.ref)
    update({
      activeCandidate: null,
      pendingSave: null,
      errorBanner: message,
      selectedTarget: null,
    })
    try {
      const data = await getDetail(turn)
      if (!data || active !== turn) return
      turn.stream = { ...turn.stream, messages: data.messages }
      update({
        projectTitle: data.project.title ?? state.projectTitle,
        versions: data.versions,
        activeVersionId: data.project.currentVersionId,
        activeFiles: data.version?.files ?? null,
        selectedTarget: null,
      })
    } catch {
      // The last confirmed files remain usable even if the refresh fails.
    }
    finish(turn, "failed", message)
  }

  async function activateSaved(
    turn: Turn,
    versionId: string,
    files: AppFiles,
    data?: ProjectDetailResponse,
    title?: string
  ) {
    if (active !== turn) return
    turn.closing = true
    const candidate = state.activeCandidate
    let warning: string | undefined
    // Changing the active props first would tear down the candidate iframe.
    try {
      if (candidate) {
        await promotionRef.current?.promoteCandidate(
          candidate.ref,
          versionId,
          files
        )
      } else if (versionId !== state.activeVersionId) {
        await promotionRef.current?.reloadActiveVersion(versionId, files)
      }
    } catch {
      // A preview failure cannot invalidate a database receipt.
      warning = "版本已保存，但预览加载失败，请刷新页面。"
    }
    if (active !== turn) return
    if (data) turn.stream = { ...turn.stream, messages: data.messages }
    const versions = data?.versions ?? state.versions
    const summary = {
      id: versionId,
      projectId,
      parentId: state.activeVersionId,
      requestId: turn.stream.requestId,
      summary: candidate?.proposal.summary ?? "",
      createdAt: new Date().toISOString(),
    }
    finish(turn, "saved", warning, versionId, {
      projectTitle: data?.project.title ?? title ?? state.projectTitle,
      activeVersionId: versionId,
      activeFiles: files,
      versions: versions.some((version) => version.id === versionId)
        ? versions
        : [summary, ...versions],
    })
  }

  async function loadSaved(
    turn: Turn,
    versionId: string,
    detail?: ProjectDetailResponse
  ) {
    const data =
      detail?.version?.id === versionId
        ? detail
        : await getDetail(turn, { versionId })
    if (!data) return
    if (data.version?.id !== versionId) throw new Error(disconnectedMessage)
    await activateSaved(turn, versionId, data.version.files, data)
  }

  function checkCandidate(turn: Turn, { ref, proposal }: ProposalStreamData) {
    if (
      ref.baseVersionId !== state.activeVersionId ||
      (turn.repairRequested && ref.attempt === 0)
    ) {
      return discardAndRefresh(turn)
    }
    try {
      const files = buildCandidateFiles(
        state.activeFiles,
        ref.baseVersionId,
        proposal
      )
      update({
        activeCandidate: { ref, proposal, files },
        stageStatus: "checking",
        messages: turn.stream.messages,
      })
    } catch {
      return discardAndRefresh(turn, "修改与当前源码不匹配，请刷新后重新选择。")
    }
  }

  async function applyRecovery(
    turn: Turn,
    status: RequestExecutionStatus,
    data?: ProjectDetailResponse
  ) {
    const plan = planRequestRecovery(status, state.activeVersionId)
    const messages = data?.messages ?? turn.stream.messages
    turn.stream = createChatStreamState(messages, {
      projectId,
      requestId: status.requestId,
      attempt: status.attempt,
      baseVersionId: status.baseVersionId,
    })
    switch (plan.action) {
      case "poll":
        update({
          messages,
          stageStatus:
            status.status === "repairing" ? "repairing" : "generating",
        })
        turn.poll = setTimeout(() => void recover(turn), 1500)
        return
      case "verify-candidate":
        if (data && data.project.currentVersionId !== state.activeVersionId)
          return discardAndRefresh(turn)
        // A replay may omit the server row. Bind its proposal to the optimistic
        // assistant as well, so the reducer can accept an attempt-1 repair.
        turn.stream = mergeChatStreamEvent(turn.stream, {
          projectId,
          requestId: status.requestId,
          attempt: status.attempt,
          type: "data-proposal",
          data: { ref: plan.ref, proposal: plan.proposal },
        })
        if (!turn.stream.proposal) return discardAndRefresh(turn)
        return checkCandidate(turn, turn.stream.proposal)
      case "stale-conflict":
      case "invalid-candidate":
        return discardAndRefresh(turn)
      case "settled":
        if (plan.status === "saved") {
          if (!plan.versionId) throw new Error(disconnectedMessage)
          return loadSaved(turn, plan.versionId, data)
        }
        finish(
          turn,
          plan.status,
          plan.status === "failed"
            ? failureMessage(assistantFor(turn.stream))
            : undefined
        )
    }
  }

  async function recover(turn: Turn) {
    if (active !== turn) return
    try {
      const data = await getDetail(turn, { requestId: turn.stream.requestId })
      if (!data || active !== turn) return
      if (data.requestStatus?.requestId !== turn.stream.requestId)
        throw new Error(disconnectedMessage)
      const { origin } = recoveryOriginSchema.parse(data.requestStatus)
      if (origin === "restore") turn.origin = origin
      await applyRecovery(turn, data.requestStatus, data)
    } catch {
      finish(turn, "failed", disconnectedMessage)
    }
  }

  async function chat(turn: Turn, body: ChatRequest | RepairRequest) {
    const repair = "diagnostic" in body
    const meta: ChatStreamMeta = {
      projectId,
      requestId: body.requestId,
      attempt: repair ? 1 : 0,
    }
    const streaming = () =>
      active === turn &&
      !turn.closing &&
      state.stageStatus === (repair ? "repairing" : "generating")
    let response: Response | undefined
    try {
      response = await post(
        turn,
        repair ? "/api/chat/repair" : "/api/chat",
        body
      )
      if (response.status === 401) return handleUnauthorized(turn)
      const result = await consumeChatResponse(response, meta, (event) => {
        if (!streaming()) return
        turn.stream = mergeChatStreamEvent(turn.stream, event)
        const proposal = turn.stream.proposal
        if (proposal?.ref.attempt === meta.attempt)
          void checkCandidate(turn, proposal)
        else update({ messages: turn.stream.messages })
      })
      if (!streaming()) return
      if (result && "error" in result) {
        finish(turn, "failed", result.error.message)
        return
      }
      if (result?.kind === "repair-stopped") {
        finish(turn, "failed", result.message)
        return
      }
      if (result?.kind === "repair-ignored") return recover(turn)
      if (result?.kind === "replay") {
        const { assistantMessage, requestStatus } = result
        if (assistantMessage) {
          turn.stream.messages = turn.stream.messages.map((row) =>
            row.requestId === body.requestId && row.role === "assistant"
              ? assistantMessage
              : row
          )
        }
        await applyRecovery(turn, requestStatus)
        return
      }
      const assistant = assistantFor(turn.stream)
      if (!assistant || !isTerminalStatus(assistant.status))
        return recover(turn)
      if (assistant.status === "saved") {
        if (!assistant.versionId) return recover(turn)
        await loadSaved(turn, assistant.versionId)
      } else if (assistant.status === "failed") {
        finish(turn, "failed", failureMessage(assistant))
      } else {
        finish(turn, assistant.status === "answered" ? "answered" : "cancelled")
      }
    } catch {
      if (!streaming()) return
      // A broken stream may already have staged a candidate on the server.
      if (response?.ok) return recover(turn)
      finish(turn, "failed", "发送请求失败，请检查网络后重试。")
    }
  }

  function send(
    message: string,
    readOnly: boolean,
    requestId: string = crypto.randomUUID()
  ) {
    if (active || !modelConfigured || !message.trim()) return
    const selection = state.selectedTarget?.selection
    const baseVersionId = state.activeVersionId
    if (selection && isSelectionStale(selection, baseVersionId)) {
      update({ selectedTarget: null, errorBanner: "选区已过期，请重新选择。" })
      return
    }
    const row = {
      projectId,
      requestId,
      createdAt: new Date().toISOString(),
      versionId: null,
    }
    const turn = begin(requestId, [
      ...state.messages,
      {
        ...row,
        id: `${requestId}:user`,
        role: "user",
        status: "answered",
        parts: [{ type: "text", text: message }],
      },
      {
        ...row,
        id: `${requestId}:assistant`,
        role: "assistant",
        status: "generating",
        parts: [],
      },
    ])
    return chat(turn, {
      projectId,
      requestId,
      baseVersionId,
      message,
      readOnly,
      selection,
    })
  }

  async function restoreVersion(sourceVersionId: string) {
    if (active || sourceVersionId === state.activeVersionId) return
    const request: RestoreRequest = {
      requestId: crypto.randomUUID(),
      baseVersionId: state.activeVersionId,
      sourceVersionId,
    }
    const turn = begin(request.requestId, state.messages, "pending", "restore")
    try {
      const response = await post(turn, `${projectUrl}/restore`, request)
      if (response.status === 401) return handleUnauthorized(turn)
      if (response.status === 409) return discardAndRefresh(turn)
      if (!response.ok) {
        finish(turn, "failed", "无法恢复历史版本，已保留当前版本。")
        return
      }
      const result = restoreSchema.parse(await response.json())
      if (turn.controller.signal.aborted) return
      const { ref, proposal, assistantMessage } = result
      if (
        result.sourceVersionId !== sourceVersionId ||
        ref.requestId !== request.requestId ||
        assistantMessage.requestId !== request.requestId ||
        assistantMessage.projectId !== projectId
      )
        return discardAndRefresh(turn)
      turn.stream.messages = [...turn.stream.messages, assistantMessage]
      return checkCandidate(turn, { ref, proposal })
    } catch {
      finish(turn, "failed", "无法读取历史快照，已保留当前版本。请稍后重试。")
    }
  }

  function checking(ref: CandidateRef) {
    const current = state.activeCandidate?.ref
    return state.stageStatus === "checking" &&
      active &&
      !active.closing &&
      current &&
      current.requestId === ref.requestId &&
      current.baseVersionId === ref.baseVersionId &&
      current.attempt === ref.attempt &&
      current.candidateId === ref.candidateId
      ? active
      : null
  }

  async function save(
    turn: Turn,
    candidate: ActiveCandidateRun,
    retry?: PendingSaveCandidate
  ) {
    update({ stageStatus: "saving", errorBanner: null })
    let ref = candidate.ref
    try {
      if (retry) {
        const query = planSaveRetryAction(undefined, retry)
        if (query.action !== "query-status") return
        const data = await getDetail(turn, { requestId: query.requestId })
        if (!data || active !== turn) return
        const action = planSaveRetryAction(data.requestStatus ?? null, retry)
        if (action.action === "load-version")
          return await loadSaved(turn, action.versionId)
        if (action.action === "discard") {
          return discardAndRefresh(
            turn,
            action.reason === "STALE_OR_MISMATCHED_CANDIDATE" ||
              action.reason === "VERSION_CONFLICT"
              ? conflictMessage
              : "本轮修改已失效，无法继续保存。请查看对话中的停止原因。"
          )
        }
        if (
          action.action !== "resend-confirm" ||
          data.project.currentVersionId !== action.ref.baseVersionId
        ) {
          return discardAndRefresh(turn)
        }
        ref = action.ref
      }
      const response = await post(turn, `${projectUrl}/versions`, {
        ...ref,
        outcome: "ready",
      })
      if (active !== turn) return
      if (response.status === 401) return handleUnauthorized(turn)
      if (response.status === 409) return discardAndRefresh(turn)
      if (response.status >= 500) throw new Error(disconnectedMessage)
      if (!response.ok) {
        finish(turn, "failed", "无法保存本次修改，请刷新页面后重试。")
        return
      }
      const confirmed = confirmationSchema.parse(await response.json())
      if (confirmed.status === "conflict") return discardAndRefresh(turn)
      if (confirmed.status === "failed") {
        finish(turn, "failed", "本次修改未能保存，已保留上个版本。")
        return
      }
      await activateSaved(
        turn,
        confirmed.versionId,
        confirmed.files,
        undefined,
        confirmed.title
      )
    } catch {
      if (active !== turn) return
      update({
        stageStatus: "error",
        pendingSave: {
          ref,
          files: candidate.files,
          summary: candidate.proposal.summary,
          errorMessage:
            "保存结果尚未确认，请检查网络后重试保存。无需重新生成。",
        },
      })
    }
  }

  async function failCandidate(ref: CandidateRef, message: string) {
    const turn = checking(ref)
    if (!turn) return
    turn.closing = true
    update({ activeCandidate: null })
    try {
      const response = await post(turn, `${projectUrl}/versions`, {
        ...ref,
        outcome: "failed",
      })
      if (response.status === 401) return handleUnauthorized(turn)
      if (response.status === 409) return discardAndRefresh(turn)
      if (!response.ok) throw new Error(disconnectedMessage)
    } catch {
      message += " 未能同步检查结果，请刷新页面。"
    }
    finish(turn, "failed", message)
  }

  async function cancel() {
    if (!active || active.closing || state.stageStatus === "error") return
    const turn: Turn = {
      origin: active.origin,
      stream: active.stream,
      controller: new AbortController(),
      closing: true,
    }
    dispose()
    active = turn
    const { requestId } = turn.stream
    let savedVersion: string | null = null
    let warning: string | undefined
    try {
      const response = await post(turn, "/api/chat/cancel", {
        projectId,
        requestId,
      })
      if (response.status === 401) return handleUnauthorized(turn)
      if (!response.ok) throw new Error(disconnectedMessage)
      const data = cancelSchema.parse(await response.json())
      if (active !== turn) return
      if (data.status === "saved" && data.versionId) {
        savedVersion = data.versionId
        await loadSaved(turn, savedVersion)
        return
      }
    } catch {
      if (active !== turn) return
      if (savedVersion) {
        finish(
          turn,
          "saved",
          "版本已保存，请刷新页面加载最新版本。",
          savedVersion
        )
        return
      }
      warning = "取消结果尚未确认，请刷新页面查看。"
    }
    if (state.activeCandidate)
      promotionRef.current?.discardCandidate(state.activeCandidate.ref)
    finish(turn, "cancelled", warning)
  }

  return {
    getSnapshot: () => state,
    subscribe(notify: () => void) {
      listeners.add(notify)
      return () => listeners.delete(notify)
    },
    dispose,
    start(prompt?: PendingPrompt) {
      if (active) return
      const row = findUnfinishedAssistant(state.messages)
      if (row) return recover(begin(row.requestId, state.messages, row.status))
      if (prompt && state.messages.length === 0)
        return send(prompt.prompt, false, prompt.requestId)
    },
    send,
    restoreVersion,
    cancel,
    selectTarget(selectedTarget: SelectedTargetDisplay | null) {
      update({ selectedTarget })
    },
    retryGenerate(readOnly: boolean) {
      if (!state.canRetryGenerate) return
      const user = [...state.messages]
        .reverse()
        .find((row) => row.role === "user")
      const text = user?.parts.find((part) => part.type === "text")?.text
      if (text) return send(text, readOnly)
    },
    retrySave() {
      const { activeCandidate, pendingSave, stageStatus } = state
      if (active && activeCandidate && pendingSave && stageStatus === "error") {
        return save(active, activeCandidate, pendingSave)
      }
    },
    candidateReady(ref: CandidateRef, files: AppFiles) {
      const turn = checking(ref)
      if (turn && state.activeCandidate)
        return save(turn, { ...state.activeCandidate, files })
    },
    candidateCodeError(ref: CandidateRef, diagnostic: Diagnostic) {
      const turn = checking(ref)
      if (!turn) return
      if (turn.origin === "restore")
        return failCandidate(ref, "历史快照预览失败，已保留当前版本。")
      if (ref.attempt === 1)
        return failCandidate(ref, "修复后仍无法预览，已保留上个版本。")
      turn.repairRequested = true
      update({ activeCandidate: null, stageStatus: "repairing" })
      return chat(turn, { projectId, ...ref, attempt: 0, diagnostic })
    },
    failCandidate,
  }
}
