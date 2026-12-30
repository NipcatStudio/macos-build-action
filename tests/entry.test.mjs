import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync,
  rmSync, symlinkSync, writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'

const src = join(import.meta.dirname, '../src')
const tag = 'v1.2.3-nipcat.4'
const commit = 'a'.repeat(40)
const schedule = {
  INPUT_COMMIT: commit,
  INPUT_DISPATCH_EVENT: 'release.build',
  INPUT_PRIVATE_WORKFLOW: 'build.yaml',
  INPUT_PRIVATE_TITLE_PREFIX: 'Private Build'
}

const checker = String.raw`
  import { appendFileSync } from 'node:fs'
  const { GITHUB_OUTPUT, GH_TOKEN, CHECK_RESULT } = process.env
  const leaked = Object.keys(process.env).filter(key =>
    key.startsWith('INPUT_') || key.startsWith('NIPCAT_MAC_BUILDER_'))
  appendFileSync('checks', JSON.stringify({
    leaked, token: GH_TOKEN, args: process.argv.slice(1), output: GITHUB_OUTPUT
  }) + '\n')
  appendFileSync(GITHUB_OUTPUT, CHECK_RESULT)
`

// Preload only in the action process. The checker is a separate Node invocation.
const stub = String.raw`
  import { appendFileSync } from 'node:fs'
  import { syncBuiltinESMExports } from 'node:module'
  import timers from 'node:timers/promises'
  const record = data => appendFileSync('events', JSON.stringify(data) + '\n')
  let time = 0
  Date.now = () => time
  timers.setTimeout = async ms => { time += ms; record({ wait: ms }) }
  syncBuiltinESMExports()
  globalThis.fetch = async (url, { method, headers, body }) => {
    record({ url, method, auth: headers.Authorization, data: body && JSON.parse(body) })
    if (method === 'POST') return new Response(null, { status: 204 })
    if (url.includes('/workflows/')) {
      return Response.json({ workflow_runs: [{
        display_title: 'Private Build ' + process.env.TAG + ' #321.2',
        status: 'completed', conclusion: 'success'
      }] })
    }
    if (url.endsWith('/jobs')) {
      return Response.json({ jobs: [{
        name: 'Hosted Mac', conclusion: 'abandoned', steps: [],
        created_at: '2026-01-01T00:00:00Z', completed_at: '2026-01-01T00:15:00Z'
      }] })
    }
    return Response.json({ status: 'in_progress' })
  }
`

function run(t, inputs = {}, expectedError) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'mac-action-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const cwd = join(root, 'workspace')
  const script = 'tools/check assets.mjs'
  const temp = join(root, 'runner')
  mkdirSync(join(cwd, 'tools'), { recursive: true })
  mkdirSync(temp)
  writeFileSync(join(cwd, script), checker)
  writeFileSync(join(root, 'api.mjs'), stub)
  writeFileSync(join(root, 'outside.mjs'), checker)
  symlinkSync(join(root, 'outside.mjs'), join(cwd, 'link.mjs'))
  const env = {
    GITHUB_REPOSITORY: 'Example/desktop',
    GITHUB_REF: 'refs/heads/main',
    GITHUB_RUN_ID: '321',
    GITHUB_RUN_ATTEMPT: '2',
    TAG: tag,
    REQUEST_ID: 'original',
    RUNNER_TEMP: temp,
    GH_TOKEN: 'public',
    NIPCAT_MAC_BUILDER_TOKEN: 'builder',
    NIPCAT_MAC_BUILDER_REPO: 'NipcatStudio/test',
    GITHUB_STEP_SUMMARY: join(cwd, 'summary'),
    GITHUB_OUTPUT: join(cwd, 'outputs'),
    INPUT_CHECK_SCRIPT: script,
    INPUT_UNRELATED: 'hidden',
    CHECK_RESULT: 'other=1\r\nalready_ready=true\r\nlast=2\n',
    ...inputs
  }
  const args = ['--import', pathToFileURL(join(root, 'api.mjs')).href, join(src, 'index.mjs')]
  const result = spawnSync(process.execPath, args, { env, cwd, encoding: 'utf8', timeout: 10_000 })
  assert.ifError(result.error)
  const read = (file) => existsSync(file) ? readFileSync(file, 'utf8') : ''
  const records = (name) => read(join(cwd, name)).split('\n').filter(Boolean).map(JSON.parse)
  const events = records('events')
  const checks = records('checks')
  const output = read(env.GITHUB_OUTPUT)
  assert.deepEqual(readdirSync(temp), [])
  if (expectedError) {
    assert.equal(result.status, 1)
    assert.match(result.stderr, expectedError)
    assert.deepEqual(events, [])
    assert.deepEqual(checks, [])
    assert.equal(output, '')
    return
  }
  assert.equal(result.status, 0, result.stderr)
  for (const check of checks) {
    assert.deepEqual(check.leaked, [])
    assert.equal(check.token, 'public')
    assert.deepEqual(check.args, [join(cwd, script), env.INPUT_CHECK_ARG ?? '--check'])
    assert.ok(check.output.startsWith(join(temp, 'mac-check-')))
    assert.notEqual(check.output, env.GITHUB_OUTPUT)
  }
  assert.equal(new Set(checks.map((check) => check.output)).size, checks.length)
  return { events, checks, output, summary: read(env.GITHUB_STEP_SUMMARY) }
}

