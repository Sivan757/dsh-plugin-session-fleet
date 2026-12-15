/** Fleet tools loaded from YAML over the real controller, workspace registry, and durable storage. */
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies, provideWorkingDirectoryFixture } from '@deepseek-ai/dsh-agent-loop-testkit'
import AgentDefaultModel from '@deepseek-ai/dsh-agent-default-model'
import SessionController from '@deepseek-ai/dsh-api-session-controller'
import TypertGateway from '@deepseek-ai/dsh-api-gateway'
import RemoteAccess from '@deepseek-ai/dsh-api-remote-access'
import FsLocal from '@deepseek-ai/dsh-fs-local'
import Storage from '@deepseek-ai/dsh-storage'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import * as StorageJson from '@deepseek-ai/dsh-storage-json'
import Typert from '@deepseek-ai/dsh-typert-registry'
import WorkspaceRegistry from '@deepseek-ai/dsh-workspace'
import SessionQuery from '@deepseek-ai/dsh-session-query-sqlite'
import { SessionId } from '@deepseek-ai/dsh-session'
import { ToolCallId, createUserMessage } from '@deepseek-ai/dsh-llm'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { scopeOf } from '@deepseek-ai/dsh-scope'
import { mkdtemp, mkdir, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import * as yaml from 'js-yaml'
import { jsonlPersistencePlugin } from '../testkit/jsonl-persistence.ts'
import { MockAdapter, textResponse, toolCallResponse } from '../testkit/mock-adapter.ts'
import * as fleet from '../src/index.ts'
import { refreshPendingPreviews } from '../src/coordination.ts'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

it('loads the configured fleet with real workspace creation, delivery, inspection, and teardown', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'fleet-loader-smoke-')))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  const cwd = join(root, 'workspace')
  const explicitCwd = join(root, 'explicit')
  await mkdir(cwd)
  await mkdir(explicitCwd)
  const ctx = new Context()
  cleanups.push(() => ctx.fiber.dispose())
  const runtime = {
    name: 'fleet-smoke-runtime',
    async apply(test: Context) {
      await mountAgentLoopTestDependencies(test)
      await test.plugin(jsonlPersistencePlugin, { root: join(root, 'sessions') })
      await test.plugin(SessionQuery, { path: ':memory:', openAt: 'first-search' })
      await test.plugin(AgentLoop, {})
      test.get('llm')!.registerAdapter(['mock'], new MockAdapter([]))
      // Image uploads and GUI receipt transport are outside this text-only test.
      test.provide('attachments', {
        imageLimits: { maxImageBytes: 1024, maxImagesPerMessage: 1, maxMessageImageBytes: 1024, maxImagePixels: 1024, maxImageDimension: 32, mediaTypes: ['image/png'] }
      } as never)
      test.provide('fileUploads', { registerAgentResolver: () => () => {} } as never)
    }
  }
  provideWorkingDirectoryFixture(ctx, cwd)
  ctx.provide('connection', { fetch: { register: () => () => {} } } as never)
  await ctx.plugin(Loader)
  Object.assign(ctx.loader.builtins, {
    runtime,
    storage: Storage,
    json: StorageJson,
    domain: StorageDomain,
    workspace: WorkspaceRegistry,
    typert: Typert,
    access: RemoteAccess,
    filesystem: FsLocal,
    'default-model': AgentDefaultModel,
    'typert-gateway': TypertGateway,
    controller: SessionController,
    fleet
  })
  const entries = yaml.load(await readFile(new URL('../testkit/fleet-smoke.yml', import.meta.url), 'utf8')) as Array<{ id: string; name: string; config?: unknown }>
  const patch = yaml.load(await readFile(new URL('../cordis.patch.yml', import.meta.url), 'utf8')) as Array<{ insert: Array<{ config: fleet.Config }> }>
  for (const entry of entries) {
    if (entry.id === 'json') entry.config = { root: join(root, 'storage') }
    if (entry.id === 'fleet') entry.config = patch[0]!.insert[0]!.config
    await ctx.loader.create(entry)
    await ctx.loader.resolve(entry.id).fiber!.await()
  }
  await ctx.loader.await()
  expect(ctx.get('sessionController')).toBeDefined()
  expect(ctx.get('workspaceRegistry')).toBeDefined()
  const workspace = await ctx.workspaceRegistry.create(cwd)
  const created = await ctx.sessionController.create({ workspaceId: workspace.id })
  const caller = ctx.agents.get(created.sessionId)!
  expect(workspace.sessionIds).toContain(caller.id)
  let call = 0
  const execute = async (name: string, args: unknown, agent = caller, expectError = false) => {
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: ToolCallId('smoke-' + ++call), name, arguments: JSON.stringify(args) }],
      signal: new AbortController().signal,
      agent
    })
    const result = batch.results[0]!.result
    const text = result.content.flatMap(block => (block.type === 'text' ? [block.text] : [])).join('')
    if (expectError) expect(result.isError, text).toBe(true)
    else expect(result.isError, text).not.toBe(true)
    return expectError ? { error: text } : (result.value as Record<string, any>)
  }

  // Only the 5 slimmed tools are registered (manage_session_inbox is removed)
  expect(ctx.tools.get('manage_session_inbox', scopeOf(caller.ctx))).toBeUndefined()

  const explicit = await execute('create_session', { cwd: explicitCwd })
  expect(Object.keys(explicit)).toEqual(['sessionId'])
  expect(ctx.agents.get(SessionId(explicit.sessionId))!.session.header.cwd).toBe(explicitCwd)

  const inherited = await execute('create_session', {})
  expect(workspace.sessionIds).toContain(inherited.sessionId)
  const sent = await execute('send_to_session', { session_id: inherited.sessionId, message: 'loader smoke message' })
  expect(sent).toMatchObject({ sessionId: inherited.sessionId, delivery: 'queue' })
  expect(typeof sent.messageId).toBe('string')
  await ctx.agents.get(SessionId(inherited.sessionId))!.whenIdle()

  const inspected = await execute('inspect_session', { session_id: inherited.sessionId })
  expect(inspected.messageCount).toBe(1)
  expect(inspected.recentMessages[0]).toMatchObject({ role: 'peer', senderSessionId: caller.id })
  expect(inspected.recentMessages[0].text).toContain('loader smoke message')

  const second = await execute('create_session', {})
  await execute('send_to_session', { session_id: second.sessionId, message: 'loader smoke message' })
  await ctx.agents.get(SessionId(second.sessionId))!.whenIdle()

  const child = await ctx.agentLoop.create(SessionId('smoke-child'), { provider: 'mock', model: 'mock', cwd, origin: 'subagent', parentSessionId: caller.id })
  child.followup(createUserMessage({ content: [{ type: 'text', text: 'loader smoke message' }], source: { kind: 'user' } }))
  await child.whenIdle()

  const listed = await execute('list_sessions', { cwd: workspace.path, limit: 1 })
  expect(listed.sessions).toHaveLength(1)
  expect(listed.hasMore).toBe(true)
  const listedAgain = await execute('list_sessions', { cwd: workspace.path, limit: 1, offset: listed.nextOffset })
  expect(listedAgain.sessions[0].sessionId).not.toBe(listed.sessions[0].sessionId)

  // Cold archived session inspection without waking the agent
  const toolText = (options: import('@deepseek-ai/dsh-llm').GenerateOptions) =>
    options.messages
      .findLast(message => message.role === 'tool')!
      .content.flatMap(block => (block.type === 'text' ? [block.text] : []))
      .join('')
  const coldId = SessionId('fleet-native-cold-fixture')
  const original = ctx.agents.get(SessionId(inherited.sessionId))!.session
  const persisted = await ctx.get('sessionPersistence')!.create({ ...original.header, id: coldId })
  try {
    await persisted.append(original.snapshotEvents())
    await persisted.flush()
  } finally {
    await persisted.close()
  }
  expect(ctx.agents.get(coldId)).toBeUndefined()
  const resume = vi.spyOn(ctx.sessionController, 'resolveAgent')
  const nativeSteps: string[] = []
  const capture = (options: import('@deepseek-ai/dsh-llm').GenerateOptions) => {
    const text = toolText(options)
    expect(text).not.toMatch(/^Error:/)
    nativeSteps.push(text)
    return text
  }
  ctx.get('llm')!.registerAdapter(
    ['fleet-native-details'],
    new MockAdapter([
      toolCallResponse('native-overview', 'inspect_session', { session_id: coldId }),
      options => {
        expect(capture(options)).toContain(`session: ${coldId}`)
        return toolCallResponse('native-search', 'inspect_session', { session_id: coldId, query: 'loader smoke message' })
      },
      options => {
        const hitsText = capture(options)
        const match = /#(\d+) \[peer /.exec(hitsText)
        expect(match).not.toBeNull()
        return toolCallResponse('native-read', 'inspect_session', { session_id: coldId, seq: Number(match![1]), before: 0, after: 1 })
      },
      options => {
        const readText = capture(options)
        expect(readText).toContain('[peer ')
        expect(readText).toContain('loader smoke message')
        expect(readText).not.toContain('[context]')
        return textResponse('native detail verified')
      }
    ])
  )
  const reader = await ctx.agentLoop.create(SessionId('fleet-native-reader'), { provider: 'fleet-native-details', model: 'mock' }, { cwd: workspace.path })
  reader.followup(createUserMessage({ content: [{ type: 'text', text: 'Inspect the selected archived session.' }], source: { kind: 'user' } }))
  await reader.whenIdle()
  expect(nativeSteps).toHaveLength(3)
  expect(ctx.agents.get(coldId)).toBeUndefined()
  expect(resume).not.toHaveBeenCalled()

  // Bilateral coordination: propose -> accept -> complete
  const ownerId = SessionId('coord-owner')
  const reviewerId = SessionId('coord-reviewer')
  const sharedFile = join(workspace.path, 'coordination-proof.txt')
  const observed = Promise.withResolvers<void>()
  const receivedCoordination = (options: import('@deepseek-ai/dsh-llm').GenerateOptions) => {
    const message = options.messages.findLast(item => item.role === 'user' && item.source.kind === 'session-fleet')
    if (message?.role !== 'user' || message.source.kind !== 'session-fleet' || message.source.coordination === undefined) throw new Error('missing native coordination message')
    expect(message.content[0]).toMatchObject({ text: expect.stringContaining(message.id) })
    return { id: message.id, contract: message.source.coordination }
  }
  let writes = 0
  let acceptanceId = ''
  ctx.llm.registerAdapter(
    ['coord-owner'],
    new MockAdapter([
      toolCallResponse('coord-discover', 'list_sessions', { cwd: workspace.path }),
      () => toolCallResponse('coord-inspect', 'inspect_session', { session_id: reviewerId }),
      () =>
        toolCallResponse('coord-propose', 'send_to_session', {
          session_id: reviewerId,
          message: {
            kind: 'propose',
            task: 'Implement shared validation',
            scope: ['write:' + sharedFile],
            summary: 'I implement validation. Please review without modifying this file.',
            next: 'Accept the division or identify the overlap before work starts.'
          }
        }),
      options => {
        const receipt = JSON.parse(toolText(options))
        expect(receipt).toMatchObject({ sessionId: reviewerId, delivery: 'steer' })
        expect(typeof receipt.messageId).toBe('string')
        expect(writes).toBe(0)
        return textResponse('Proposal delivered. Awaiting explicit agreement.')
      },
      options => {
        const accepted = receivedCoordination(options)
        expect(accepted.contract).toMatchObject({ kind: 'accept', owner: ownerId, scope: ['write:' + sharedFile] })
        acceptanceId = accepted.id
        writeFileSync(sharedFile, 'validation complete')
        writes++
        return toolCallResponse('coord-complete', 'send_to_session', {
          session_id: reviewerId,
          message: { kind: 'complete', reply_to: acceptanceId, summary: 'Validation complete; artifact is saved at the agreed path.' },
          delivery: 'queue'
        })
      },
      () => textResponse('Completed the agreed scope.')
    ])
  )
  ctx.llm.registerAdapter(
    ['coord-reviewer'],
    new MockAdapter([
      options => {
        const proposed = receivedCoordination(options)
        expect(proposed.contract.kind).toBe('propose')
        return toolCallResponse('coord-accept', 'send_to_session', {
          session_id: ownerId,
          message: { kind: 'accept', reply_to: proposed.id, summary: 'Agreed. I review only and leave the shared file to you.' },
          delivery: 'queue'
        })
      },
      () => textResponse('Accepted the scope; no further acknowledgement is needed.'),
      options => {
        expect(receivedCoordination(options).contract.kind).toBe('complete')
        observed.resolve()
        return textResponse('Completion observed. No acknowledgement sent.')
      }
    ])
  )
  const owner = await ctx.agentLoop.create(ownerId, { provider: 'coord-owner', model: 'mock' }, { cwd: workspace.path })
  const reviewer = await ctx.agentLoop.create(reviewerId, { provider: 'coord-reviewer', model: 'mock' }, { cwd: workspace.path })
  owner.followup(createUserMessage({ content: [{ type: 'text', text: 'Coordinate the authorized shared validation work before editing.' }], source: { kind: 'user' } }))
  await observed.promise
  await owner.whenIdle()
  await reviewer.whenIdle()
  expect(writes).toBe(1)
  expect(await readFile(sharedFile, 'utf8')).toBe('validation complete')

  // Pending inbox visibility in inspect_session overview while target is busy + legacy preview refresh
  const busyOwnerId = SessionId('busy-owner')
  const workStarted = Promise.withResolvers<void>()
  const workCanFinish = Promise.withResolvers<void>()
  ctx.tools.register(
    defineTool({
      name: 'hold_busy_work',
      description: 'Hold a turn open while a peer message is queued.',
      parameters: {},
      output: {
        schema: { type: 'object', additionalProperties: false, properties: { text: { type: 'string', required: true } } },
        render: (_args, value) => [{ type: 'text', text: value.text }]
      },
      async execute() {
        workStarted.resolve()
        await workCanFinish.promise
        return { text: 'done' }
      }
    })
  )
  ctx.llm.registerAdapter(['busy-owner'], new MockAdapter([toolCallResponse('hold-1', 'hold_busy_work', {}), () => textResponse('finished busy work')]))
  const busyOwner = await ctx.agentLoop.create(busyOwnerId, { provider: 'busy-owner', model: 'mock' }, { cwd: workspace.path })
  busyOwner.followup(createUserMessage({ content: [{ type: 'text', text: 'Start long task.' }], source: { kind: 'user' } }))
  await workStarted.promise
  try {
    const queuedNote = await execute('send_to_session', { session_id: busyOwnerId, message: 'queued peer update', delivery: 'queue' })
    const overview = await execute('inspect_session', { session_id: busyOwnerId })
    expect(overview.running).toBe(true)
    expect(overview.pendingInbox).toEqual([{ messageId: queuedNote.messageId, senderSessionId: caller.id, kind: 'message', summary: 'queued peer update' }])
    // Verify legacy preview refresh upgrades old system-reminder framing
    const legacyMsg = createUserMessage({
      content: [
        { type: 'text', text: `<system-reminder>\nMessage from session "${caller.id}"\n</system-reminder>\n\n` },
        { type: 'text', text: 'legacy queued note' }
      ],
      source: { kind: 'session-fleet', senderSessionId: caller.id }
    })
    busyOwner.followup(legacyMsg)
    expect(refreshPendingPreviews(busyOwner)).toBe(1)
  } finally {
    workCanFinish.resolve()
    await busyOwner.whenIdle()
  }

  await ctx.loader.resolve('fleet').fiber!.dispose()
  expect(ctx.tools.get('send_to_session', scopeOf(caller.ctx))).toBeUndefined()
})
