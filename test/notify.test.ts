import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { commandSender, noticeFor, notifyingStore } from '../lib/notify.ts'
import type { FactoryEvent, Store } from '../lib/store.ts'
import { retryWhileUnreachable } from '../lib/workshop.ts'

const event = (type: FactoryEvent['type'], pr?: number): FactoryEvent => ({ at: '2026-12-20T00:00:00Z', repo: 'jscottchapman/do-it-true', design: '012-name-my-offer-finished-ads', pr, type })

function memoryStore(events: FactoryEvent[]): Store {
  return {
    claimFor: () => null,
    claim: () => {},
    release: () => {},
    prReport: () => null,
    savePrReport: () => {},
    record: (recorded) => events.push(recorded),
  }
}

test('a pull request waiting on the owner gets a notice with its link', () => {
  assert.equal(
    noticeFor(event('pr waiting on owner', 119)),
    'jscottchapman/do-it-true pull request #119 (design 012-name-my-offer-finished-ads) is waiting for your review: https://github.com/jscottchapman/do-it-true/pull/119',
  )
})

test('stops and finished designs get notices, and progress does not', () => {
  for (const type of ['pr ready to merge', 'pr needs attention', 'pr closed', 'design finished', 'design abandoned', 'build refused for space'] as const) {
    assert.ok(noticeFor(event(type, 1)), type)
  }
  for (const type of ['design claimed', 'pr started', 'pr opened', 'gate started', 'gate clean', 'review round', 'pr merged'] as const) {
    assert.equal(noticeFor(event(type, 1)), null, type)
  }
})

test('the notifying store records every event and sends only the notices', () => {
  const events: FactoryEvent[] = []
  const sent: string[] = []
  const store = notifyingStore(memoryStore(events), (message) => sent.push(message))
  store.record(event('review round', 118))
  store.record(event('pr waiting on owner', 118))
  assert.deepEqual(events.map((recorded) => recorded.type), ['review round', 'pr waiting on owner'])
  assert.equal(sent.length, 1)
  assert.match(sent[0], /#118 .* is waiting for your review/)
})

test('no notify command means no sender', () => {
  assert.equal(commandSender(undefined), null)
  assert.equal(commandSender('  '), null)
})

test('the notify command gets the message on its standard input', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'factory-notify-')), 'message.txt')
  commandSender(`cat > '${file}'`)!('pull request #5 is waiting')
  assert.equal(fs.readFileSync(file, 'utf8'), 'pull request #5 is waiting')
})

test('a failing notify command is reported and never throws', () => {
  const warnings: string[] = []
  commandSender('exit 3', (warning) => warnings.push(warning))!('hello')
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /notify command failed.*hello/)
})

const failure = (stderr: string) => Object.assign(new Error('Command failed: git push'), { stderr })

test('a push that cannot reach GitHub is tried again until it goes through', () => {
  const waits: number[] = []
  let tries = 0
  const result = retryWhileUnreachable(
    () => {
      tries++
      if (tries < 3) throw failure("fatal: unable to access 'https://github.com/x/y.git/': Failed to connect to github.com port 443 after 75003 ms: Couldn't connect to server")
      return 'pushed'
    },
    [10, 20, 40],
    (ms) => waits.push(ms),
    () => {},
  )
  assert.equal(result, 'pushed')
  assert.deepEqual(waits, [10, 20])
})

test('a push GitHub refuses is not tried again', () => {
  let tries = 0
  assert.throws(() =>
    retryWhileUnreachable(
      () => {
        tries++
        throw failure(' ! [rejected]        main -> main (non-fast-forward)\nerror: failed to push some refs')
      },
      [10, 20],
      () => {},
      () => {},
    ),
  )
  assert.equal(tries, 1)
})

test('the push gives up with the last error once every wait is used', () => {
  let tries = 0
  assert.throws(
    () =>
      retryWhileUnreachable(
        () => {
          tries++
          throw failure('fatal: unable to access: Could not resolve host: github.com')
        },
        [10, 20],
        () => {},
        () => {},
      ),
    /Command failed/,
  )
  assert.equal(tries, 3)
})