test('schedule isolates credentials, uses the run attempt and reads an exact CRLF output line', (t) => {
  const { events, checks, output } = run(t, schedule)
  assert.equal(output, 'route=private_complete\n')
  assert.equal(checks.length, 1)
  const builder = 'https://api.github.com/repos/NipcatStudio/test/'
  assert.deepEqual(events, [
    {
      url: builder + 'dispatches',
      method: 'POST',
      auth: 'Bearer builder',
      data: {
        event_type: 'release.build',
        client_payload: {
          source_repo: 'Example/desktop', tag, version: '1.2.3-nipcat.4',
          commit_sha: commit, request_id: '321.2', source_run_id: '321'
        }
      }
    },
    {
      url: builder + 'actions/workflows/build.yaml/runs?event=repository_dispatch&per_page=100',
      method: 'GET',
      auth: 'Bearer builder'
    }
  ])
})

test('schedule accepts a custom tag, checker argument and case-insensitive builder owner', (t) => {
  const result = run(t, {
    ...schedule,
    INPUT_MODE: 'schedule',
    INPUT_BUILDER_OWNER: 'build-team',
    NIPCAT_MAC_BUILDER_REPO: 'Build-Team/other',
    INPUT_CHECK_ARG: '--ready',
    INPUT_TAG_PATTERN: '^release-[0-9]+$',
    TAG: 'release-1',
    REQUEST_ID: ''
  })
  assert.equal(result.output, 'route=private_complete\n')
  assert.equal(result.checks.length, 1)
  assert.equal(result.events[0].data.client_payload.version, 'release-1')
})

test('prefixes, suffixes and extra spaces do not verify readiness', (t) => {
  const result = run(t, {
    ...schedule,
    CHECK_RESULT: 'already_ready=true-ish\nnot_already_ready=true\nalready_ready=true \n'
  })
  assert.equal(result.output, 'route=cloud\n')
  assert.equal(result.checks.length, 1)
})

test('a symlink outside the checkout cannot certify release assets', (t) => {
  const result = run(t, { ...schedule, INPUT_CHECK_SCRIPT: 'link.mjs' })
  assert.equal(result.output, 'route=cloud\n')
  assert.deepEqual(result.checks, [])
})

test('cloud only, missing credentials, disallowed owners and self-dispatch skip private work', (t) => {
  for (const change of [
    { INPUT_CLOUD_ONLY: 'true' },
    { NIPCAT_MAC_BUILDER_TOKEN: '' },
    { NIPCAT_MAC_BUILDER_REPO: '' },
    { NIPCAT_MAC_BUILDER_REPO: 'Other/test' },
    { NIPCAT_MAC_BUILDER_REPO: 'NipcatStudio/test/extra' },
    { NIPCAT_MAC_BUILDER_REPO: 'NipcatStudio/APP', GITHUB_REPOSITORY: 'nipcatstudio/app' }
  ]) {
    const result = run(t, { ...schedule, ...change })
    assert.equal(result.output, 'route=cloud\n')
    assert.deepEqual(result.events, [])
    assert.deepEqual(result.checks, [])
  }
})

const reconcile = {
  INPUT_MODE: 'reconcile',
  INPUT_CLOUD_JOB_NAME: 'Hosted Mac',
  CHECK_RESULT: 'already_ready=false\n'
}

