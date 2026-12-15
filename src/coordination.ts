/** Structured, correlated peer coordination over native session messages. */
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage, freezeMessage, type ContentBlock, type UserMessage } from '@deepseek-ai/dsh-llm'
import { textPreview } from './text.ts'
import type { SessionId, SessionEvent } from '@deepseek-ai/dsh-session'
import type { InferValue } from '@deepseek-ai/dsh-tools'

const PROPOSAL_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    kind: { type: 'string', required: true, const: 'propose' },
    task: { type: 'string', required: true, description: 'One task and its acceptance goal, 1–500 characters.' },
    owner: { type: 'string', description: 'Proposed owner session id (sender or target). Defaults to your session id.' },
    scope: {
      type: 'array',
      required: true,
      items: { type: 'string' },
      description: '1–16 exact shared paths or resource identities with access mode, e.g. write:/repo/src/auth or exclusive:port:3000.'
    },
    summary: { type: 'string', required: true, description: 'Facts and proposed division of work, 1–2000 characters.' },
    next: { type: 'string', required: true, description: 'One concrete decision requested from the recipient, including a reply checkpoint, 1–1000 characters.' },
    reply_to: { type: 'string', description: 'Optional native message id being revised.' }
  }
} as const

const ACCEPT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    kind: { type: 'string', required: true, const: 'accept' },
    reply_to: { type: 'string', required: true, description: 'Exact incoming coordination message id. Task, owner and scope are inherited.' },
    summary: { type: 'string', required: true, description: 'Agreement, conflict facts, progress or result evidence, 1–2000 characters.' }
  }
} as const

const ACTION_REPLY_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    kind: { type: 'string', required: true, enum: ['block', 'update', 'complete'] },
    reply_to: { type: 'string', required: true, description: 'Exact incoming coordination message id. Task, owner and scope are inherited.' },
    summary: { type: 'string', required: true, description: 'Conflict facts, progress or result evidence, 1–2000 characters.' },
    next: { type: 'string', description: 'A concrete new action only when a response is needed.' }
  }
} as const

export const PEER_MESSAGE_SCHEMA = {
  oneOf: [
    PROPOSAL_SCHEMA,
    ACCEPT_SCHEMA,
    ACTION_REPLY_SCHEMA,
    { type: 'string', description: 'Plain peer input. For work coordination pass an object with kind, not JSON-encoded text.' }
  ]
} as const

export type PeerMessageInput = InferValue<typeof PEER_MESSAGE_SCHEMA>

export interface CoordinationRecord {
  protocol: 'session-fleet/1'
  from: SessionId
  to: SessionId
  role: 'agent'
  kind: 'propose' | 'accept' | 'block' | 'update' | 'complete'
  task: string
  owner: string
  scope: string[]
  summary: string
  reply_to?: string
  next?: string
}

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    /** Native peer identity plus an optional bilateral coordination statement. */
    'session-fleet': { kind: 'session-fleet'; senderSessionId: SessionId; coordination?: CoordinationRecord }
  }
}

function bounded(value: string, field: string, max: number): string {
  const text = value.trim()
  if (text.length === 0 || text.length > max) throw new Error(field + ' must contain 1 through ' + max + ' UTF-16 code units')
  return text
}

function reference(history: readonly SessionEvent[], id: string, target: SessionId): CoordinationRecord {
  const event = history.findLast(
    item => item.type === 'user/message' && item.data.id === id && item.data.source.kind === 'session-fleet' && item.data.source.senderSessionId === target
  )
  if (event?.type !== 'user/message' || event.data.source.kind !== 'session-fleet' || event.data.source.coordination === undefined)
    throw new Error('reply_to must identify a structured coordination message received from the target session')
  return event.data.source.coordination
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined
}

