import assert from "node:assert/strict"
import test from "node:test"
import { createUIMessageStream, createUIMessageStreamResponse } from "ai"
import {
  consumeChatResponse,
  createChatStreamState,
  mergeChatStreamEvent,
  planRequestRecovery,
  planSaveRetryAction,
} from "../src/components/chat/stream.ts"

const initial = { projectId: "project", requestId: "turn", attempt: 0 }
const repair = { ...initial, attempt: 1 }
const ref = {
  requestId: initial.requestId,
  baseVersionId: "v1",
  attempt: 0,
  candidateId: "a",
}
const proposal = {
  kind: "app",
  files: { "App.jsx": "function App() { return <main /> }", "styles.css": "" },
  summary: "创建看板",
}
const pending = { ...ref, status: "pending", versionId: null, proposal }
const assistant = {
  projectId: initial.projectId,
  requestId: initial.requestId,
  id: "assistant",
  role: "assistant",
  parts: [],
  status: "generating",
  versionId: null,
  createdAt: "2026-12-01T00:00:00.000Z",
}
const user = {
  ...assistant,
  id: "user",
  role: "user",
  parts: [{ type: "text", text: "做个看板" }],
}
const history = {
  ...assistant,
  requestId: "previous",
  id: "history",
  status: "answered",
}

function start() {
  return createChatStreamState([history, user, assistant], {
    ...initial,
    baseVersionId: ref.baseVersionId,
  })
}

function streamResponse(parts) {
  return createUIMessageStreamResponse({
    stream: createUIMessageStream({
      execute({ writer }) {
        for (const part of parts) writer.write(part)
      },
    }),
  })
}

test("decodes one byte at a time across Chinese, emoji, SSE fields and CRLF", async () => {
  const bytes = new TextEncoder().encode(
    ': keepalive\r\n\r\nevent: message\r\ndata: {"type":"text-start","id":"a"}\r\n\r\n' +
      'data: {"type":"text-delta",\ndata: "id":"a","delta":"你好 🛠️"}\n\n' +
      'data: {"type":"text-end","id":"a"}\r\n\r\ndata: [DONE]\r\n\r\n'
  )
  const response = new Response(
    new ReadableStream({
      start(controller) {
        for (const byte of bytes) controller.enqueue(Uint8Array.of(byte))
        controller.close()
      },
    }),
    { headers: { "Content-Type": "text/event-stream; charset=utf-8" } }
  )
  const parts = []
  const result = await consumeChatResponse(response, initial, (event) =>
    parts.push(event)
  )
  assert.equal(result, null)
  assert.deepEqual(parts, [
    { ...initial, type: "text-start", id: "a" },
    { ...initial, type: "text-delta", id: "a", delta: "你好 🛠️" },
    { ...initial, type: "text-end", id: "a" },
  ])
})

