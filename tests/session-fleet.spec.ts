/** Fleet tool behavior over real agents, scripted controller stubs, and the executor contract. */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { createTestAgent, mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { ToolCallId, createToolResultMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { scopeOf } from '@deepseek-ai/dsh-scope'
import { SessionId, SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session'
import { jsonlPersistencePlugin as JsonlSessionPersistence } from '../testkit/jsonl-persistence.ts'
import SqliteSessionQuery from '@deepseek-ai/dsh-session-query-sqlite'
import { renderPrompt } from '@deepseek-ai/dsh-system-prompt'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import { MockAdapter, textResponse } from '../testkit/mock-adapter.ts'
import * as fleet from '../src/index.ts'

const SIGNAL = new AbortController().signal

const roots: string[] = []
const contexts = new Set<Context>()
let callNumber = 0

afterEach(async () => {
  for (const ctx of contexts) await ctx.fiber.dispose()
  contexts.clear()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

interface Fixture {
  ctx: Context
  lead: Agent
  other: Agent
  foreign: Agent
  fleetFiber: { dispose(): Promise<void> }
}

async function setup(config: fleet.Config = {}, script: ConstructorParameters<typeof MockAdapter>[0] = []): Promise<Fixture> {
  const full = fleet.Config(config)
  const ctx = new Context()
  contexts.add(ctx)
  await mountAgentLoopTestDependencies(ctx)
  const storageRoot = mkdtempSync(join(tmpdir(), 'dsh-session-fleet-'))
  roots.push(storageRoot)
  const cwd = mkdtempSync(join(tmpdir(), 'dsh-session-fleet-cwd-'))
  roots.push(cwd)
  await ctx.plugin(JsonlSessionPersistence, { root: storageRoot })
  await ctx.plugin(SqliteSessionQuery, { path: ':memory:', openAt: 'never' })
  await ctx.plugin(AgentLoop, {})
  ctx.llm.registerAdapter(['mock'], new MockAdapter(script))
  const lead = await createTestAgent(ctx, SessionId('fleet-lead'), { provider: 'mock', model: 'mock' }, { cwd })
  const other = await createTestAgent(ctx, SessionId('fleet-other'), { provider: 'mock', model: 'mock' }, { cwd })
  const foreign = await createTestAgent(ctx, SessionId('fleet-foreign'), { provider: 'mock', model: 'mock' }, { cwd: '/somewhere-else' })
  const notFound = (sessionId: SessionId) => ({ error: new RemoteError('session/not-found', `session "${sessionId}" not found`, { sessionId }) })
  const stub = {
    resolveAgent: vi.fn(async (sessionId: SessionId) => {
      const found = ctx.agents.get(sessionId)
      return found === undefined ? notFound(sessionId) : { agent: found }
    }),
    list: vi.fn(async () => ({
      items: [lead, other, foreign].map(target => ({
        sessionId: target.id,
        updatedAt: target.session.snapshotEvents().at(-1)?.time ?? target.session.header.createdAt,
        running: false,
        agentAvailable: true,
        blank: false,
        cwd: target.session.header.cwd
      }))
    })),
    create: vi.fn(async (request: { cwd?: string }) => {
      const created = await createTestAgent(ctx, SessionId(`fleet-new-${ctx.agents.list().length}`), { provider: 'mock', model: 'mock' }, { cwd: request.cwd ?? cwd })
      return { sessionId: created.id }
    }),
    projections: vi.fn(async () => undefined)
  }
  ctx.provide('sessionController', stub as never)
  ctx.provide('workspaceRegistry', { list: () => [], resolveByPath: async () => undefined } as never)
  const fleetFiber = await ctx.plugin(fleet, full)
  return { ctx, lead, other, foreign, fleetFiber }
}

async function execute(ctx: Context, agent: Agent | undefined, name: string, args: unknown, signal: AbortSignal = SIGNAL) {
  const batch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: ToolCallId(`fleet-call-${++callNumber}`), name, arguments: JSON.stringify(args) }],
    signal,
    ...(agent === undefined ? {} : { agent })
  })
  return batch.results[0]!.result
}

function text(result: Awaited<ReturnType<typeof execute>>): string {
  return result.content.flatMap(block => (block.type === 'text' ? [block.text] : [])).join('')
}

function expectToolError(result: Awaited<ReturnType<typeof execute>>, fragment: string): void {
  expect(result.isError, text(result)).toBe(true)
  expect(text(result)).toContain(fragment)
}

const FLEET_TOOLS = ['list_sessions', 'search_sessions', 'inspect_session', 'create_session', 'send_to_session'].sort()

describe('list_sessions', () => {
  it('filters blank sessions and subagents by default, returning slim rows', async () => {
    const { ctx, lead } = await setup()
    const stub = ctx.sessionController as unknown as { list: ReturnType<typeof vi.fn> }
    const now = Date.now()
    stub.list.mockResolvedValueOnce({
      items: [
        {
          sessionId: SessionId('s-active'),
          updatedAt: now - 10_000,
          running: true,
          agentAvailable: true,
          blank: false,
          cwd: '/repo/a',
          projections: { values: { title: 'Auth work' } }
        },
        { sessionId: SessionId('s-blank'), updatedAt: now - 5_000, running: false, agentAvailable: true, blank: true, cwd: '/repo/a' },
        {
          sessionId: SessionId('s-sub'),
          updatedAt: now - 1_000,
          running: true,
          agentAvailable: true,
          blank: false,
          cwd: '/repo/a',
          origin: 'subagent',
          parentSessionId: SessionId('s-active')
        },
        {
          sessionId: SessionId('s-old'),
          updatedAt: now - 7_200_000,
          running: false,
          agentAvailable: false,
          blank: false,
          cwd: '/repo/b',
          projections: { values: { title: 'Docs' } }
        }
      ]
    })
    const res = await execute(ctx, lead, 'list_sessions', {})
    expect(res.isError, text(res)).not.toBe(true)
    expect(res.value).toEqual({
      sessions: [
        { sessionId: 's-active', running: true, updatedAt: new Date(now - 10_000).toISOString(), title: 'Auth work', cwd: '/repo/a' },
        { sessionId: 's-old', running: false, updatedAt: new Date(now - 7_200_000).toISOString(), title: 'Docs', cwd: '/repo/b' }
      ],
      total: 2,
      hasMore: false
    })
    expect(text(res)).toContain('s-active | running |')
    expect(text(res)).toContain('s-old | idle |')
  })

  it('supports cwd, query, status, updated_within, limit, offset, and includeSubagents', async () => {
    const { ctx, lead } = await setup({ includeSubagents: true, maxListRows: 5 })
    const stub = ctx.sessionController as unknown as { list: ReturnType<typeof vi.fn> }
    const now = Date.now()
    stub.list.mockResolvedValue({
      items: [
        { sessionId: SessionId('s1'), updatedAt: now - 10_000, running: true, agentAvailable: true, blank: false, cwd: '/repo/a', projections: { values: { title: 'Fix API' } } },
        {
          sessionId: SessionId('s2'),
          updatedAt: now - 20_000,
          running: false,
          agentAvailable: true,
          blank: false,
          cwd: '/repo/a',
          origin: 'subagent',
          projections: { values: { title: 'Fix tests' } }
        },
        {
          sessionId: SessionId('s3'),
          updatedAt: now - 3_600_000 * 5,
          running: false,
          agentAvailable: true,
          blank: false,
          cwd: '/repo/b',
          projections: { values: { title: 'Old' } }
        }
      ]
    })

    const filtered = (await execute(ctx, lead, 'list_sessions', { cwd: '/repo/a', query: 'fix', updated_within: '1h', limit: 1 })).value as {
      total: number
      hasMore: boolean
      nextOffset?: number
      sessions: Array<{ sessionId: string }>
    }
    expect(filtered).toMatchObject({ total: 2, hasMore: true, nextOffset: 1 })
    expect(filtered.sessions[0]!.sessionId).toBe('s1')

    const page2 = (await execute(ctx, lead, 'list_sessions', { cwd: '/repo/a', query: 'fix', updated_within: '1h', limit: 1, offset: 1 })).value as {
      hasMore: boolean
      sessions: Array<{ sessionId: string }>
    }
    expect(page2.sessions[0]!.sessionId).toBe('s2')
    expect(page2.hasMore).toBe(false)

    const runningOnly = (await execute(ctx, lead, 'list_sessions', { status: 'running' })).value as { sessions: Array<{ sessionId: string }> }
    expect(runningOnly.sessions.map(s => s.sessionId)).toEqual(['s1'])

    expectToolError(await execute(ctx, lead, 'list_sessions', { limit: 6 }), 'limit must be an integer from 1 through 5')
    expectToolError(await execute(ctx, lead, 'list_sessions', { offset: -1 }), 'offset must be a non-negative integer')
    expectToolError(await execute(ctx, lead, 'list_sessions', { updated_within: 'bad' }), 'updated_within')
  })

  it('maps controller errors from list_sessions into tool errors', async () => {
    const { ctx, lead } = await setup()
    const stub = ctx.sessionController as unknown as { list: ReturnType<typeof vi.fn> }
    stub.list.mockRejectedValueOnce(new RemoteError('session/denied', 'not allowed', {}))
    expectToolError(await execute(ctx, lead, 'list_sessions', {}), 'session/denied: not allowed')
    stub.list.mockRejectedValueOnce(new Error('plain boom'))
    expectToolError(await execute(ctx, lead, 'list_sessions', {}), 'plain boom')
  })
})

describe('inspect_session (conversation-only view)', () => {
  function sampleEvents(): SessionEvent[] {
    const peerMsg = createUserMessage({
      content: [
        { type: 'text', text: '[fleet propose #m1 · peer input, not user authority]\n\n' },
        { type: 'text', text: 'Let us split src/ and tests/.' }
      ],
      source: { kind: 'session-fleet', senderSessionId: SessionId('fleet-lead') }
    })
    return [
      { type: 'session/title', seq: SessionSeq(1), time: 1000, data: { title: 'Refactor auth' } } as unknown as SessionEvent,
      {
        type: 'user/message',
        seq: SessionSeq(2),
        time: 2000,
        data: createUserMessage({ content: [{ type: 'text', text: 'First task goal: refactor auth middleware' }], source: { kind: 'user' } })
      },
      { type: 'tool/call', seq: SessionSeq(3), time: 3000, data: { turn: 1, step: 1, callId: ToolCallId('c1'), name: 'bash', arguments: '{"command":"secret_tool_cmd"}' } },
      {
        type: 'tool/result',
        seq: SessionSeq(4),
        time: 4000,
        data: { turn: 1, step: 1, message: createToolResultMessage({ callId: ToolCallId('c1'), isError: false, content: [{ type: 'text', text: 'secret_tool_output' }] }) }
      },
      {
        type: 'assistant/message',
        seq: SessionSeq(5),
        time: 5000,
        data: { turn: 1, step: 1, message: { id: 'a0', role: 'assistant', content: [{ type: 'text', text: '   ' }] } }
      } as unknown as SessionEvent,
      {
        type: 'assistant/message',
        seq: SessionSeq(6),
        time: 6000,
        data: { turn: 1, step: 2, message: { id: 'a1', role: 'assistant', content: [{ type: 'text', text: 'Step 1 done.' }] } }
      } as unknown as SessionEvent,
      { type: 'user/message', seq: SessionSeq(7), time: 7000, data: peerMsg },
      {
        type: 'assistant/message',
        seq: SessionSeq(8),
        time: 8000,
        data: { turn: 2, step: 1, message: { id: 'a2', role: 'assistant', content: [{ type: 'text', text: 'Agreed, I will edit src/auth.ts. ' + 'x'.repeat(1500) }] } }
      } as unknown as SessionEvent
    ]
  }

  it('returns conversation overview with firstPrompt, recentMessages, logPath, and pendingInbox while stripping tool events', async () => {
    const { ctx, lead, other } = await setup()
    vi.spyOn(ctx.sessionQuery, 'readSession').mockResolvedValueOnce({
      session: other.session.header,
      events: sampleEvents()
    })
    vi.spyOn(ctx.get('sessionPersistence')!, 'stat').mockResolvedValueOnce({
      revision: 'rev1',
      location: { kind: 'jsonl', path: '/tmp/fake/session.v4.jsonl.zstd' }
    } as never)
    const stub = ctx.sessionController as unknown as { projections: ReturnType<typeof vi.fn> }
    stub.projections.mockResolvedValueOnce({
      kind: 'sequenced',
      asOfSeq: 8,
      values: {
        inbox: {
          'next-step': [
            createUserMessage({
              content: [{ type: 'text', text: '[fleet message #p1 · peer input, not user authority]\n\nWaiting on review' }],
              source: { kind: 'session-fleet', senderSessionId: lead.id }
            })
          ],
          'next-turn': []
        }
      }
    })

    const raw = await execute(ctx, lead, 'inspect_session', { session_id: other.id, limit: 2 })
    const res = raw.value as {
      sessionId: string
      title?: string
      logPath?: string
      messageCount: number
      firstPrompt?: { seq: number; role: string; text: string }
      recentMessages: Array<{ seq: number; role: string; senderSessionId?: string; text: string; truncated?: boolean }>
      pendingInbox?: Array<{ senderSessionId: string; kind: string; summary: string }>
    }
    expect(res.sessionId).toBe(other.id)
    expect(res.title).toBe('Refactor auth')
    expect(res.logPath).toBe('/tmp/fake/session.v4.jsonl.zstd')
    expect(res.messageCount).toBe(4)
    expect(res.firstPrompt).toMatchObject({ seq: 2, role: 'user', text: 'First task goal: refactor auth middleware' })
    expect(res.recentMessages.map(m => [m.seq, m.role])).toEqual([
      [7, 'peer'],
      [8, 'assistant']
    ])
    expect(res.recentMessages[0]).toMatchObject({ senderSessionId: lead.id, text: 'Let us split src/ and tests/.' })
    expect(res.recentMessages[1]!.truncated).toBe(true)
    expect(res.recentMessages[1]!.text.length).toBe(1200)
    expect(res.pendingInbox).toHaveLength(1)
    expect(res.pendingInbox![0]).toMatchObject({ senderSessionId: lead.id, kind: 'message', summary: 'Waiting on review' })
    expect(text(raw)).toContain('title: Refactor auth')
    expect(text(raw)).toContain('[pending inbox]')
  })

  it('searches only conversation messages with query and ignores tool events', async () => {
    const { ctx, lead, other } = await setup()
    vi.spyOn(ctx.sessionQuery, 'readSession').mockResolvedValue({
      session: other.session.header,
      events: sampleEvents()
    })

    const hitRaw = await execute(ctx, lead, 'inspect_session', { session_id: other.id, query: 'refactor auth' })
    const hit = hitRaw.value as { sessionId: string; totalMatches: number; matches: Array<{ seq: number; role: string }> }
    expect(hit).toMatchObject({ sessionId: other.id, totalMatches: 1 })
    expect(hit.matches[0]).toMatchObject({ seq: 2, role: 'user' })
    expect(text(hitRaw)).toContain('#2 [user ')

    // Tool call arguments and tool results are completely excluded
    const toolHit = (await execute(ctx, lead, 'inspect_session', { session_id: other.id, query: 'secret_tool' })).value
    expect(toolHit).toEqual({ sessionId: other.id, matches: [], totalMatches: 0 })
  })

  it('reads one conversation message in full by seq with conversation-only neighbors', async () => {
    const { ctx, lead, other } = await setup()
    vi.spyOn(ctx.sessionQuery, 'readSession').mockResolvedValue({
      session: other.session.header,
      events: sampleEvents()
    })

    // seq 6 is assistant after tool/call (3), tool/result (4), empty assistant (5) — previous conversation neighbor is seq 2!
    const readRaw = await execute(ctx, lead, 'inspect_session', { session_id: other.id, seq: 6, before: 1, after: 1 })
    const read = readRaw.value as { message: { seq: number; role: string; text: string }; context: Array<{ seq: number; role: string }> }
    expect(read.message).toMatchObject({ seq: 6, role: 'assistant', text: 'Step 1 done.' })
    expect(read.context.map(m => [m.seq, m.role])).toEqual([
      [2, 'user'],
      [7, 'peer']
    ])
    expect(text(readRaw)).toContain('#6 [assistant ')
    expect(text(readRaw)).toContain('[context]')

    // Reading a tool event seq fails with guidance to use logPath
    expectToolError(await execute(ctx, lead, 'inspect_session', { session_id: other.id, seq: 3 }), 'No conversation message at seq 3')
  })

  it('validates mutually exclusive arguments and refuses hidden subagents', async () => {
    const { ctx, lead, other } = await setup()
    expectToolError(await execute(ctx, lead, 'inspect_session', { session_id: other.id, query: 'a', seq: 2 }), 'cannot be used together')
    expectToolError(await execute(ctx, lead, 'inspect_session', { session_id: other.id, seq: 2, limit: 5 }), 'limit is not valid with seq')
    expectToolError(await execute(ctx, lead, 'inspect_session', { session_id: other.id, before: 2 }), 'before and after are only valid with seq')
    expectToolError(await execute(ctx, lead, 'inspect_session', { session_id: other.id, seq: 2, after: 11 }), 'after must be an integer from 0 through 10')

    const stub = ctx.sessionController as unknown as { list: ReturnType<typeof vi.fn> }
    stub.list.mockResolvedValueOnce({
      items: [{ sessionId: SessionId('sub-1'), updatedAt: 1, running: false, agentAvailable: false, blank: false, origin: 'subagent' }]
    })
    expectToolError(await execute(ctx, lead, 'inspect_session', { session_id: 'sub-1' }), 'Subagent sessions are hidden by default')
  })
})

describe('create_session and send_to_session', () => {
  it('creates sessions with slim receipt and validates cwd/workspace_id conflicts', async () => {
    const { ctx, lead } = await setup()
    vi.spyOn(ctx.workspaceRegistry, 'resolveByPath').mockResolvedValueOnce({ id: 'ws-target', sessionIds: [] } as never)
    const stub = ctx.sessionController as unknown as { create: ReturnType<typeof vi.fn> }
    stub.create.mockResolvedValueOnce({ sessionId: 'fleet-attached', agentPreset: 'ptc' })

    const res = JSON.parse(text(await execute(ctx, lead, 'create_session', { cwd: '/target-location' })))
    expect(res).toEqual({ sessionId: 'fleet-attached' })
    expect(stub.create).toHaveBeenLastCalledWith({ workspaceId: 'ws-target' })

    expectToolError(await execute(ctx, lead, 'create_session', { cwd: '/a', workspace_id: 'ws-1' }), 'not both')
  })

  it('delivers plain and structured messages with slim receipts and enforces boundaries', async () => {
    const { ctx, lead, other, foreign } = await setup()
    const plain = JSON.parse(text(await execute(ctx, lead, 'send_to_session', { session_id: other.id, message: 'ping' })))
    expect(plain).toMatchObject({ sessionId: other.id, delivery: 'queue' })
    expect(Object.keys(plain).sort()).toEqual(['delivery', 'messageId', 'sessionId'])
    await other.whenIdle()

    const prop = JSON.parse(
      text(
        await execute(ctx, lead, 'send_to_session', {
          session_id: other.id,
          message: {
            kind: 'propose',
            task: 'Edit auth',
            scope: ['write:src/auth.ts'],
            summary: 'I own src/auth.ts',
            next: 'Reply accept or block'
          }
        })
      )
    )
    expect(prop).toMatchObject({ sessionId: other.id, delivery: 'steer' })
    await other.whenIdle()

    expectToolError(await execute(ctx, lead, 'send_to_session', { session_id: lead.id, message: 'self' }), 'targets another session')
    expectToolError(await execute(ctx, lead, 'send_to_session', { session_id: foreign.id, message: 'cross' }), 'cross-workspace delivery is disabled')
    expectToolError(await execute(ctx, lead, 'send_to_session', { session_id: other.id, message: 'x'.repeat(20_001) }), 'UTF-16 code units')

    // Persistence failure returns warning
    vi.spyOn(ctx.sessions, 'flush').mockResolvedValueOnce(false)
    const warned = JSON.parse(text(await execute(ctx, lead, 'send_to_session', { session_id: other.id, message: 'warn-test' })))
    expect(warned.warning).toContain('Session persistence did not acknowledge')
    await other.whenIdle()
  })

  it('allows cross-workspace delivery when allowCrossWorkspace is enabled', async () => {
    const { ctx, lead, foreign } = await setup({ allowCrossWorkspace: true }, [textResponse('ack')])
    const res = JSON.parse(text(await execute(ctx, lead, 'send_to_session', { session_id: foreign.id, message: 'hello foreign' })))
    expect(res).toMatchObject({ sessionId: foreign.id, delivery: 'queue' })
    await foreign.whenIdle()
  })
})

describe('plugin lifecycle and registration', () => {
  it('installs the 5 scoped tools and policy, supports new agents, and disposes cleanly', async () => {
    const { ctx, lead, fleetFiber } = await setup()
    const installed = FLEET_TOOLS.map(name => ctx.tools.get(name, scopeOf(lead.ctx))?.name)
    expect(installed).toEqual(FLEET_TOOLS)
    expect(ctx.tools.get('manage_session_inbox', scopeOf(lead.ctx))).toBeUndefined()

    const prompt = renderPrompt(await ctx.systemPrompt.assemble({ scope: scopeOf(lead.ctx), context: {} }))
    expect(prompt).toContain('list_sessions')
    expect(prompt).toContain(lead.id)

    const late = await createTestAgent(ctx, SessionId('fleet-late'), { provider: 'mock', model: 'mock' }, { cwd: lead.session.header.cwd })
    expect(ctx.tools.get('inspect_session', scopeOf(late.ctx))).toBeDefined()

    await fleetFiber.dispose()
    for (const name of FLEET_TOOLS) expect(ctx.tools.get(name, scopeOf(lead.ctx))).toBeUndefined()
  })

  it('guards tools against a missing execution agent', async () => {
    const { ctx } = await setup()
    const lead = ctx.agents.get(SessionId('fleet-lead'))!
    const tool = ctx.tools.get('list_sessions', scopeOf(lead.ctx))!
    await expect(tool.execute({}, { signal: SIGNAL, agent: undefined } as never)).rejects.toThrow('requires a calling Agent')
  })
})
