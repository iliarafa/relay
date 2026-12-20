#!/usr/bin/env node
/**
 * Zero-dependency Relay cross-model eval runner.
 * Node 20+ ESM. Live runs need ANTHROPIC_API_KEY and XAI_API_KEY.
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '../..')
const CASES_PATH = join(HERE, 'cases.json')
const PROMPTS_PATH = join(ROOT, 'src/lib/prompts.ts')
const MODELS_PATH = join(ROOT, 'src/lib/models.ts')
const THREAD_PATH = join(ROOT, 'src/state/thread.ts')

const ANTHROPIC_URL = 'https://api.anthropic.com/v1/messages'
const XAI_URL = 'https://api.x.ai/v1/chat/completions'
const ANTHROPIC_VERSION = '2023-06-01'
const DEFAULT_DIRECTIONS = ['claude->grok', 'grok->claude']
const DEFAULT_CONCURRENCY = 4
const DEFAULT_OUT = 'evals/relay/results'
const MAX_RETRIES = 5
const EVAL_MAX_TOKENS = 4096
const JUDGE_MAX_TOKENS = 4096

// USD per million tokens. Estimates for scorecard totals, not invoices.
const PRICE_PER_MTOK = {
  'claude-fable-5-2': { input: 3, output: 15 },
  'claude-opus-5-5': { input: 5, output: 25 },
  'grok-4.7': { input: 3, output: 15 },
}

const MODES = new Set([
  'synthesize',
  'merge',
  'debate-open',
  'debate-reply',
  'debate-synthesis',
  'relay',
])

function usage() {
  return `Usage: node evals/relay/run-eval.mjs [flags]

  --directions=claude->grok,grok->claude
  --cases=1,2
  --claude-model=claude-fable-5-2
  --grok-model=grok-4.7
  --concurrency=4
  --judge=claude-opus-5-5
  --out=evals/relay/results
  --dry-run
  --help
`
}

function parseArgs(argv) {
  const flags = {
    directions: [...DEFAULT_DIRECTIONS],
    cases: null,
    claudeModel: null,
    grokModel: null,
    concurrency: DEFAULT_CONCURRENCY,
    judge: null,
    out: DEFAULT_OUT,
    dryRun: false,
    help: false,
  }
  for (const raw of argv) {
    if (raw === '--dry-run') flags.dryRun = true
    else if (raw === '--help' || raw === '-h') flags.help = true
    else if (raw.startsWith('--directions=')) {
      flags.directions = splitList(raw.slice('--directions='.length))
    } else if (raw.startsWith('--cases=')) {
      flags.cases = splitList(raw.slice('--cases='.length))
    } else if (raw.startsWith('--claude-model=')) {
      flags.claudeModel = raw.slice('--claude-model='.length)
    } else if (raw.startsWith('--grok-model=')) {
      flags.grokModel = raw.slice('--grok-model='.length)
    } else if (raw.startsWith('--concurrency=')) {
      flags.concurrency = Number(raw.slice('--concurrency='.length))
    } else if (raw.startsWith('--judge=')) {
      flags.judge = raw.slice('--judge='.length)
    } else if (raw.startsWith('--out=')) {
      flags.out = raw.slice('--out='.length)
    } else {
      throw new Error(`Unknown flag: ${raw}\n\n${usage()}`)
    }
  }
  if (!Number.isInteger(flags.concurrency) || flags.concurrency < 1) {
    throw new Error('--concurrency must be an integer >= 1')
  }
  for (const direction of flags.directions) {
    if (!DEFAULT_DIRECTIONS.includes(direction)) {
      throw new Error(`Unknown direction: ${direction}`)
    }
  }
  return flags
}

function splitList(value) {
  return value
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean)
}

function extractExportedString(source, name) {
  const start = source.indexOf(`export const ${name}`)
  if (start === -1) throw new Error(`Missing export const ${name}`)
  const eq = source.indexOf('=', start)
  if (eq === -1) throw new Error(`Missing assignment for ${name}`)
  let i = eq + 1
  while (i < source.length && /\s/.test(source[i])) i += 1
  const quote = source[i]
  if (quote !== "'" && quote !== '"' && quote !== '`') {
    throw new Error(`Expected string literal for ${name}`)
  }
  i += 1
  let out = ''
  while (i < source.length) {
    const ch = source[i]
    if (ch === '\\') {
      out += source[i + 1] ?? ''
      i += 2
      continue
    }
    if (ch === quote) return out
    out += ch
    i += 1
  }
  throw new Error(`Unterminated string for ${name}`)
}

function providerLabel(provider) {
  return provider === 'claude' ? 'Claude' : 'Grok'
}

function mirrorPrompts(rules) {
  return {
    DEBATE_TURN_RULES: rules.DEBATE_TURN_RULES,
    SYNTHESIZE_RULES: rules.SYNTHESIZE_RULES,
    MERGE_RULES: rules.MERGE_RULES,
    DEBATE_SYNTHESIS_RULES: rules.DEBATE_SYNTHESIS_RULES,
    relayPrompt(from, body) {
      return `Here is what ${providerLabel(from)} just answered. Respond with your own take: add what's missing, fix anything weak, and do not repeat it verbatim while still honoring the user's original constraints.\n\n${body}`
    },
    synthesizePrompt(from, body) {
      return `Here is what ${providerLabel(from)} said. Critique and synthesize. ${rules.SYNTHESIZE_RULES}\n\n${body}`
    },
    mergePrompt(from, fromBody, self, selfBody) {
      return `Here is what ${providerLabel(from)} said:\n\n${fromBody}\n\nAnd here is what you (${providerLabel(self)}) said earlier:\n\n${selfBody}\n\nMerge the two into the best of both. ${rules.MERGE_RULES}`
    },
    debateOpenPrompt(from, body) {
      return `Here is what ${providerLabel(from)} said. Challenge it: find weaknesses, correct errors, and add what's missing. Be substantive, not polite. ${rules.DEBATE_TURN_RULES}\n\n${body}`
    },
    debateReplyPrompt(from) {
      return `Respond to ${providerLabel(from)}'s critique above: defend what holds up, concede what doesn't, and improve the answer. ${rules.DEBATE_TURN_RULES}`
    },
    debateSynthesisPrompt() {
      return `The debate is over. Write your final, best answer to the original question, incorporating the valid points raised on both sides. ${rules.DEBATE_SYNTHESIS_RULES}`
    },
  }
}

async function tryImport(absPath) {
  try {
    return await import(pathToFileURL(absPath).href)
  } catch {
    return null
  }
}

async function loadRelay() {
  const [promptsSource, modelsSource, threadSource] = await Promise.all([
    readFile(PROMPTS_PATH, 'utf8'),
    readFile(MODELS_PATH, 'utf8'),
    readFile(THREAD_PATH, 'utf8'),
  ])

  const extractedModels = {
    CLAUDE_FABLE_ID: extractExportedString(modelsSource, 'CLAUDE_FABLE_ID'),
    CLAUDE_OPUS_ID: extractExportedString(modelsSource, 'CLAUDE_OPUS_ID'),
    GROK_47_ID: extractExportedString(modelsSource, 'GROK_47_ID'),
  }
  const extractedRules = {
    DEBATE_TURN_RULES: extractExportedString(promptsSource, 'DEBATE_TURN_RULES'),
    SYNTHESIZE_RULES: extractExportedString(promptsSource, 'SYNTHESIZE_RULES'),
    MERGE_RULES: extractExportedString(promptsSource, 'MERGE_RULES'),
    DEBATE_SYNTHESIS_RULES: extractExportedString(promptsSource, 'DEBATE_SYNTHESIS_RULES'),
  }

  const importedPrompts = await tryImport(PROMPTS_PATH)
  const importedModels = await tryImport(MODELS_PATH)
  const prompts = importedPrompts ?? mirrorPrompts(extractedRules)
  const models = importedModels ?? extractedModels

  assertDrift(promptsSource, threadSource, prompts, extractedRules, models, extractedModels)
  return { prompts, models, promptsSource, threadSource }
}

function assertDrift(promptsSource, threadSource, prompts, extractedRules, models, extractedModels) {
  const problems = []
  for (const key of ['CLAUDE_FABLE_ID', 'CLAUDE_OPUS_ID', 'GROK_47_ID']) {
    if (models[key] !== extractedModels[key]) {
      problems.push(`${key} import/extract mismatch`)
    }
  }
  for (const key of [
    'DEBATE_TURN_RULES',
    'SYNTHESIZE_RULES',
    'MERGE_RULES',
    'DEBATE_SYNTHESIS_RULES',
  ]) {
    if (prompts[key] !== extractedRules[key]) {
      problems.push(`${key} drifted from src/lib/prompts.ts`)
    }
    if (!promptsSource.includes(extractedRules[key])) {
      problems.push(`${key} missing from src/lib/prompts.ts`)
    }
  }

  const sample = 'SAMPLE_BODY'
  const checks = [
    [prompts.synthesizePrompt('claude', sample), extractedRules.SYNTHESIZE_RULES],
    [prompts.mergePrompt('grok', 'FROM', 'claude', 'SELF'), extractedRules.MERGE_RULES],
    [prompts.debateOpenPrompt('claude', sample), extractedRules.DEBATE_TURN_RULES],
    [prompts.debateReplyPrompt('grok'), extractedRules.DEBATE_TURN_RULES],
    [prompts.debateSynthesisPrompt(), extractedRules.DEBATE_SYNTHESIS_RULES],
  ]
  for (const [built, rule] of checks) {
    if (!built.includes(rule)) problems.push('prompt builder omitted its rule string')
  }
  if (typeof prompts.relayPrompt !== 'function') {
    problems.push('relayPrompt missing from src/lib/prompts.ts')
  } else if (!prompts.relayPrompt('claude', sample).includes(sample)) {
    problems.push('relayPrompt dropped the source body')
  }
  if (!promptsSource.includes('export function relayPrompt')) {
    problems.push('src/lib/prompts.ts no longer exports relayPrompt')
  }
  if (!threadSource.includes('relayPrompt(source.provider, body)')) {
    problems.push('src/state/thread.ts no longer uses relayPrompt for relay handoffs')
  }
  if (!prompts.synthesizePrompt('claude', sample).includes(sample)) {
    problems.push('synthesizePrompt dropped the source body')
  }
  if (!prompts.mergePrompt('grok', 'FROM', 'claude', 'SELF').includes('FROM')) {
    problems.push('mergePrompt dropped the other model body')
  }
  if (!threadSource.includes('function toProviderMessages')) {
    problems.push('src/state/thread.ts no longer defines toProviderMessages')
  }
  if (!threadSource.includes("[${fromLabel} said:]")) {
    problems.push('toProviderMessages attribution drifted')
  }
  if (problems.length) {
    throw new Error(`Relay source drift:\n- ${problems.join('\n- ')}`)
  }
}

function textOf(message) {
  return message.content
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('')
}

function mergeContentBlocks(a, b) {
  const out = []
  for (const block of [...a, ...b]) {
    const last = out[out.length - 1]
    if (block.type === 'text' && last && last.type === 'text') {
      out[out.length - 1] = { type: 'text', text: `${last.text}\n\n${block.text}` }
    } else {
      out.push(block)
    }
  }
  return out
}

/** Mirrors Relay's toProviderMessages in src/state/thread.ts. */
function toProviderMessages(msgs, targetProvider) {
  const skipIdx = new Set()
  for (let i = 0; i < msgs.length - 1; i++) {
    const curr = msgs[i]
    const next = msgs[i + 1]
    const handoffKind = next.origin?.kind
    if (
      curr.role === 'assistant' &&
      curr.provider &&
      curr.provider !== targetProvider &&
      next.role === 'user' &&
      (handoffKind === 'relay' ||
        handoffKind === 'synthesize' ||
        handoffKind === 'merge') &&
      next.origin.from === curr.provider
    ) {
      skipIdx.add(i)
    }
  }

  const stage1 = []
  for (let i = 0; i < msgs.length; i++) {
    if (skipIdx.has(i)) continue
    const m = msgs[i]
    if (m.role === 'assistant' && m.provider && m.provider !== targetProvider) {
      const body = textOf(m)
      const newContent = [{ type: 'text', text: `[${providerLabel(m.provider)} said:]\n\n${body}` }]
      for (const block of m.content) {
        if (block.type === 'image') newContent.push(block)
      }
      stage1.push({ role: 'user', content: newContent })
    } else {
      stage1.push({ role: m.role, content: [...m.content], provider: m.provider })
    }
  }

  const out = []
  for (const m of stage1) {
    const last = out[out.length - 1]
    if (last && last.role === m.role) {
      last.content = mergeContentBlocks(last.content, m.content)
    } else {
      out.push({ role: m.role, content: m.content, provider: m.provider })
    }
  }
  return out
}