test('reconcile isolates both checks and uses the public token, original ID and allowed branch', (t) => {
  const result = run(t, {
    ...reconcile,
    INPUT_ATTEMPT: '2',
    GITHUB_REF: 'refs/heads/release/stable',
    INPUT_ALLOWED_REF: 'refs/heads/release/stable',
    INPUT_PUBLIC_WORKFLOW: 'recover.yaml'
  })
  assert.equal(result.output, '')
  assert.match(result.summary, /Requeued/)
  assert.equal(result.checks.length, 2)
  const root = 'https://api.github.com/repos/Example/desktop/actions/'
  assert.deepEqual(result.events, [
    { url: root + 'runs/321/attempts/2/jobs', method: 'GET', auth: 'Bearer public' },
    { wait: 45_000 },
    { url: root + 'runs/321', method: 'GET', auth: 'Bearer public' },
    {
      url: root + 'workflows/recover.yaml/dispatches',
      method: 'POST',
      auth: 'Bearer public',
      data: {
        ref: 'release/stable',
        inputs: { tag, request_id: 'original', cloud_attempt: '3', skip_private_dispatch: 'true' }
      }
    }
  ])
})

test('reconcile defaults to main, first attempt and current run ID', (t) => {
  const result = run(t, { ...reconcile, REQUEST_ID: '' })
  const post = result.events.at(-1)
  assert.match(post.url, /\/workflows\/nipcat-macos-backfill\.yml\/dispatches$/)
  assert.equal(post.data.ref, 'main')
  assert.equal(post.data.inputs.cloud_attempt, '2')
  assert.equal(post.data.inputs.request_id, '321')
})

test('reject invalid common inputs before dispatch or readiness checks', (t) => {
  for (const [change, error] of [
    [{ INPUT_MODE: 'other' }, /Invalid mode/],
    [{ INPUT_MODE: '' }, /Invalid mode/],
    [{ GITHUB_REPOSITORY: 'owner/repo/extra' }, /GITHUB_REPOSITORY/],
    [{ GITHUB_REF: 'refs/heads/dev' }, /allowed_ref/],
    [{ GITHUB_REF: 'refs/tags/x', INPUT_ALLOWED_REF: 'refs/tags/x' }, /allowed_ref/],
    [{ TAG: 'bad' }, /Invalid TAG/],
    [{ TAG: '', INPUT_TAG_PATTERN: '.*' }, /Invalid TAG/],
    [{ INPUT_TAG_PATTERN: '[' }, /Invalid regular expression/],
    [{ REQUEST_ID: 'abc/123' }, /request ID/],
    [{ REQUEST_ID: 'x'.repeat(101) }, /request ID/],
    [{ INPUT_CHECK_SCRIPT: '' }, /check_script/],
    [{ INPUT_CHECK_SCRIPT: '../x.mjs' }, /check_script/],
    [{ INPUT_CHECK_SCRIPT: 'tools/../../x.mjs' }, /check_script/],
    [{ INPUT_CHECK_SCRIPT: join(src, 'index.mjs') }, /check_script/],
    [{ INPUT_PUBLIC_WORKFLOW: '../public.yml' }, /public_workflow/],
    [{ INPUT_MODE: 'reconcile', INPUT_PUBLIC_WORKFLOW: 'public.txt' }, /public_workflow/],
    [{ INPUT_BUILDER_OWNER: 'Example.*' }, /builder_owner/]
  ]) run(t, { ...schedule, ...change }, error)
})

test('schedule requires a commit and safe dispatch settings even for a forced cloud build', (t) => {
  for (const [change, error] of [
    [{ INPUT_COMMIT: undefined }, /commit/],
    [{ INPUT_COMMIT: 'A'.repeat(40) }, /commit/],
    [{ INPUT_DISPATCH_EVENT: undefined }, /dispatch_event/],
    [{ INPUT_DISPATCH_EVENT: 'a b' }, /dispatch_event/],
    [{ INPUT_DISPATCH_EVENT: 'a'.repeat(101) }, /dispatch_event/],
    [{ INPUT_PRIVATE_WORKFLOW: undefined }, /private_workflow/],
    [{ INPUT_PRIVATE_WORKFLOW: '../build.yml' }, /private_workflow/],
    [{ INPUT_PRIVATE_TITLE_PREFIX: '  ' }, /private_title_prefix/],
    [{ INPUT_PRIVATE_TITLE_PREFIX: 'a\nb' }, /private_title_prefix/],
    [{ INPUT_PRIVATE_TITLE_PREFIX: 'a\rb' }, /private_title_prefix/]
  ]) run(t, { ...schedule, INPUT_CLOUD_ONLY: 'true', ...change }, error)
})

test('production source contains no caller-specific projects', () => {
  for (const file of readdirSync(src, { recursive: true, withFileTypes: true })) {
    if (file.isFile()) {
      assert.doesNotMatch(readFileSync(join(file.parentPath, file.name), 'utf8'), /orca|t3code/i)
    }
  }
})