test("initial and repair SDK streams update the same assistant and tool in place", async () => {
  let state = start()
  const tool = { toolCallId: "write", toolName: "writeApp", state: "running" }
  const merge = (event) => {
    state = mergeChatStreamEvent(state, event)
  }
  await consumeChatResponse(
    streamResponse([
      { type: "start", messageId: "server-id" },
      {
        type: "data-plan",
        data: { steps: ["创建看板", "检查预览"], intent: "update" },
      },
      { type: "text-start", id: "answer" },
      { type: "text-delta", id: "answer", delta: "正在" },
      { type: "data-tool", data: { ...tool, input: "private" } },
      { type: "text-delta", id: "answer", delta: "生成" },
      { type: "text-end", id: "answer" },
      { type: "data-proposal", transient: true, data: { ref, proposal } },
      { type: "data-status", data: { status: "pending" } },
      { type: "finish", finishReason: "stop" },
    ]),
    initial,
    merge
  )
  const first = state
  assert.deepEqual(first.proposal, { ref, proposal })
  assert.equal(first.messages[2].status, "pending")
  assert.deepEqual(first.messages[2].parts[2], {
    type: "data-tool",
    data: tool,
  })
  assert.equal(JSON.stringify(first.messages).includes("App.jsx"), false)

  const corrected = {
    ref: { ...ref, attempt: 1, candidateId: "b" },
    proposal: { ...proposal, summary: "修复预览" },
  }
  const fixedTool = { ...tool, state: "done", summary: "已生成修正版" }
  await consumeChatResponse(
    streamResponse([
      {
        type: "data-repair",
        data: {
          attempt: 1,
          state: "repairing",
          message: "首次检查失败，正在修复 1/1",
        },
      },
      { type: "data-tool", data: fixedTool },
      { type: "data-proposal", data: corrected },
      { type: "finish" },
    ]),
    repair,
    (event) => {
      merge(event)
      if (event.type === "data-repair") {
        assert.equal(state.proposal, null)
        assert.equal(state.messages[2].status, "repairing")
        assert.equal(
          mergeChatStreamEvent(state, {
            ...initial,
            type: "error",
            errorText: "late",
          }),
          state
        )
        assert.equal(
          mergeChatStreamEvent(state, {
            ...repair,
            type: "data-proposal",
            data: { ref: { ...ref, attempt: 1 }, proposal },
          }),
          state
        )
      }
    }
  )
  assert.equal(state.messages.length, 3)
  assert.equal(state.messages[0], history)
  assert.equal(state.messages[1], user)
  const message = state.messages[2]
  assert.equal(message.id, assistant.id)
  assert.equal(message.status, "pending")
  assert.deepEqual(
    message.parts.map((part) => part.type),
    ["data-plan", "text", "data-tool", "data-repair", "data-status"]
  )
  assert.equal(message.parts[1].text, "正在生成")
  assert.deepEqual(message.parts[2].data, fixedTool)
  assert.equal(first.messages[2].parts[2].data.state, "running")
  assert.deepEqual(state.proposal, corrected)
  assert.equal(
    mergeChatStreamEvent(state, {
      ...initial,
      type: "data-status",
      data: { status: "failed" },
    }),
    state
  )
  merge({
    ...repair,
    type: "data-status",
    data: { status: "saved", versionId: "v2" },
  })
  assert.equal(state.proposal, null)
  assert.equal(state.messages[2].versionId, "v2")
})

test("ignores mismatched metadata, invalid candidate references and duplicate proposals", async () => {
  const state = start()
  const frame = { ...initial, type: "data-proposal", data: { ref, proposal } }
  for (const overrides of [
    { projectId: "wrong" },
    { requestId: "wrong" },
    { attempt: 1 },
  ]) {
    assert.equal(mergeChatStreamEvent(state, { ...frame, ...overrides }), state)
  }
  for (const mismatch of [
    { requestId: "other" },
    { attempt: 1 },
    { baseVersionId: "v0" },
    { candidateId: "" },
  ]) {
    assert.equal(
      mergeChatStreamEvent(state, {
        ...frame,
        data: { proposal, ref: { ...ref, ...mismatch } },
      }),
      state
    )
  }
  const staged = mergeChatStreamEvent(state, frame)
  assert.equal(
    mergeChatStreamEvent(staged, {
      ...frame,
      data: { proposal, ref: { ...ref, candidateId: "other" } },
    }),
    staged
  )
  const events = []
  await consumeChatResponse(
    streamResponse([
      { ...initial, type: "text-delta", requestId: "wrong", delta: "late" },
      { type: "data-status", data: { ...repair, status: "failed" } },
      { type: "finish" },
    ]),
    initial,
    (event) => events.push(event)
  )
  assert.deepEqual(events, [{ ...initial, type: "finish" }])
})

test("error, abort and authoritative terminal statuses prevent late writes", async () => {
  for (const [status, part] of [
    [
      "saved",
      { type: "data-status", data: { status: "saved", versionId: "v2" } },
    ],
    ["answered", { type: "data-status", data: { status: "answered" } }],
    ["failed", { type: "error", errorText: "无法生成" }],
    ["cancelled", { type: "abort", reason: "已中断" }],
  ]) {
    let state = start()
    await consumeChatResponse(streamResponse([part]), initial, (event) => {
      state = mergeChatStreamEvent(state, event)
    })
    const message = state.messages[2]
    assert.equal(message.status, status)
    assert.equal(message.parts[0].data.message, part.errorText ?? part.reason)
    for (const event of [
      { ...initial, type: "text-delta", delta: "late" },
      { ...initial, type: "data-proposal", data: { ref, proposal } },
      { ...repair, type: "data-status", data: { status: "repairing" } },
      { ...initial, type: "data-status", data: { status: "failed" } },
    ])
      assert.equal(mergeChatStreamEvent(state, event), state)
  }
})