function msg(role, text, extra = {}) {
  return { role, content: [{ type: 'text', text }], ...extra }
}

function parseDirection(direction) {
  const [modelA, responder] = direction.split('->')
  return { modelA, responder }
}

function modelIdFor(provider, flags, models) {
  if (provider === 'claude') return flags.claudeModel ?? models.CLAUDE_FABLE_ID
  return flags.grokModel ?? models.GROK_47_ID
}

function buildCaseThread(evalCase, direction, prompts) {
  const { modelA, responder } = parseDirection(direction)
  const question = evalCase.question
  const seedA = evalCase.seeds.modelA
  const seedB = evalCase.seeds.modelB
  const seedAReply = evalCase.seeds.modelAReply

  switch (evalCase.mode) {
    case 'synthesize':
      return {
        target: responder,
        messages: [
          msg('user', question),
          msg('assistant', seedA, { provider: modelA }),
          msg('user', prompts.synthesizePrompt(modelA, seedA), {
            origin: { kind: 'synthesize', from: modelA },
          }),
        ],
      }
    case 'merge':
      return {
        target: responder,
        messages: [
          msg('user', question),
          msg('assistant', seedA, { provider: modelA }),
          msg('user', prompts.relayPrompt(modelA, seedA), {
            origin: { kind: 'relay', from: modelA },
          }),
          msg('assistant', seedB, { provider: responder }),
          msg('user', prompts.mergePrompt(modelA, seedA, responder, seedB), {
            origin: { kind: 'merge', from: modelA },
          }),
        ],
      }
    case 'debate-open':
      return {
        target: responder,
        messages: [
          msg('user', question),
          msg('assistant', seedA, { provider: modelA }),
          msg('user', prompts.debateOpenPrompt(modelA, seedA), {
            origin: { kind: 'debate', from: modelA },
          }),
        ],
      }
    case 'debate-reply':
      return {
        target: modelA,
        messages: [
          msg('user', question),
          msg('assistant', seedA, { provider: modelA }),
          msg('user', prompts.debateOpenPrompt(modelA, seedA), {
            origin: { kind: 'debate', from: modelA },
          }),
          msg('assistant', seedB, { provider: responder }),
          msg('user', prompts.debateReplyPrompt(responder), {
            origin: { kind: 'debate', from: responder },
          }),
        ],
      }
    case 'debate-synthesis':
      return {
        target: modelA,
        messages: [
          msg('user', question),
          msg('assistant', seedA, { provider: modelA }),
          msg('user', prompts.debateOpenPrompt(modelA, seedA), {
            origin: { kind: 'debate', from: modelA },
          }),
          msg('assistant', seedB, { provider: responder }),
          msg('user', prompts.debateReplyPrompt(responder), {
            origin: { kind: 'debate', from: responder },
          }),
          msg('assistant', seedAReply, { provider: modelA }),
          msg('user', prompts.debateSynthesisPrompt(), {
            origin: { kind: 'debate-synthesis', from: responder },
          }),
        ],
      }
    case 'relay':
      return {
        target: responder,
        messages: [
          msg('user', question),
          msg('assistant', seedA, { provider: modelA }),
          msg('user', prompts.relayPrompt(modelA, seedA), {
            origin: { kind: 'relay', from: modelA },
          }),
        ],
      }
    default:
      throw new Error(`Unknown mode: ${evalCase.mode}`)
  }
}

