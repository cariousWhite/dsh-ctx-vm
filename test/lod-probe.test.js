// The probe exists to turn three architectural claims into one measurement. If
// the hash it computes is not canonical, or if it cannot find its own record,
// the verdict it prints is worthless — so these tests pin exactly that.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  LEGACY_PROBE_RECORD_TYPES,
  PROBE_RECORD_TYPE,
  SURFACE_EVENT_TYPES,
  probeRecords,
  runProbe,
  snapshotOf,
  writeProbeRecord,
} from '../lib/seams/tools-lod-probe.js'

/** A fake session: derived messages, a surface node list, and an event log. */
function fakeSession(messages, log = []) {
  return {
    id: 's1',
    seq: log.length,
    surface: { nodes: messages.map((_, index) => index) },
    deriveMessages: () => messages,
    eventAt: (seq) => log[seq],
  }
}

const ask = (text) => ({ role: 'user', content: [{ type: 'text', text }] })

/** Stand-in for the harness writer: commits into the fake log, returns its seq. */
function fakeWriter(log) {
  const calls = []
  const appendPluginRecord = (session, type, data) => {
    calls.push({ session, type, data })
    log.push({ type, data })
    return log.length - 1
  }
  return { appendPluginRecord, calls }
}

test('the hash covers message content in order and ignores key order', () => {
  const a = snapshotOf(fakeSession([ask('你好'), ask('世界')]))
  const b = snapshotOf(fakeSession([{ content: [{ text: '你好', type: 'text' }], role: 'user' }, ask('世界')]))
  const c = snapshotOf(fakeSession([ask('世界'), ask('你好')]))
  assert.equal(a.surfaceHash, b.surfaceHash, 'key order must not change the hash')
  assert.notEqual(a.surfaceHash, c.surfaceHash, 'message order must change the hash')
  assert.equal(a.basis, 'deriveMessages')
  assert.equal(a.modules, 2)
})

test('the hash changes when one character changes, which is the whole point', () => {
  const base = snapshotOf(fakeSession([ask('评审发 agy-high')]))
  const drifted = snapshotOf(fakeSession([ask('评审发 agy')]))
  assert.notEqual(base.surfaceHash, drifted.surfaceHash)
})

test('a session without deriveMessages falls back to the surface payloads', () => {
  const log = [{ type: 'user/message', data: { turn: 1, content: [{ type: 'text', text: 'hi' }] } }]
  const session = { seq: 1, surface: { nodes: [0] }, eventAt: (seq) => log[seq] }
  const snapshot = snapshotOf(session)
  assert.equal(snapshot.basis, 'surface-nodes')
  assert.equal(snapshot.modules, 1)
})

test('the record is found by type, and the verdict follows from the hash', () => {
  const log = []
  const session = fakeSession([ask('one')], log)

  const first = runProbe(session)
  assert.equal(first.previous, undefined, 'nothing written yet')
  log.push({ type: PROBE_RECORD_TYPE, data: { probe: first.current } })

  // Same surface after a restart: the record survives and the hash agrees.
  const second = runProbe(fakeSession([ask('one')], [...log]))
  assert.equal(second.recordSurvived, true)
  assert.equal(second.byteStable, true)
  assert.equal(second.surfaceIsolated, true)

  // A rebuilt surface whose pinned prefix differs must be reported as drift.
  // Appending at the tail is growth, not drift — that is what the pin is for.
  const drifted = runProbe(fakeSession([ask('ONE'), ask('two')], [...log]))
  assert.equal(drifted.byteStable, false)
})

// Isolation is a property of the event type, not of the text: this session
// discusses the record type by name all the time, and a substring search would
// call that a leak while hiding the real check.
test('isolation is structural, not textual', () => {
  const chatter = fakeSession([ask('我们在讨论 plugin:ctx-lod-probe 这个类型')], [])
  assert.equal(runProbe(chatter).surfaceIsolated, true, 'mentioning the type in text is not a leak')
  assert.equal(SURFACE_EVENT_TYPES.includes(PROBE_RECORD_TYPE), false, 'the record type is not surface-eligible')
  assert.equal(SURFACE_EVENT_TYPES.includes('user/message'), true, 'the list is the real one')
})

