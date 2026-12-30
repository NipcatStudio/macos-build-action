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
  path: /\/(?:Users|home)\/[^/\s]+/i,
  email: /[\w.+%-]+@(?!(?:users\.)?noreply\.github\.com\b)[\w-]+(?:\.[\w-]+)*\.[a-z]{2,}\b/i
}

test('repository paths and contents contain no private machine or personal identifiers', () => {
  const paths = files()
  assert.ok(paths.includes('action.yml'))
  for (const path of paths) {
    const text = path + '\n' + readFileSync(join(root, path), 'utf8')
    for (const [kind, pattern] of Object.entries(rules)) {
      assert.ok(!pattern.test(text), `${path} contains a private ${kind}`)
    }
  }
})

test('privacy rules catch private ranges and allow public addresses and GitHub noreply', () => {
  for (const [first, start, end] of [[10, 0, 255], [192, 168, 168], [100, 64, 127], [172, 16, 31]]) {
    for (const second of [start, end]) {
      assert.match([first, second, 0, 1].join('.'), rules.address)
    }
    for (const second of [start - 1, end + 1]) {
      if (second >= 0 && second <= 255) {
        assert.doesNotMatch([first, second, 0, 1].join('.'), rules.address)
      }
    }
  }
  assert.match(['office', 'mac'].join('-'), rules.hostname)
  assert.match(['', 'Users', 'sample'].join('/'), rules.path)
  assert.match(['user', 'example.org'].join('@'), rules.email)
  assert.doesNotMatch('123+user@users.noreply.github.com', rules.email)
})
