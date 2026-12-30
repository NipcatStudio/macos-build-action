import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import test from 'node:test'

const root = resolve(import.meta.dirname, '..')

function walk(dir = '') {
  return readdirSync(join(root, dir), { withFileTypes: true }).flatMap((entry) => {
    if (entry.name === '.git' || entry.name === 'node_modules') return []
    const path = join(dir, entry.name)
    return entry.isDirectory() ? walk(path) : [path]
  })
}

function files() {
  try {
    const tracked = execFileSync('git', ['ls-files', '-z'], {
      cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore']
    }).split('\0').filter(Boolean)
    if (tracked.length) return tracked
  } catch {
    // A source archive can be checked without Git or a working tree.
  }
  return walk()
}

const rules = {
  hostname: /\b(?:(?:home|work|office)-(?:pc|mac)|mac-(?:air|mini|pro|studio))\b/i,
  address: /\b(?:10\.\d{1,3}|192\.168|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])|172\.(?:1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}\b/,
  path: /(?:\/(?:Users|home)\/[^/\s]+|\b[a-z]:\\Users\\[^\\\s]+)/i,
  token: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/
}

const emailPattern = /[\w.+%-]+@([\w-]+(?:\.[\w-]+)*\.[a-z]{2,})/gi

function findLeak(text) {
  for (const [kind, pattern] of Object.entries(rules)) {
    if (pattern.test(text)) return kind
  }
  for (const match of text.matchAll(emailPattern)) {
    if (!/^(?:users\.)?noreply\.github\.com$/i.test(match[1])) return 'email'
  }
  return null
}

function commitMetadata() {
  try {
    return execFileSync('git', ['log', '--format=%an <%ae>%n%cn <%ce>%n%B'], {
      cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore']
    })
  } catch {
    return ''
  }
}

test('repository paths, contents and commit metadata contain no private machine or personal identifiers', () => {
  const paths = files()
  assert.ok(paths.includes('action.yml'))
  for (const path of paths) {
    const text = path + '\n' + readFileSync(join(root, path), 'utf8')
    const leak = findLeak(text)
    assert.equal(leak, null, `${path} contains a private ${leak}`)
  }
  const history = commitMetadata()
  if (history) {
    const leak = findLeak(history)
    assert.equal(leak, null, `commit metadata contains a private ${leak}`)
  }
})

test('privacy rules catch private ranges, tokens, windows paths and spoofed noreply domains', () => {
  for (const [first, start, end] of [[10, 0, 255], [192, 168, 168], [100, 64, 127], [172, 16, 31]]) {
    for (const second of [start, end]) {
      assert.equal(findLeak([first, second, 0, 1].join('.')), 'address')
    }
    for (const second of [start - 1, end + 1]) {
      if (second >= 0 && second <= 255) {
        assert.equal(findLeak([first, second, 0, 1].join('.')), null)
      }
    }
  }
  assert.equal(findLeak(['office', 'mac'].join('-')), 'hostname')
  assert.equal(findLeak(['', 'Users', 'sample'].join('/')), 'path')
  assert.equal(findLeak(['C:', 'Users', 'sample'].join('\\')), 'path')
  assert.equal(findLeak(['ghp', 'a'.repeat(24)].join('_')), 'token')
  assert.equal(findLeak(['user', 'example.org'].join('@')), 'email')
  assert.equal(findLeak(['user', 'users.noreply.github.com.evil.example'].join('@')), 'email')
  assert.equal(findLeak('123+user@users.noreply.github.com'), null)
  assert.equal(findLeak('123+user@noreply.github.com'), null)
})