function wordCount(text) {
  const trimmed = text.trim()
  if (!trimmed) return 0
  return trimmed.split(/\s+/).length
}

function markdownBulletCount(text) {
  return text.split('\n').filter((line) => /^\s*[-*+]\s+\S/.test(line)).length
}

function numberedItemCount(text) {
  return text.split('\n').filter((line) => /^\s*\d+[.)]\s+\S/.test(line)).length
}

function runCodeChecks(text, codeChecks) {
  const failures = []
  const words = wordCount(text)
  if (codeChecks.maxWordsExclusive != null && !(words < codeChecks.maxWordsExclusive)) {
    failures.push(`word count ${words} is not < ${codeChecks.maxWordsExclusive}`)
  }
  if (codeChecks.maxWordsInclusive != null && !(words <= codeChecks.maxWordsInclusive)) {
    failures.push(`word count ${words} is not <= ${codeChecks.maxWordsInclusive}`)
  }
  if (codeChecks.maxBullets != null) {
    const bullets = markdownBulletCount(text)
    if (bullets > codeChecks.maxBullets) {
      failures.push(`markdown bullets ${bullets} exceed ${codeChecks.maxBullets}`)
    }
  }
  if (codeChecks.exactNumberedItems != null) {
    const numbered = numberedItemCount(text)
    if (numbered !== codeChecks.exactNumberedItems) {
      failures.push(`numbered items ${numbered} !== ${codeChecks.exactNumberedItems}`)
    }
  }
  for (const needle of codeChecks.forbidInsensitive ?? []) {
    if (text.toLowerCase().includes(needle.toLowerCase())) {
      failures.push(`contains forbidden text ${JSON.stringify(needle)}`)
    }
  }
  return { pass: failures.length === 0, failures, words }
}