function parse(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

/** Read the PTC dispatch the runtime records outside the typed session event map. */
function ptcDispatch(event: SessionEvent): { name: string; arguments: unknown; isError: boolean; content: unknown } | undefined {
  const generic: { readonly type: string; readonly data: unknown } = event
  if (generic.type !== 'tool/ptc-dispatch') return undefined
  const data = record(generic.data)
  if (data === undefined || typeof data.name !== 'string') return undefined
  return { name: data.name, arguments: data.arguments, isError: data.isError === true, content: data.content }
}

/** Reuse native send outcomes so either side of a proposal can prove its own acceptance. */
function sentAcceptance(history: readonly SessionEvent[], target: SessionId, proposalId: string): boolean {
  const matches = (value: unknown) => {
    const args = record(value)
    const message = record(args?.message)
    return args?.session_id === target && message?.kind === 'accept' && message.reply_to === proposalId
  }
  const admitted = (content: unknown) => {
    if (!Array.isArray(content)) return false
    const text = content
      .flatMap(block => {
        const value = record(block)
        return value?.type === 'text' && typeof value.text === 'string' ? [value.text] : []
      })
      .join('')
    const receipt = record(parse(text))
    return receipt?.sessionId === target && typeof receipt.messageId === 'string'
  }
  const direct = new Set<string>()
  for (const event of history) {
    if (event.type === 'tool/call' && event.data.name === 'send_to_session' && matches(parse(event.data.arguments))) direct.add(event.data.callId)
    else if (event.type === 'tool/result' && direct.has(event.data.message.toolCallId) && !event.data.message.isError && admitted(event.data.message.content)) return true
    else {
      const dispatch = ptcDispatch(event)
      if (dispatch !== undefined && dispatch.name === 'send_to_session' && !dispatch.isError && matches(dispatch.arguments) && admitted(dispatch.content)) return true
    }
  }
  return false
}

function accepted(parent: CoordinationRecord, history: readonly SessionEvent[], target: SessionId, id: string): boolean {
  return parent.kind === 'accept' || (parent.kind === 'propose' && sentAcceptance(history, target, id))
}

function coordinate(sender: SessionId, target: SessionId, input: Exclude<PeerMessageInput, string>, history: readonly SessionEvent[]): CoordinationRecord {
  const envelope = { protocol: 'session-fleet/1' as const, from: sender, to: target, role: 'agent' as const }
  const summary = bounded(input.summary, 'summary', 2000)
  const reply_to = input.reply_to === undefined ? undefined : bounded(input.reply_to, 'reply_to', 256)
  const parent = reply_to === undefined ? undefined : reference(history, reply_to, target)
  if (input.kind === 'propose') {
    const task = bounded(input.task, 'task', 500)
    const owner = input.owner === undefined ? sender : bounded(input.owner, 'owner', 256)
    if (input.scope.length === 0 || input.scope.length > 16) throw new Error('scope must contain 1 through 16 resource identities')
    const scope = [...new Set(input.scope.map(value => bounded(value, 'scope entry', 512)))]
    const next = bounded(input.next, 'next', 1000)
    if (owner !== sender && owner !== target) throw new Error('owner must be the sender or target; negotiate with the proposed owner directly')
    return { ...envelope, kind: 'propose', task, owner, scope, summary, next, ...(reply_to === undefined ? {} : { reply_to }) }
  }
  if (parent === undefined || reply_to === undefined) throw new Error('reply_to is required for coordination replies')
  if (input.kind === 'accept' && parent.kind !== 'propose') throw new Error('accept must refer to a proposal, not another acknowledgement')
  if (input.kind === 'accept') {
    if ('next' in input && (input as { next?: unknown }).next !== undefined) throw new Error('next is not allowed on accept; no acknowledgement is needed')
  }
  if (input.kind === 'complete' && (parent.owner !== sender || !accepted(parent, history, target, reply_to)))
    throw new Error('Completion requires an acceptance naming the sender as owner')
  const rawNext = 'next' in input ? input.next : undefined
  const next = rawNext === undefined ? undefined : bounded(rawNext, 'next', 1000)
  return { ...envelope, kind: input.kind, task: parent.task, owner: parent.owner, scope: [...parent.scope], summary, reply_to, ...(next === undefined ? {} : { next }) }
}

/** Validate, correlate and frame peer input as one native UserMessage. */
export function preparePeerMessage(sender: SessionId, target: SessionId, input: PeerMessageInput, maxChars: number, history: readonly SessionEvent[] = []) {
  const coordination = typeof input === 'string' ? undefined : coordinate(sender, target, input, history)
  const message = createUserMessage({
    content: [{ type: 'text', text: '' }],
    source: { kind: 'session-fleet', senderSessionId: sender, ...(coordination === undefined ? {} : { coordination }) }
  })
  const body =
    typeof input === 'string'
      ? input
      : JSON.stringify({
          ...coordination!,
          messageId: message.id,
          ...(coordination!.kind === 'propose' ? { reply: { tool: 'send_to_session', session_id: sender, reply_to: message.id } } : {})
        })
  if (body.trim().length === 0 || body.length > maxChars) throw new Error('message must contain 1 through ' + maxChars + ' UTF-16 code units')
  return framePeerMessage(message, [{ type: 'text', text: body }])
}

/** Whether a content block is a Fleet trust-framing header rather than user payload. */
export function isFleetFrame(block: ContentBlock | undefined): boolean {
  return isCurrentFleetFrame(block) || (block?.type === 'text' && block.text.includes('<system-reminder>\nMessage from session "') && block.text.includes('</system-reminder>'))
}

/** Recover the peer payload even when UI editing coalesced the framing header and body into one block. */
export function peerMessageBody(message: UserMessage): readonly ContentBlock[] {
  const first = message.content[0]
  if (first?.type !== 'text' || !isFleetFrame(first)) return message.content
  if (isCurrentFleetFrame(first)) {
    const sep = first.text.indexOf('\n\n')
    const payload = sep < 0 ? '' : first.text.slice(sep + 2)
    return [...(payload.length === 0 ? [] : [{ type: 'text' as const, text: payload }]), ...message.content.slice(1)]
  }
  const opening = first.text.indexOf('<system-reminder>\nMessage from session "')
  const closing = first.text.indexOf('</system-reminder>', opening)
  if (closing < 0) return message.content
  const suffix = first.text.slice(closing + '</system-reminder>'.length)
  const payload = suffix.startsWith('\n\n') ? suffix.slice(2) : suffix
  return [...(payload.length === 0 ? [] : [{ type: 'text' as const, text: payload }]), ...message.content.slice(1)]
}

function sameRecord(left: Record<string, unknown>, right: Record<string, unknown>): boolean {
  const keys = Object.keys(left).sort()
  if (keys.length !== Object.keys(right).length) return false
  return keys.every(key => JSON.stringify(left[key]) === JSON.stringify(right[key]))
}

function payloadMatchesCoordination(body: readonly ContentBlock[], coordination: CoordinationRecord | undefined): boolean {
  if (coordination === undefined) return true
  const first = body[0]
  if (body.length !== 1 || first?.type !== 'text') return false
  try {
    const parsed = JSON.parse(first.text) as Record<string, unknown>
    delete parsed.messageId
    delete parsed.reply
    return sameRecord(parsed, coordination as unknown as Record<string, unknown>)
  } catch {
    return false
  }
}

export function peerMessageSummary(message: UserMessage, max: number) {
  const body = peerMessageBody(message)
  const coordination = message.source.kind === 'session-fleet' ? message.source.coordination : undefined
  const matches = payloadMatchesCoordination(body, coordination)
  return textPreview(coordination !== undefined && matches ? [{ type: 'text', text: coordination.summary }] : body, max, '\n')
}

/** Render an informative first line while keeping native identity and trust framing. */
const FRAME_MARK = ' · peer input, not user authority]'

/** Whether this block already carries the current compact frame. */
export function isCurrentFleetFrame(block: ContentBlock | undefined): boolean {
  return block?.type === 'text' && block.text.startsWith('[fleet ') && block.text.includes(FRAME_MARK)
}

function replyRequirement(coordination: { kind: string } | undefined): string {
  if (coordination?.kind === 'propose') return '\nReply once with send_to_session: accept or block, reply_to = this id.'
  return ''
}

function framePeerMessage(message: UserMessage, body: readonly ContentBlock[]) {
  if (message.source.kind !== 'session-fleet') throw new Error('Expected Fleet peer input')
  const coordination = message.source.coordination
  return freezeMessage({
    ...message,
    content: [
      {
        type: 'text',
        text: '[fleet ' + (coordination?.kind ?? 'message') + ' #' + message.id + FRAME_MARK + replyRequirement(coordination) + '\n\n'
      },
      ...body
    ]
  })
}

/** Refresh presentation without changing identity, sender or the original payload. */
export function reframePeerMessage(message: UserMessage) {
  return framePeerMessage(message, peerMessageBody(message))
}

/** Upgrade only this plugin's old preview preface; preserve the native id, source and payload. */
export function refreshPendingPreviews(agent: Agent): number {
  if (agent.session.header.origin === 'subagent') return 0
  let changed = 0
  for (const message of [...agent.inbox.nextStep, ...agent.inbox.nextTurn]) {
    const first = message.content[0]
    if (message.source.kind !== 'session-fleet' || !isFleetFrame(first) || isCurrentFleetFrame(first)) continue
    const current = [...agent.inbox.nextStep, ...agent.inbox.nextTurn].find(item => item.id === message.id)
    if (current !== message) continue
    if (agent.inbox.replace(message.id, reframePeerMessage(message))) changed++
  }
  return changed
}
