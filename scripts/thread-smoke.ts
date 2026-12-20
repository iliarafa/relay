import type { ThreadMessage } from '@/lib/storage/db'
import { textOf } from '@/lib/messageText'
import { mergePrompt, relayPrompt, synthesizePrompt, debateOpenPrompt } from '@/lib/prompts'
import { toProviderMessages } from '@/state/thread'
import type { ProviderMessage } from '@/lib/providers'

function eq(label: string, got: unknown, want: unknown) {
  const a = JSON.stringify(got)
  const b = JSON.stringify(want)
  if (a === b) console.log(`ok  ${label}`)
  else {
    console.error(`FAIL ${label}\n  got:  ${a}\n  want: ${b}`)
    process.exitCode = 1
  }
}

function has(label: string, haystack: string, needle: string) {
  if (haystack.includes(needle)) console.log(`ok  ${label}`)
  else {
    console.error(`FAIL ${label}\n  missing: ${JSON.stringify(needle)}`)
    process.exitCode = 1
  }
}

function lacks(label: string, haystack: string, needle: string) {
  if (!haystack.includes(needle)) console.log(`ok  ${label}`)
  else {
    console.error(`FAIL ${label}\n  should not contain: ${JSON.stringify(needle)}`)
    process.exitCode = 1
  }
}

function msg(partial: Partial<ThreadMessage> & Pick<ThreadMessage, 'role'>): ThreadMessage {
  return {
    id: Math.random().toString(36).slice(2),
    content: [{ type: 'text', text: 'body' }],
    createdAt: 0,
    ...partial,
  }
}

function providerText(m: ProviderMessage): string {
  return m.content
    .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
    .map((b) => b.text)
    .join('')
}

function joined(msgs: ProviderMessage[]): string {
  return msgs.map((m) => `${m.role}:${providerText(m)}`).join('\n---\n')
}

function rolesAlternate(msgs: ProviderMessage[]): boolean {
  for (let i = 1; i < msgs.length; i++) {
    if (msgs[i].role === msgs[i - 1].role) return false
  }
  return true
}

function countOccurrences(haystack: string, needle: string): number {
  let n = 0
  let from = 0
  while (true) {
    const i = haystack.indexOf(needle, from)
    if (i === -1) return n
    n++
    from = i + needle.length
  }
}

const question = 'Should we ship on Friday?'
const claudeBody = 'Claude says wait until Monday because the tests are still red.'
const grokBody = 'Grok says ship Friday if the rollback plan is written down.'

// --- plain user/assistant turns stay intact
const plain: ThreadMessage[] = [
  msg({ role: 'user', content: [{ type: 'text', text: question }] }),
  msg({
    role: 'assistant',
    provider: 'claude',
    content: [{ type: 'text', text: claudeBody }],
  }),
]
const plainOut = toProviderMessages(plain, 'claude')
eq('plain thread keeps two turns', plainOut.length, 2)
eq('plain thread starts with user', plainOut[0]?.role, 'user')
eq('plain thread assistant stays assistant for Claude', plainOut[1]?.role, 'assistant')
eq('plain thread roles alternate', rolesAlternate(plainOut), true)

// --- relay: skip the source assistant body; relayPrompt already embeds it
const relayText = relayPrompt('claude', claudeBody)
const relayThread: ThreadMessage[] = [
  msg({ role: 'user', content: [{ type: 'text', text: question }] }),
  msg({
    role: 'assistant',
    provider: 'claude',
    content: [{ type: 'text', text: claudeBody }],
  }),
  msg({
    role: 'user',
    origin: { kind: 'relay', from: 'claude' },
    content: [{ type: 'text', text: relayText }],
  }),
]
const relayOut = toProviderMessages(relayThread, 'grok')
eq('relay request roles alternate for Anthropic', rolesAlternate(relayOut), true)
eq('relay request is a single merged user turn', relayOut.map((m) => m.role), ['user'])
eq(
  'relay does not send Claude body twice',
  countOccurrences(joined(relayOut), claudeBody),
  1,
)
has('relay prompt is still sent', joined(relayOut), 'do not repeat it verbatim')
lacks('relay does not wrap the skipped turn as attributed context', joined(relayOut), '[Claude said:]')