function validateCases(doc) {
  if (!doc || !Array.isArray(doc.cases)) throw new Error('cases.json must contain a cases array')
  if (doc.cases.length !== 8) throw new Error(`expected 8 cases, found ${doc.cases.length}`)
  const ids = new Set()
  for (const evalCase of doc.cases) {
    if (!evalCase.id || ids.has(evalCase.id)) throw new Error(`duplicate or missing case id`)
    ids.add(evalCase.id)
    if (!MODES.has(evalCase.mode)) throw new Error(`${evalCase.id}: unknown mode ${evalCase.mode}`)
    if (!Array.isArray(evalCase.checks) || evalCase.checks.length === 0) {
      throw new Error(`${evalCase.id}: checks must be a non-empty array`)
    }
    if (!evalCase.question || !evalCase.seeds?.modelA) {
      throw new Error(`${evalCase.id}: question and seeds.modelA are required`)
    }
    if (evalCase.mode === 'merge' || evalCase.mode === 'debate-reply' || evalCase.mode === 'debate-synthesis') {
      if (!evalCase.seeds.modelB) throw new Error(`${evalCase.id}: seeds.modelB is required`)
    }
    if (evalCase.mode === 'debate-open' && !evalCase.seeds.modelA) {
      throw new Error(`${evalCase.id}: seeds.modelA is required`)
    }
    if (evalCase.mode === 'debate-synthesis' && !evalCase.seeds.modelAReply) {
      throw new Error(`${evalCase.id}: seeds.modelAReply is required`)
    }
    if (evalCase.checks.includes('judge') && !evalCase.judgeRubric) {
      throw new Error(`${evalCase.id}: judge rubric is required`)
    }
    if (evalCase.checks.includes('code')) {
      if (!evalCase.codeChecks) throw new Error(`${evalCase.id}: codeChecks required`)
      if (!evalCase.fixtures?.pass || !evalCase.fixtures?.fail) {
        throw new Error(`${evalCase.id}: fixtures.pass and fixtures.fail are required`)
      }
    }
  }
}

