import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { it } from "node:test"
import { eq } from "drizzle-orm"
import { drizzle } from "drizzle-orm/node-postgres"
import { Pool } from "pg"
import { normalizeDatabaseUrl } from "../src/db/client.server.ts"
import * as schema from "../src/db/schema.ts"
import {
  confirmCandidate,
  createDrizzleRepository,
  createVersionsService,
} from "../src/db/versions.server.ts"

const proposal = {
  kind: "app",
  summary: "Test app",
  files: {
    "App.jsx": "function App(){return <p>ok</p>}",
    "styles.css": "p{color:red}",
  },
}
const diagnostic = {
  phase: "mount",
  code: "RENDER_ERROR",
  file: "App.jsx",
  message: "render failed",
}

function postgresTest(name, run) {
  it(name, {
    skip: !process.env.DATABASE_URL && "DATABASE_URL is not configured",
  }, async () => {
    const pool = new Pool({
      connectionString: normalizeDatabaseUrl(process.env.DATABASE_URL),
      max: 3,
      connectionTimeoutMillis: 10000,
    })
    const db = drizzle(pool, { schema })
    const repo = createDrizzleRepository(db)
    let clock = Date.now()
    const service = createVersionsService({ repo, now: () => new Date(clock) })
    const userId = randomUUID()
    const project = async () => (await service.createProject({ userId })).id
    const request = (projectId) => ({
      userId,
      projectId,
      requestId: randomUUID(),
      baseVersionId: null,
      message: "Create a test app",
    })
    const stage = async (input) => {
      const turn = await service.beginChatTurn(input)
      assert.equal(turn.action, "start")
      return service.stageProposal(
        { ...input, attempt: 0, expiresAt: turn.expiresAt },
        proposal,
        { intent: "create", reserveModelCall: true }
      )
    }
    try {
      await db.insert(schema.user).values({
        id: userId,
        email: `pg-${userId}@test.local`,
        name: "PG Concurrency Test",
        emailVerified: false,
        createdAt: new Date(),
        updatedAt: new Date(),
      })
      await run({
        userId,
        repo,
        service,
        project,
        request,
        stage,
        advance(ms) {
          clock += ms
        },
      })
    } finally {
      try {
        await db.delete(schema.user).where(eq(schema.user.id, userId))
      } finally {
        await pool.end()
      }
    }
  })
}

postgresTest(
  "PostgreSQL serializes competing turns on a project and reclaims expired attempts",
  async ({ userId, service, project, request, advance }) => {
    const projectId = await project()
    const inputs = [request(projectId), request(projectId)]
    const results = await Promise.allSettled(
      inputs.map((input) => service.beginChatTurn(input))
    )
    assert.equal(
      results.filter((result) => result.status === "fulfilled").length,
      1
    )
    const loser = results.findIndex((result) => result.status === "rejected")
    assert.equal(results[loser].reason.statusCode, 429)
    const winner = inputs[1 - loser]
    await assert.rejects(service.deleteProject({ userId, projectId }), {
      code: "PROJECT_BUSY",
    })
    assert.equal((await service.beginChatTurn(winner)).action, "replay")
    advance(121000)
    assert.equal((await service.beginChatTurn(inputs[loser])).action, "start")
    assert.equal(
      (await service.getRequestStatus(winner)).stopReason,
      "EXECUTION_TIMEOUT"
    )
  }
)

postgresTest(
  "PostgreSQL grants one repair and rejects late generation timeouts and concurrent work",
  async ({ userId, repo, service, project, request, stage }) => {
    const projectId = await project()
    const input = request(projectId)
    const incoming = await stage(input)
    const original = await repo.findAssistantMessage(projectId, input.requestId)
    const claim = () =>
      service.claimRepairSlot({ userId, projectId, incoming, diagnostic })
    const claims = await Promise.all([claim(), claim()])
    assert.deepEqual(claims.map(({ action }) => action).sort(), [
      "ignore",
      "repair",
    ])
    const late = await repo.markInflightMessageTimedOut({
      id: original.id,
      status: "generating",
      attempt: 0,
      expiresAt: original.parts.execution.expiresAt,
      parts: { publicParts: [] },
    })
    assert.equal(late, null)
    assert.equal((await service.getRequestStatus(input)).status, "repairing")
    const other = request(projectId)
    await assert.rejects(service.beginChatTurn(other), { statusCode: 429 })
  }
)

postgresTest(
  "PostgreSQL rolls back competing confirmations, cleans stale pending rows and hydrates replay",
  async ({ userId, repo, service, project, request, stage }) => {
    const projectId = await project()
    const first = await stage(request(projectId))
    const second = await stage(request(projectId))
    const confirm = (ref) =>
      confirmCandidate({ userId, projectId, ref, outcome: "ready" }, repo)
    const results = await Promise.all([confirm(first), confirm(second)])
    assert.deepEqual(results.map(({ status }) => status).sort(), [
      "conflict",
      "saved",
    ])
    const loser = results.findIndex(({ status }) => status === "conflict")
    assert.equal(results[loser].code, "VERSION_CONFLICT")
    const stale = await service.getRequestStatus({
      userId,
      projectId,
      requestId: [first, second][loser].requestId,
    })
    assert.equal(stale.status, "failed")
    assert.equal(stale.stopReason, "VERSION_CONFLICT")
    assert.equal(stale.proposal, null)
    const replay = await confirm([first, second][1 - loser])
    assert.equal(replay.idempotent, true)
    assert.deepEqual(replay.files, proposal.files)
    const detail = await service.getProjectDetail({ userId, projectId })
    assert.equal(detail.versions.length, 1)
    assert.equal(detail.version.id, replay.versionId)
  }
)

postgresTest(
  "PostgreSQL hides a deleted project and rejects late saves without removing its history",
  async ({ userId, repo, service, project, request, stage }) => {
    const projectId = await project()
    const ref = await stage(request(projectId))
    const deletes = await Promise.all([
      service.deleteProject({ userId, projectId }),
      service.deleteProject({ userId, projectId }),
    ])
    assert.deepEqual(deletes.sort(), [false, true])
    assert.equal(await service.getProjectDetail({ userId, projectId }), null)
    const { projects } = await service.listProjects({ userId })
    assert.ok(!projects.some(({ id }) => id === projectId))
    await assert.rejects(
      service.confirmCandidate({ userId, projectId, ref, outcome: "ready" }),
      { code: "PROJECT_NOT_FOUND" }
    )
    assert.equal((await repo.listMessages(projectId)).length, 2)
  }
)
