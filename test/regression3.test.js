import test from 'node:test'
import assert from 'node:assert/strict'
import { renderFoldAggregate, standingStateLine } from '../lib/core/fold.js'

// Regression for the amnesia incident: a turn's *second* user message is a
// system notice ("Background subagent agy-high finished"). Keeping only the
// first user message dropped it, and the next turn spawned a duplicate agent.
test('the digest keeps every user message of a turn, notices included', () => {
  const text = renderFoldAggregate(
    [
      { turn: 21, role: 'user', excerpt: '继续开发', files: [], error: false },
      { turn: 21, role: 'user', excerpt: 'Background subagent agy-high finished', files: [], error: false },
      { turn: 21, role: 'assistant', excerpt: '好的', files: [], error: false },
    ],
    1,
    10,
    'blk_0123456789abcdef',
  )
  assert.match(text, /user: "继续开发" \/ "Background subagent agy-high finished"/)
})

test('standing agents survive into the checkpoint body', () => {
  const entries = [
    { turn: 21, role: 'user', excerpt: 'Background subagent agy-high finished and will do no further work', files: [], error: false },
    { turn: 22, role: 'assistant', excerpt: 'send_message({ agent: "agy-high", message: "继续" })', files: [], error: false },
  ]
  assert.equal(standingStateLine(entries), 'standing state (auto): agents=[agy-high]')

  const text = renderFoldAggregate(entries, 1, 10, 'blk_0123456789abcdef')
  assert.match(text, /standing state \(auto\): agents=\[agy-high\]/)
})

test('a digest with no standing agent carries no standing line', () => {
  const text = renderFoldAggregate(
    [{ turn: 1, role: 'user', excerpt: '普通提问', files: [], error: false }],
    1,
    10,
    'blk_0123456789abcdef',
  )
  assert.doesNotMatch(text, /standing state/)
})