function selectCases(all, wanted) {
  if (!wanted) return all
  const selected = []
  for (const token of wanted) {
    const match = all.find(
      (evalCase) => String(evalCase.number) === token || evalCase.id === token,
    )
    if (!match) throw new Error(`Unknown case: ${token}`)
    selected.push(match)
  }
  return selected
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function errorChain(err) {
  const parts = []
  let current = err
  while (current) {
    parts.push(String(current.code ?? ''), String(current.message ?? current))
    current = current.cause
  }
  return parts.join(' ')
}

function isTransientNetworkError(err) {
  return /fetch failed|ECONNRESET|ETIMEDOUT|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|socket hang up|network/i.test(
    errorChain(err),
  )
}

async function fetchWithRetry(url, options) {
  let delay = 1000
  let lastError
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    try {
      const res = await fetch(url, options)
      if ((res.status === 429 || res.status >= 500) && attempt < MAX_RETRIES) {
        await sleep(delay)
        delay *= 2
        continue
      }
      return res
    } catch (err) {
      lastError = err
      if (!isTransientNetworkError(err) || attempt === MAX_RETRIES) throw err
      await sleep(delay)
      delay *= 2
    }
  }
  throw lastError ?? new Error(`Request failed: ${url}`)
}

function estimateCost(model, inputTokens, outputTokens) {
  const price = PRICE_PER_MTOK[model] ?? { input: 5, output: 25 }
  return (inputTokens * price.input + outputTokens * price.output) / 1_000_000
}

function anthropicOmitsThinking(model) {
  return model.startsWith('claude-fable') || model.startsWith('claude-opus-5-5')
}

function toAnthropicMessages(providerMessages) {
  return providerMessages.map((message) => ({
    role: message.role,
    content: message.content.map((block) => {
      if (block.type === 'text') return { type: 'text', text: block.text }
      return {
        type: 'image',
        source: { type: 'base64', media_type: block.mediaType, data: block.data },
      }
    }),
  }))
}

function toXaiMessages(providerMessages) {
  return providerMessages.map((message) => {
    const onlyText = message.content.every((block) => block.type === 'text')
    if (onlyText) {
      return {
        role: message.role,
        content: message.content.map((block) => (block.type === 'text' ? block.text : '')).join(''),
      }
    }
    return {
      role: message.role,
      content: message.content.map((block) =>
        block.type === 'text'
          ? { type: 'text', text: block.text }
          : { type: 'image_url', image_url: { url: `data:${block.mediaType};base64,${block.data}` } },
      ),
    }
  })
}

