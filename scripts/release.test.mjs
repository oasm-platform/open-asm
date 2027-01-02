// Release notes rendering of release.mjs, run against a throwaway repository.
//   node --test scripts/release.test.mjs
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'

const directories = []
after(() => directories.forEach((d) => rmSync(d, { recursive: true, force: true })))

function notesFor(subjects) {
  const root = mkdtempSync(join(tmpdir(), 'release-notes-'))
  directories.push(root)
  mkdirSync(join(root, 'scripts'))
  copyFileSync(join(dirname(fileURLToPath(import.meta.url)), 'release.mjs'), join(root, 'scripts', 'release.mjs'))
  const git = (...args) =>
    execFileSync('git', ['-c', 'user.name=dev', '-c', 'user.email=dev@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=none', ...args], { cwd: root, stdio: 'pipe' })
  git('init', '-q')
  for (const subject of subjects) git('commit', '-q', '--allow-empty', '-m', subject)
  return execFileSync('node', ['scripts/release.mjs', '--notes-only'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
}

test('lists each change as scope, description and PR number, ordered by scope', () => {
  const notes = notesFor([
    'feat(console): add title filter (#12)',
    'feat(assets): filter assets by title (#11)',
    'fix: handle empty input',
  ])
  assert.equal(
    notes,
    '### Features\n\n- **assets**: filter assets by title #11\n- **console**: add title filter #12\n\n### Bug Fixes\n\n- handle empty input\n',
  )
})

test('groups dependency updates under Deps and flags breaking changes', () => {
  const notes = notesFor(['feat(api)!: drop v1 routes (#3)', 'chore(deps): update axios (#4)'])
  assert.equal(
    notes,
    '### Features\n\n- **api**: **BREAKING** drop v1 routes #3\n\n### Deps\n\n- **deps**: update axios #4\n',
  )
})

test('keeps a subject that is not a conventional commit as written', () => {
  assert.equal(notesFor(['Initial import']), '### Others\n\n- Initial import\n')
})