// The process is down while the user keeps typing: by the time the next probe
// runs, the surface is longer. That is growth, not drift, and a whole-surface
// hash would report drift every single time.
test('messages appended while the process was down are not drift', () => {
  const log = []
  const baseline = runProbe(fakeSession([ask('one'), ask('two')], log))
  log.push({ type: PROBE_RECORD_TYPE, data: { probe: baseline.current } })

  const grown = runProbe(fakeSession([ask('one'), ask('two'), ask('three')], log))
  assert.equal(grown.byteStable, true, 'the pinned prefix is unchanged')
  assert.equal(grown.current.modules, 3, 'the report still shows the real size')

  // A different prefix — even one character — must still be reported.
  const changed = runProbe(fakeSession([ask('one'), ask('TWO'), ask('three')], log))
  assert.equal(changed.byteStable, false)
})

const snapshot = { probeId: 'p', modules: 1, messages: 1, surfaceHash: 'h', basis: 'deriveMessages', at: 0 }

// A record written without `ignorable: true` is not a lost record — it is a log
// the next reader refuses outright. So the write path must have no fallback that
// appends a required unknown event, and the tool must say what went wrong.
test('the write goes through appendPluginRecord, and a missing writer is reported', async () => {
  const log = []
  const writer = fakeWriter(log)
  const session = fakeSession([ask('one')], log)

  const ok = await writeProbeRecord(session, snapshot, { appendPluginRecord: writer.appendPluginRecord })
  assert.equal(ok.written, true)
  assert.equal(writer.calls.length, 1)
  assert.equal(writer.calls[0].session, session, 'the live session must be the one written to')
  assert.equal(writer.calls[0].type, PROBE_RECORD_TYPE)
  assert.deepEqual(writer.calls[0].data, { probe: snapshot })

  // No writer at all: report it, never fall back to a required-unknown append.
  const missing = await writeProbeRecord(session, snapshot, { resolved: null })
  assert.equal(missing.written, false)
  assert.match(missing.error ?? '', /appendPluginRecord/)
  assert.equal(log.length, 1, 'nothing may be appended without the marker')

  // A writer that throws is reported with its own message.
  const failing = await writeProbeRecord(session, snapshot, {
    appendPluginRecord: () => {
      throw new Error('cannot append outside a SessionStore')
    },
  })
  assert.equal(failing.written, false)
  assert.match(failing.error ?? '', /outside a SessionStore/)
})

// Two copies of @deepseek-ai/dsh-session can be resolvable in one process. The
// wrong copy commits into a log nobody persists, so the copy is checked first.
test('a package copy that does not own the session is refused, not used', async () => {
  const log = []
  const writer = fakeWriter(log)
  const session = fakeSession([ask('one')], log)
  class ForeignSession {
    constructor() {}
  }

  const outcome = await writeProbeRecord(session, snapshot, {
    Session: ForeignSession,
    appendPluginRecord: writer.appendPluginRecord,
  })
  assert.equal(outcome.written, false)
  assert.match(outcome.error ?? '', /does not own this session/)
  assert.equal(writer.calls.length, 0)

  // The owning class passes the same check and the record lands.
  const owning = await writeProbeRecord(session, snapshot, {
    Session: session.constructor,
    appendPluginRecord: writer.appendPluginRecord,
  })
  assert.equal(owning.written, true)
  assert.equal(writer.calls.length, 1)

  // A resolved module records which package name answered, for the report.
  const named = await writeProbeRecord(session, snapshot, {
    resolved: { specifier: '@deepseek-ai/dsh-session-store', module: { Session: session.constructor, appendPluginRecord: writer.appendPluginRecord } },
  })
  assert.equal(named.written, true)
  assert.equal(named.via, '@deepseek-ai/dsh-session-store')
})

// The record name has to satisfy the harness grammar (`plugin:<owner>/<record>`),
// and a record an earlier build wrote under another name must still count.
test('record names follow the harness grammar and legacy names still answer', () => {
  const grammar = /^plugin:[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9][a-z0-9._-]*)*$/u
  for (const type of [PROBE_RECORD_TYPE, ...LEGACY_PROBE_RECORD_TYPES]) assert.match(type, grammar)
  assert.equal(LEGACY_PROBE_RECORD_TYPES.length, 1)

  const baseline = { probeId: 'legacy', modules: 1, messages: 1, surfaceHash: snapshotOf(fakeSession([ask('one')])).surfaceHash, basis: 'deriveMessages', at: 0 }
  const log = [{ type: LEGACY_PROBE_RECORD_TYPES[0], data: { probe: baseline } }]
  const outcome = runProbe(fakeSession([ask('one')], log))
  assert.equal(outcome.recordSurvived, true)
  assert.equal(outcome.byteStable, true, 'a repaired legacy record must still answer')
})