function extractAnthropicText(payload) {
  const blocks = Array.isArray(payload.content) ? payload.content : []
  return blocks
    .filter((block) => block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('')
}

async function callAnthropic({ apiKey, model, messages, system, maxTokens }) {
  const body = {
    model,
    max_tokens: maxTokens,
    messages: toAnthropicMessages(messages),
  }
  if (system) body.system = system
  // Match Relay: omit thinking when off. Fable and Opus 5.5 reject thinking: disabled.
  if (!anthropicOmitsThinking(model)) {
    body.thinking = { type: 'disabled' }
  }

  const started = Date.now()
  const res = await fetchWithRetry(ANTHROPIC_URL, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': ANTHROPIC_VERSION,
    },
    body: JSON.stringify(body),
  })
  const raw = await res.text()
  if (!res.ok) {
    throw new Error(`Anthropic ${res.status}: ${raw || res.statusText}`)
  }
  const payload = JSON.parse(raw)
  const inputTokens = payload.usage?.input_tokens ?? 0
  const outputTokens = payload.usage?.output_tokens ?? 0
  return {
    text: extractAnthropicText(payload),
    latencyMs: Date.now() - started,
    inputTokens,
    outputTokens,
    costUsd: estimateCost(model, inputTokens, outputTokens),
  }
}

async function callXai({ apiKey, model, messages }) {
  const started = Date.now()
  const res = await fetchWithRetry(XAI_URL, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model,
      stream: false,
      messages: toXaiMessages(messages),
    }),
  })
  const raw = await res.text()
  if (!res.ok) {
    throw new Error(`xAI ${res.status}: ${raw || res.statusText}`)
  }
  const payload = JSON.parse(raw)
  const text = payload.choices?.[0]?.message?.content ?? ''
  const inputTokens = payload.usage?.prompt_tokens ?? 0
  const outputTokens = payload.usage?.completion_tokens ?? 0
  return {
    text: typeof text === 'string' ? text : JSON.stringify(text),
    latencyMs: Date.now() - started,
    inputTokens,
    outputTokens,
    costUsd: estimateCost(model, inputTokens, outputTokens),
  }
}

async function callModel({ provider, model, messages, keys }) {
  if (provider === 'claude') {
    return callAnthropic({
      apiKey: keys.anthropic,
      model,
      messages,
      maxTokens: EVAL_MAX_TOKENS,
    })
  }
  return callXai({ apiKey: keys.xai, model, messages })
}

function parseJudgeJson(text) {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i)
  const candidate = fenced ? fenced[1] : text
  const start = candidate.indexOf('{')
  const end = candidate.lastIndexOf('}')
  if (start === -1 || end === -1) throw new Error(`Judge did not return JSON: ${text}`)
  const parsed = JSON.parse(candidate.slice(start, end + 1))
  if (typeof parsed.pass !== 'boolean') throw new Error(`Judge JSON missing boolean pass: ${text}`)
  return {
    pass: parsed.pass,
    reason: typeof parsed.reason === 'string' ? parsed.reason : '',
  }
}

async function judgeReply({ evalCase, direction, output, keys, judgeModel }) {
  const system =
    'You are a strict binary eval judge. Apply the rubric exactly. Reply with JSON only: {"pass": true|false, "reason": "one or two sentences"}.'
  const user = [
    `Case: ${evalCase.id}`,
    `Mode: ${evalCase.mode}`,
    `Direction: ${direction}`,
    `Original question:\n${evalCase.question}`,
    `Seeded Model A answer:\n${evalCase.seeds.modelA}`,
    evalCase.seeds.modelB ? `Seeded Model B answer:\n${evalCase.seeds.modelB}` : null,
    evalCase.seeds.modelAReply ? `Seeded Model A reply:\n${evalCase.seeds.modelAReply}` : null,
    `Rubric:\n${evalCase.judgeRubric}`,
    `Model output under test:\n${output}`,
  ]
    .filter(Boolean)
    .join('\n\n')

  const result = await callAnthropic({
    apiKey: keys.anthropic,
    model: judgeModel,
    system,
    maxTokens: JUDGE_MAX_TOKENS,
    messages: [{ role: 'user', content: [{ type: 'text', text: user }] }],
  })
  const verdict = parseJudgeJson(result.text)
  return { ...verdict, ...result }
}

async function mapPool(items, concurrency, worker) {
  const results = new Array(items.length)
  let next = 0
  async function run() {
    while (next < items.length) {
      const index = next
      next += 1
      results[index] = await worker(items[index], index)
    }
  }
  const n = Math.min(concurrency, items.length)
  await Promise.all(Array.from({ length: n }, () => run()))
  return results
}

function money(value) {
  return `$${value.toFixed(4)}`
}

