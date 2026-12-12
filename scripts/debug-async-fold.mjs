// Reproduce the async fold path outside the test runner.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Config } from '../lib/config.js'
import { StoreRegistry } from '../lib/core/store.js'
import { Logger } from '../lib/log.js'
import { TrackerRegistry } from '../lib/state.js'
import { foldOnce, foldOnceAsync } from '../lib/seams/fold-runner.js'

const dir = mkdtempSync(join(tmpdir(), 'ctxvm-dbg-'))
const registry = new StoreRegistry(dir)
const trackers = new TrackerRegistry()
const log = new Logger('silent')
const config = Config({ dbDir: dir, fold: { apply: true, maxIndexTokens: 10, minMessages: 2 }, zone: { tailTurns: 2, retainTokens: 0 }, cadoc: { minBatchTokens: 100 } })
const deps = { config, registry, trackers, log }

const payload = 'line of output\n'.repeat(400)
let seq = 0
const events = []
const push = (type, data) => events.push({ seq: seq++, type, data })
push('system/message', { turn: 0, step: 0, message: { role: 'system', content: [{ type: 'text', text: 'sys' }] } })
push('user/message', { message: { role: 'user', content: [{ type: 'text', text: 'q1' }] } })
push('assistant/message', { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'read', arguments: '{"path":"src/a.ts"}' }] } })
push('tool/result', { turn: 1, step: 1, message: { role: 'tool', toolCallId: 'c1', isError: true, content: [{ type: 'text', text: payload }] } })
push('user/message', { message: { role: 'user', content: [{ type: 'text', text: 'q2' }] } })
push('assistant/message', { turn: 2, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'a2 ' + payload.slice(0, 200) }] } })
push('user/message', { message: { role: 'user', content: [{ type: 'text', text: 'q3' }] } })
push('assistant/message', { turn: 3, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'a3' }] } })
push('user/message', { message: { role: 'user', content: [{ type: 'text', text: 'live' }] } })

const bySeq = new Map(events.map((event) => [event.seq, event]))
const session = {
  id: 'dbg',
  surface: { nodes: events.map((event) => event.seq) },
  eventAt: (at) => bySeq.get(at),
  append: () => undefined,
  requestContext: () => ({ provider: 'deepseek', model: 'deepseek-chat', contextWindow: 128000 }),
}

const llm = {
  async *stream() {
    yield { type: 'text-delta', text: '## Constraints & Rejections\n- none\n## Decisions\n- keep directory\n## Files & Symbols\n- src/core/fold.ts\n## Errors & Fixes\n- none\n## Open Work\n- merge' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  },
}

try {
  const sync = foldOnce(deps, session)
  console.log('sync fold:', sync === undefined ? 'declined' : `applied ${sync.nodeCount}, summarised=${String(sync.summarised)}`)
  console.log('stats after sync:', JSON.stringify(registry.get('dbg').stats()))
  const asyncPlan = await foldOnceAsync({ ...deps, llm }, session)
  console.log('async fold:', asyncPlan === undefined ? 'declined' : `applied ${asyncPlan.nodeCount}, summarised=${String(asyncPlan.summarised)}`)
  console.log('stats after async:', JSON.stringify(registry.get('dbg').stats()))
  if (asyncPlan !== undefined) console.log('text head:', asyncPlan.text.split('\n').slice(0, 4).join(' | '))
} finally {
  registry.closeAll()
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
}