test("routes JSON replay, repair and HTTP errors without emitting stream events", async () => {
  for (const body of [
    {
      kind: "replay",
      requestStatus: pending,
      assistantMessage: { ...assistant, status: "pending" },
    },
    { kind: "repair-ignored", status: "repairing", versionId: null },
    {
      kind: "repair-stopped",
      status: "failed",
      stopReason: "OUT_OF_SCOPE",
      message: "超出范围",
    },
    {
      status: "conflict",
      error: { code: "VERSION_CONFLICT", message: "版本已变更" },
    },
  ]) {
    const response = Response.json(body, { status: body.error ? 409 : 200 })
    assert.deepEqual(
      await consumeChatResponse(response, initial, assert.fail),
      body
    )
  }
  await assert.rejects(
    consumeChatResponse(
      Response.json({
        kind: "replay",
        requestStatus: { ...pending, requestId: "wrong" },
      }),
      initial,
      assert.fail
    ),
    /不匹配/
  )
  await assert.rejects(
    consumeChatResponse(
      streamResponse([{ type: "data-proposal", data: { ref } }]),
      initial,
      assert.fail
    ),
    /无效/
  )
})

test("T32 recovers every execution status without inferring success from finish", () => {
  const ended = mergeChatStreamEvent(start(), {
    ...initial,
    type: "finish",
    finishReason: "stop",
  })
  assert.equal(ended.messages[2].status, "generating")
  for (const status of ["generating", "repairing"]) {
    assert.deepEqual(planRequestRecovery({ ...pending, status }, "v1"), {
      action: "poll",
      requestId: ref.requestId,
    })
  }
  for (const baseVersionId of [null, "v1"]) {
    assert.deepEqual(
      planRequestRecovery({ ...pending, baseVersionId }, baseVersionId),
      {
        action: "verify-candidate",
        ref: { ...ref, baseVersionId },
        proposal,
      }
    )
  }
  assert.deepEqual(planRequestRecovery(pending, "v2"), {
    action: "stale-conflict",
  })
  const element = {
    kind: "element",
    target: {
      baseVersionId: "v1",
      start: 0,
      end: 10,
      originalSource: "<button />",
    },
    elementId: "button",
    scope: "single",
    change: { type: "text", text: "保存" },
    replacementSource: "<button>保存</button>",
    summary: "调整按钮文案",
  }
  assert.deepEqual(
    planRequestRecovery({ ...pending, proposal: element }, "v1"),
    {
      action: "verify-candidate",
      ref,
      proposal: element,
    }
  )
  for (const invalid of [
    { proposal: null },
    { candidateId: null },
    { candidateId: " " },
    { attempt: 2 },
    { proposal: { kind: "app" } },
    {
      proposal: {
        ...element,
        target: { ...element.target, baseVersionId: "v0" },
      },
    },
  ]) {
    assert.deepEqual(planRequestRecovery({ ...pending, ...invalid }, "v1"), {
      action: "invalid-candidate",
    })
  }
  for (const status of ["answered", "cancelled", "failed", "saved"]) {
    const versionId = status === "saved" ? "v2" : null
    assert.deepEqual(
      planRequestRecovery({ ...pending, status, versionId }, "v2"),
      { action: "settled", status, versionId }
    )
  }
})

test("B8 checks GET first and resends only the identical pending confirmation", () => {
  const save = {
    ref,
    files: proposal.files,
    summary: proposal.summary,
    errorMessage: "网络中断",
  }
  assert.deepEqual(planSaveRetryAction(undefined, save), {
    action: "query-status",
    requestId: ref.requestId,
  })
  assert.deepEqual(
    planSaveRetryAction({ ...pending, status: "saved", versionId: "v2" }, save),
    { action: "load-version", versionId: "v2" }
  )
  assert.deepEqual(planSaveRetryAction(pending, save), {
    action: "resend-confirm",
    ref,
  })
  assert.equal(planSaveRetryAction(null, save).action, "discard")
  for (const mismatch of [
    { requestId: "other" },
    { baseVersionId: "v0" },
    { attempt: 1 },
    { candidateId: "b" },
    { status: "cancelled" },
    { status: "answered" },
    { status: "repairing" },
    { status: "saved", versionId: null },
  ]) {
    assert.equal(
      planSaveRetryAction({ ...pending, ...mismatch }, save).action,
      "discard"
    )
  }
  assert.deepEqual(
    planSaveRetryAction(
      { ...pending, status: "failed", stopReason: "VERSION_CONFLICT" },
      save
    ),
    { action: "discard", reason: "VERSION_CONFLICT" }
  )
})