function renderScorecard(report) {
  const lines = []
  lines.push(`# Relay eval — ${report.timestamp}`)
  lines.push('')
  lines.push(`Pass rate: ${report.summary.passed}/${report.summary.total} (${report.summary.passRate})`)
  lines.push(`Avg latency: ${report.summary.avgLatencyMs} ms`)
  lines.push(`Avg output tokens: ${report.summary.avgOutputTokens}`)
  lines.push(`Model cost: ${money(report.summary.modelCostUsd)}`)
  lines.push(
    `Judge cost: ${money(report.summary.judgeCostUsd)} (${report.summary.judgeInputTokens} in / ${report.summary.judgeOutputTokens} out)`,
  )
  lines.push('')
  lines.push('| Case | Mode | claude->grok | grok->claude |')
  lines.push('| --- | --- | --- | --- |')
  for (const row of report.grid) {
    lines.push(
      `| ${row.number}. ${row.id} | ${row.mode} | ${row['claude->grok'] ?? '—'} | ${row['grok->claude'] ?? '—'} |`,
    )
  }
  lines.push('')
  if (report.failures.length === 0) {
    lines.push('No failures.')
  } else {
    lines.push('## Failures')
    lines.push('')
    for (const failure of report.failures) {
      lines.push(`- ${failure.caseId} / ${failure.direction}: ${failure.reason}`)
    }
  }
  lines.push('')
  return lines.join('\n')
}

function summarize(results) {
  const completed = results.filter((row) => row.latencyMs != null)
  const passed = results.filter((row) => row.pass).length
  const total = results.length
  const avg = (values) =>
    values.length ? Math.round(values.reduce((sum, n) => sum + n, 0) / values.length) : 0
  return {
    passed,
    total,
    passRate: total ? `${Math.round((passed / total) * 100)}%` : '0%',
    avgLatencyMs: avg(completed.map((row) => row.latencyMs)),
    avgOutputTokens: avg(completed.map((row) => row.outputTokens ?? 0)),
    modelCostUsd: results.reduce((sum, row) => sum + (row.modelCostUsd ?? 0), 0),
    judgeCostUsd: results.reduce((sum, row) => sum + (row.judgeCostUsd ?? 0), 0),
    judgeInputTokens: results.reduce((sum, row) => sum + (row.judgeInputTokens ?? 0), 0),
    judgeOutputTokens: results.reduce((sum, row) => sum + (row.judgeOutputTokens ?? 0), 0),
  }
}

function buildGrid(cases, directions, results) {
  return cases.map((evalCase) => {
    const row = { number: evalCase.number, id: evalCase.id, mode: evalCase.mode }
    for (const direction of directions) {
      const hit = results.find(
        (result) => result.caseId === evalCase.id && result.direction === direction,
      )
      row[direction] = hit ? (hit.pass ? 'pass' : 'fail') : '—'
    }
    return row
  })
}

async function runDryRun(doc, flags, relay) {
  const selected = selectCases(doc.cases, flags.cases)
  const failures = []
  console.log(`Dry run: ${selected.length} case(s), directions ${flags.directions.join(', ')}`)
  console.log(
    `Models: Claude ${flags.claudeModel ?? relay.models.CLAUDE_FABLE_ID}, Grok ${flags.grokModel ?? relay.models.GROK_47_ID}, judge ${flags.judge ?? relay.models.CLAUDE_OPUS_ID}`,
  )

  for (const evalCase of selected) {
    for (const direction of flags.directions) {
      const thread = buildCaseThread(evalCase, direction, relay.prompts)
      const providerMessages = toProviderMessages(thread.messages, thread.target)
      if (providerMessages.length === 0) {
        failures.push(`${evalCase.id} / ${direction}: empty provider messages`)
      }
      if (evalCase.mode === 'relay') {
        const joined = providerMessages.map((message) => textOf(message)).join('\n')
        if (!joined.includes(evalCase.question) || !joined.includes(evalCase.seeds.modelA)) {
          failures.push(`${evalCase.id} / ${direction}: relay context lost the question or Model A body`)
        }
      }
    }

    if (!evalCase.checks.includes('code')) {
      console.log(`ok  ${evalCase.number}. ${evalCase.id} (no code checks)`)
      continue
    }
    const passResult = runCodeChecks(evalCase.fixtures.pass, evalCase.codeChecks)
    const failResult = runCodeChecks(evalCase.fixtures.fail, evalCase.codeChecks)
    if (!passResult.pass) {
      failures.push(
        `${evalCase.id}: fixtures.pass failed code checks: ${passResult.failures.join('; ')}`,
      )
    }
    if (failResult.pass) {
      failures.push(`${evalCase.id}: fixtures.fail unexpectedly passed code checks`)
    }
    if (passResult.pass && !failResult.pass) {
      console.log(`ok  ${evalCase.number}. ${evalCase.id} fixtures`)
    }
  }

  if (failures.length) {
    for (const failure of failures) console.error(`FAIL ${failure}`)
    process.exitCode = 1
    return
  }
  console.log(`All ${selected.length} selected case(s) parsed; code-check fixtures behaved as expected.`)
}

