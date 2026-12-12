// Replay one fold decision offline against a live session log.
// Usage: node scripts/replay-fold.mjs <session-dir>
import fs from 'node:fs'
import zlib from 'node:zlib'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isSurfaceEligibleType } from '@deepseek-ai/dsh-session'
import { Config } from '../lib/config.js'
import { StoreRegistry } from '../lib/core/store.js'
import { Logger } from '../lib/log.js'
import { TrackerRegistry } from '../lib/state.js'
import { foldOnce } from '../lib/seams/fold-runner.js'
import { projectSession } from '../lib/core/project.js'
import { materializeFold, planFoldDraft } from '../lib/core/fold.js'
import { evaluateReplace } from '../lib/core/planner.js'
import { evaluateGate } from '../lib/core/gate.js'
import { rotCeiling } from '../lib/core/usage.js'

const dir = process.argv[2]
const entry = fs.readdirSync(dir).find((name) => name.endsWith('.jsonl.zstd'))
const buf = fs.readFileSync(join(dir, entry))
const magic = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
const offsets = []
let from = 0
for (;;) {
  const at = buf.indexOf(magic, from)
  if (at < 0) break
  offsets.push(at)
  from = at + 4
}
let text = ''
for (let index = 0; index < offsets.length; index++) {
  const end = index + 1 < offsets.length ? offsets[index + 1] : buf.length
  try {
    text += zlib.zstdDecompressSync(buf.subarray(offsets[index], end)).toString('utf8')
  } catch {
    // ignore
  }
}
const raw = []
for (const line of text.split('\n')) {
  if (line.trim() === '') continue
  try {
    raw.push(JSON.parse(line))
  } catch {
    // ignore
  }
}
const events = raw.filter((record) => typeof record.seq === 'number' && isSurfaceEligibleType(record.type)).sort((left, right) => left.seq - right.seq)
const nodes = []
for (const event of events) {
  const op = event.surfaceOp
  if (op === 'append' || op === undefined) {
    nodes.push(event.seq)
    continue
  }
  if (op !== null && typeof op === 'object' && op.op === 'replace') {
    const startIndex = nodes.indexOf(op.startSeq)
    const endIndex = nodes.indexOf(op.endSeq)
    if (startIndex >= 0 && endIndex >= startIndex) nodes.splice(startIndex, endIndex - startIndex + 1, event.seq)
  }
}
const bySeq = new Map(events.map((event) => [event.seq, event]))
const lastUsage = raw.filter((record) => record.type === 'assistant/message' && record.data?.usage !== undefined).at(-1)

const session = {
  id: 'replay',
  surface: { nodes, contentGeneration: 0 },
  eventAt: (seq) => bySeq.get(seq),
  requestHeader: () => ({ tools: [] }),
  requestContext: () => undefined,
  append: () => undefined,
}

const dir2 = mkdtempSync(join(tmpdir(), 'ctxvm-replay-'))
const config = Config({ dbDir: dir2, fold: { apply: true } })
const registry = new StoreRegistry(dir2)
const trackers = new TrackerRegistry()
const log = new Logger('silent')
const deps = { config, registry, trackers, log }

try {
  if (lastUsage !== undefined) {
    trackers.get('replay').observe(lastUsage.seq, 'assistant/message', 'x', lastUsage.data.usage, 128000)
  }
  const tracker = trackers.get('replay')
  const projection = projectSession(session, { tailTurns: config.zone.tailTurns, retainTokens: config.zone.retainTokens })
  const draft = planFoldDraft(session, projection, { maxIndexTokens: config.fold.maxIndexTokens, minNodes: config.fold.minMessages })
  console.log('nodes:', nodes.length, '| lastPromptTokens:', tracker.usage.lastPromptTokens, '| contextWindow:', tracker.usage.contextWindow)
  console.log('open tool call:', projection.snapshot.hasOpenToolCall)
  if (draft === undefined) {
    console.log('draft: UNDEFINED')
  } else {
    const startIndex = projection.snapshot.nodes.findIndex((node) => node.seq === draft.startSeq)
    const endIndex = projection.snapshot.nodes.findIndex((node) => node.seq === draft.endSeq)
    const evaluation = evaluateReplace(
      projection.snapshot,
      { startIndex, endIndex, replacementTokens: draft.estimatedTokens, sidechainCostTokens: 0 },
      { cacheReadRatio: config.cadoc.cachePriceRatio, cacheWriteRatio: config.cadoc.cacheWriteRatio },
      config.cadoc.residualTurns,
    )
    const ceiling = rotCeiling(tracker.usage.contextWindow, config.cadoc.contextWindowRatio, config.cadoc.absoluteRotCap)
    const projectedTokens = projection.snapshot.nodes.reduce((sum, node) => sum + node.estTokens, 0)
    const totalTokens = tracker.usage.lastPromptTokens > 0 ? tracker.usage.lastPromptTokens : projectedTokens
    const verdict = evaluateGate({
      residualTurns: config.cadoc.residualTurns,
      savedTokens: evaluation.savedTokensPerTurn,
      suffixTokens: evaluation.bustedSuffixTokens,
      cachePriceRatio: config.cadoc.cachePriceRatio,
      cacheWriteRatio: config.cadoc.cacheWriteRatio,
      foldCostTokens: 0,
      totalTokens,
      rotCeiling: ceiling,
      minBatchTokens: config.cadoc.minBatchTokens,
    })
    console.log('checkpoint preview:\n' + (materializeFold(session, draft, () => 'obj:0000000000000000')?.text ?? '').split('\n').slice(0, 8).join('\n'));
    console.log('draft:', draft.nodeCount, 'nodes', draft.startSeq + '..' + draft.endSeq, 'mode=' + draft.mode, 'est=' + draft.estimatedTokens)
    console.log('evaluation: valid=' + evaluation.valid, 'saved=' + evaluation.savedTokensPerTurn, 'suffix=' + evaluation.bustedSuffixTokens, 'reason=' + (evaluation.rejectReason ?? '-'))
    console.log('gate: total=' + totalTokens, 'ceiling=' + ceiling, 'projected=' + (totalTokens - evaluation.savedTokensPerTurn), '=> fire=' + verdict.fire, 'reason=' + verdict.reason)
  }
  const plan = foldOnce(deps, session)
  console.log('foldOnce =>', plan === undefined ? 'declined' : `applied ${plan.nodeCount} nodes`)
  console.log('stats:', JSON.stringify(registry.get('replay').stats()))
} finally {
  registry.closeAll()
  rmSync(dir2, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
}