// --- synthesize: skip the source assistant body; synthesizePrompt already embeds it
const synthPrompt = synthesizePrompt('claude', claudeBody)
const synthThread: ThreadMessage[] = [
  msg({ role: 'user', content: [{ type: 'text', text: question }] }),
  msg({
    role: 'assistant',
    provider: 'claude',
    content: [{ type: 'text', text: claudeBody }],
  }),
  msg({
    role: 'user',
    origin: { kind: 'synthesize', from: 'claude' },
    content: [{ type: 'text', text: synthPrompt }],
  }),
]
const synthOut = toProviderMessages(synthThread, 'grok')
eq('synthesize request roles alternate for Anthropic', rolesAlternate(synthOut), true)
eq('synthesize request is a single merged user turn', synthOut.map((m) => m.role), ['user'])
eq(
  'synthesize does not send Claude body twice',
  countOccurrences(joined(synthOut), claudeBody),
  1,
)
has('synthesize prompt is still sent', joined(synthOut), 'Critique and synthesize')
lacks('synthesize does not wrap the skipped turn as attributed context', joined(synthOut), '[Claude said:]')

// --- merge: skip the other model's last turn; mergePrompt already quotes it.
// The receiving model's own earlier answer stays as an assistant turn.
const mergeText = mergePrompt('grok', grokBody, 'claude', claudeBody)
const mergeThread: ThreadMessage[] = [
  msg({ role: 'user', content: [{ type: 'text', text: question }] }),
  msg({
    role: 'assistant',
    provider: 'claude',
    content: [{ type: 'text', text: claudeBody }],
  }),
  msg({
    role: 'user',
    origin: { kind: 'relay', from: 'claude' },
    content: [{ type: 'text', text: relayPrompt('claude', claudeBody) }],
  }),
  msg({
    role: 'assistant',
    provider: 'grok',
    content: [{ type: 'text', text: grokBody }],
  }),
  msg({
    role: 'user',
    origin: { kind: 'merge', from: 'grok' },
    content: [{ type: 'text', text: mergeText }],
  }),
]
const mergeOut = toProviderMessages(mergeThread, 'claude')
eq('merge request roles alternate for Anthropic', rolesAlternate(mergeOut), true)
eq('merge request roles', mergeOut.map((m) => m.role), ['user', 'assistant', 'user'])
eq(
  'merge keeps Claude own prior answer as assistant',
  providerText(mergeOut[1]!),
  claudeBody,
)
eq(
  'merge does not send Grok body twice',
  countOccurrences(joined(mergeOut), grokBody),
  1,
)
has('merge prompt is still sent', joined(mergeOut), 'best of both')
lacks('merge does not wrap the skipped Grok turn as attributed context', joined(mergeOut), '[Grok said:]')

// --- debate: opening prompt embeds the source body, but the skip rule is
// limited to relay/synthesize/merge. Cross-provider turns still convert to
// attributed user context, then merge so Anthropic still sees alternating roles.
const debatePrompt = debateOpenPrompt('claude', claudeBody)
const debateThread: ThreadMessage[] = [
  msg({ role: 'user', content: [{ type: 'text', text: question }] }),
  msg({
    role: 'assistant',
    provider: 'claude',
    content: [{ type: 'text', text: claudeBody }],
  }),
  msg({
    role: 'user',
    origin: { kind: 'debate', from: 'claude' },
    content: [{ type: 'text', text: debatePrompt }],
  }),
]
const debateOut = toProviderMessages(debateThread, 'grok')
eq('debate request roles alternate for Anthropic', rolesAlternate(debateOut), true)
eq('debate request is a single merged user turn', debateOut.map((m) => m.role), ['user'])
has('debate still attributes the prior Claude turn', joined(debateOut), '[Claude said:]')
has('debate prompt is still sent', joined(debateOut), 'Challenge it')

// Sanity: skipped messages are identified by origin.from matching the prior provider.
const mismatch: ThreadMessage[] = [
  msg({
    role: 'assistant',
    provider: 'claude',
    content: [{ type: 'text', text: claudeBody }],
  }),
  msg({
    role: 'user',
    origin: { kind: 'synthesize', from: 'grok' },
    content: [{ type: 'text', text: synthesizePrompt('grok', grokBody) }],
  }),
]
const mismatchOut = toProviderMessages(mismatch, 'claude')
eq('mismatched synthesize origin does not skip Claude', mismatchOut[0]?.role, 'assistant')
eq('mismatched synthesize still alternates after conversion', rolesAlternate(mismatchOut), true)

eq('textOf helper still reads assistant body', textOf(plain[1]!), claudeBody)