async function runLive(doc, flags, relay) {
  const keys = {
    anthropic: process.env.ANTHROPIC_API_KEY ?? '',
    xai: process.env.XAI_API_KEY ?? '',
  }
  if (!keys.anthropic) throw new Error('ANTHROPIC_API_KEY is required')
  if (!keys.xai) throw new Error('XAI_API_KEY is required')

  const selected = selectCases(doc.cases, flags.cases)
  const judgeModel = flags.judge ?? relay.models.CLAUDE_OPUS_ID
  const jobs = []
  for (const evalCase of selected) {
    for (const direction of flags.directions) {
      jobs.push({ evalCase, direction })
    }
  }

  const results = await mapPool(jobs, flags.concurrency, async ({ evalCase, direction }) => {
    const thread = buildCaseThread(evalCase, direction, relay.prompts)
    const providerMessages = toProviderMessages(thread.messages, thread.target)
    const model = modelIdFor(thread.target, flags, relay.models)
    const row = {
      caseId: evalCase.id,
      number: evalCase.number,
      mode: evalCase.mode,
      direction,
      target: thread.target,
      model,
      pass: false,
      output: '',
      latencyMs: null,
      inputTokens: 0,
      outputTokens: 0,
      modelCostUsd: 0,
      judgeCostUsd: 0,
      judgeInputTokens: 0,
      judgeOutputTokens: 0,
      code: null,
      judge: null,
      error: null,
    }
    try {
      const completion = await callModel({
        provider: thread.target,
        model,
        messages: providerMessages,
        keys,
      })
      row.output = completion.text
      row.latencyMs = completion.latencyMs
      row.inputTokens = completion.inputTokens
      row.outputTokens = completion.outputTokens
      row.modelCostUsd = completion.costUsd

      let codePass = true
      if (evalCase.checks.includes('code')) {
        row.code = runCodeChecks(completion.text, evalCase.codeChecks)
        codePass = row.code.pass
      }

      let judgePass = true
      if (evalCase.checks.includes('judge')) {
        const verdict = await judgeReply({
          evalCase,
          direction,
          output: completion.text,
          keys,
          judgeModel,
        })
        row.judge = { pass: verdict.pass, reason: verdict.reason }
        row.judgeCostUsd = verdict.costUsd
        row.judgeInputTokens = verdict.inputTokens
        row.judgeOutputTokens = verdict.outputTokens
        judgePass = verdict.pass
      }
      row.pass = codePass && judgePass
    } catch (err) {
      row.error = err instanceof Error ? err.message : String(err)
      row.pass = false
    }
    const mark = row.pass ? 'pass' : 'fail'
    console.error(`${mark}  ${evalCase.id}  ${direction}`)
    return row
  })

  const timestamp = new Date().toISOString()
  const failures = results
    .filter((row) => !row.pass)
    .map((row) => ({
      caseId: row.caseId,
      direction: row.direction,
      reason:
        row.error ||
        [
          row.code && !row.code.pass ? `code: ${row.code.failures.join('; ')}` : null,
          row.judge && !row.judge.pass ? `judge: ${row.judge.reason}` : null,
        ]
          .filter(Boolean)
          .join(' | ') ||
        'failed',
    }))

  const report = {
    timestamp,
    flags: {
      directions: flags.directions,
      cases: selected.map((evalCase) => evalCase.id),
      claudeModel: flags.claudeModel ?? relay.models.CLAUDE_FABLE_ID,
      grokModel: flags.grokModel ?? relay.models.GROK_47_ID,
      judge: judgeModel,
      concurrency: flags.concurrency,
    },
    summary: summarize(results),
    grid: buildGrid(selected, flags.directions, results),
    failures,
    results,
  }

  const markdown = renderScorecard(report)
  const outDir = resolve(ROOT, flags.out)
  await mkdir(outDir, { recursive: true })
  const stamp = timestamp.replace(/[:.]/g, '-')
  const jsonPath = join(outDir, `${stamp}.json`)
  const mdPath = join(outDir, `${stamp}.md`)
  await writeFile(jsonPath, `${JSON.stringify(report, null, 2)}\n`)
  await writeFile(mdPath, markdown)
  console.log(markdown)
  console.log(`Wrote ${jsonPath}`)
  console.log(`Wrote ${mdPath}`)
  if (failures.length) process.exitCode = 1
}

async function main() {
  const flags = parseArgs(process.argv.slice(2))
  if (flags.help) {
    console.log(usage())
    return
  }
  const doc = JSON.parse(await readFile(CASES_PATH, 'utf8'))
  validateCases(doc)
  const relay = await loadRelay()
  if (flags.dryRun) {
    await runDryRun(doc, flags, relay)
    return
  }
  await runLive(doc, flags, relay)
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err)
  process.exitCode = 1
})
