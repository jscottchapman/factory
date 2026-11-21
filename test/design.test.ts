import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { readDesign } from '../lib/design.ts'
import { designStatuses, recordApprovedPlan } from '../lib/readiness.ts'

function repoWith(designText: string, screenshots = ['a--default.png']): string {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-design-'))
  const dir = path.join(repo, 'factory', 'ready', '001-example')
  fs.mkdirSync(path.join(dir, 'screenshots'), { recursive: true })
  for (const name of screenshots) fs.writeFileSync(path.join(dir, 'screenshots', name), '')
  fs.writeFileSync(path.join(dir, 'Design.md'), designText)
  fs.writeFileSync(path.join(dir, 'ApiContract.md'), '# contract')
  return repo
}
const GOOD = '# 001\n\n![a](screenshots/a--default.png)\n\n## Done when\n\n- [ ] first outcome\n- [ ] second outcome\n'

test('reads the checklist, screenshots and optional files of a design', () => {
  assert.deepEqual(readDesign(repoWith(GOOD), '1'), {
    name: '001-example',
    dir: 'factory/ready/001-example',
    files: ['Design.md', 'ApiContract.md'],
    screenshots: ['a--default.png'],
    doneWhen: ['first outcome', 'second outcome'],
  })
})

test('refuses a design whose screenshot is never shown in Design.md', () => {
  assert.throws(() => readDesign(repoWith(GOOD, ['a--default.png', 'b--empty.png']), '001'), /never shows.*b--empty/)
})

test('refuses a design with no Done when checklist', () => {
  assert.throws(() => readDesign(repoWith('![a](screenshots/a--default.png)\n'), '001'), /Done when/)
})

test('refuses a number that matches no folder', () => {
  assert.throws(() => readDesign(repoWith(GOOD), '002'), /found 0/)
})

const NO_SCREEN = '# 001\n\nA nightly job, with no screen.\n\n## Done when\n\n- [ ] the job runs\n'

test('a design with no screenshots is refused unless the repo turns requireScreenshots off', () => {
  const repo = repoWith(NO_SCREEN, [])
  assert.throws(() => readDesign(repo, '001'), /screenshots has no PNG files/)
  fs.writeFileSync(path.join(repo, 'factory', 'config.json'), '{ "requireScreenshots": false }\n')
  assert.deepEqual(readDesign(repo, '001').screenshots, [])
})

test('with requireScreenshots off a design with no screenshots folder can be planned and built', () => {
  const repo = repoWith(NO_SCREEN, [])
  fs.rmSync(path.join(repo, 'factory', 'ready', '001-example', 'screenshots'), { recursive: true })
  fs.writeFileSync(path.join(repo, 'factory', 'config.json'), '{ "requireScreenshots": false }\n')
  recordApprovedPlan(repo, readDesign(repo, '001'), {
    summary: 'summary',
    prs: [{ number: 1, title: 'feature: run the job', goal: 'goal', changes: ['c'], tests: ['t'], dependsOn: [], screenshots: [], doneWhen: [1], hard: false }],
  })
  assert.deepEqual(designStatuses(repo), [{ design: '001-example', buildable: true, reasons: [] }])
})
