import assert from 'node:assert/strict'
import test from 'node:test'
import { github, lostQueue, privateState, reconcile, schedule } from '../src/scheduler.mjs'

const tag = 'v1.2.3-nipcat.4'
const commit = 'a'.repeat(40)
const base = {
  repo: 'Example/desktop',
  tag,
  commit,
  id: '123.2',
  runId: '123',
  dispatchEvent: 'desktop-build',
  privateWorkflow: 'mac-build.yml',
  privateTitlePrefix: 'Desktop Build',
  warn() {}
}

function fixture(states, ready = false, config = {}) {
  const posts = []
  const reads = []
  const checks = []
  let time = 0
  let state
  const options = {
    ...base,
    ...config,
    now: () => time,
    pause(ms) {
      assert.equal(ms, 30_000)
      time += ms
    },
    async ready() {
      checks.push(time)
      if (ready instanceof Error) throw ready
      return ready
    },
    async api(path, data) {
      if (data) return posts.push({ path, data })
      reads.push(path)
      if (path.includes('workflows/')) {
        state = states.length > 1 ? states.shift() : states[0]
        if (state === 'unknown') throw new Error('GitHub HTTP 403')
        const title = `${options.privateTitlePrefix} ${options.tag} #${options.id}`
        const finished = ['success', 'failure', 'cancelled', 'skipped'].includes(state)
        const run = {
          id: 7,
          display_title: title,
          status: finished ? 'completed' : 'in_progress',
          conclusion: finished ? state : null
        }
        return {
          workflow_runs: [
            { id: 8, display_title: title + '0', status: 'completed' },
            { id: 9, display_title: title.slice(0, -1) + '1', status: 'completed' },
            { id: 10, display_title: 'Other ' + title, status: 'completed' },
            ...(state === 'missing' ? [] : [run])
          ]
        }
      }
      return {
        jobs: [
          { name: 'preflight', status: 'completed' },
          { name: options.privateJobName ?? 'build', status: state }
        ]
      }
    }
  }
  return { options, posts, reads, checks, elapsed: () => time }
}

for (const config of [
  base,
  {
    repo: 'Sample/tools',
    tag: 'release-99',
    dispatchEvent: 'tools.build',
    privateWorkflow: 'tools.yaml',
    privateTitlePrefix: 'Tools macOS',
    privateJobName: 'package'
  }
]) {
  test(config.repo + ' dispatches once and waits for the exact title and request suffix', async () => {
    const f = fixture(['missing', 'queued', 'in_progress', 'success'], true, config)
    assert.equal(await schedule(f.options), 'private_complete')
    assert.deepEqual(f.checks, [90_000])
    const runs = `actions/workflows/${config.privateWorkflow}/runs?event=repository_dispatch&per_page=100`
    const jobs = 'actions/runs/7/jobs'
    assert.deepEqual(f.reads, [runs, runs, jobs, runs, jobs, runs])
    assert.deepEqual(f.posts, [
      {
        path: 'dispatches',
        data: {
          event_type: config.dispatchEvent,
          client_payload: {
            source_repo: config.repo,
            tag: config.tag,
            version: config === base ? '1.2.3-nipcat.4' : 'release-99',
            commit_sha: commit,
            request_id: '123.2',
            source_run_id: '123'
          }
        }
      }
    ])
  })
}

test('only the configured private job can claim the request', async () => {
  const run = { id: 7, display_title: `Desktop Build ${tag} #123.2`, status: 'queued' }
  const jobs = [{ name: 'build', status: 'in_progress' }]
  const api = async (path) => path.endsWith('/jobs') ? { jobs } : { workflow_runs: [run] }
  const state = () => privateState(api, { ...base, privateJobName: 'package' })
  assert.equal(await state(), 'queued')
  run.status = 'in_progress'
  assert.equal(await state(), 'queued')
  const job = { name: 'package', status: 'queued' }
  jobs.push(job)
  assert.equal(await state(), 'queued')
  for (const status of ['in_progress', 'completed']) {
    job.status = status
    assert.equal(await state(), 'started')
  }
})

for (const [state, minutes] of [
  ['missing', 3],
  ['queued', 3],
  ['unknown', 15],
  ['in_progress', 35],
  ['completed', 35], // Private job finished, but its workflow is still running.
  ['success', 0],
  ['failure', 0],
  ['cancelled', 0],
  ['skipped', 0]
]) {
  test(`${state} falls back after ${minutes} minutes without verified assets`, async () => {
    const f = fixture([state])
    assert.equal(await schedule(f.options), 'cloud')
    assert.equal(f.elapsed(), minutes * 60_000)
    assert.equal(f.posts.length, 1)
    assert.equal(f.checks.length, state === 'unknown' ? 31 : 1)
    assert.equal(f.checks.at(-1), minutes * 60_000)
  })
}

test('a claim keeps the 35-minute deadline measured from dispatch', async () => {
  const f = fixture(['queued', 'in_progress', 'missing'], true)
  assert.equal(await schedule(f.options), 'private_complete')
  assert.deepEqual(f.checks, [35 * 60_000])
})

test('unreadable status allows immediate verification against public assets', async () => {
  const f = fixture(['unknown'], true)
  assert.equal(await schedule(f.options), 'private_complete')
  assert.deepEqual(f.checks, [0])
})

test('a failed check or a truthy string cannot certify a successful private run', async () => {
  for (const result of [new Error('offline'), 'true']) {
    const f = fixture(['success'], result)
    assert.equal(await schedule(f.options), 'cloud')
    assert.deepEqual(f.checks, [0])
  }
})

test('cloud only and uncertain dispatch both fall back without replay', async () => {
  assert.equal(await schedule(base), 'cloud')
  let calls = 0
  const api = async () => {
    calls++
    throw new Error('dispatch refused')
  }
  assert.equal(await schedule({ ...base, api }), 'cloud')
  assert.equal(calls, 1)
})

test('rejects an invalid commit even when private dispatch is bypassed', async () => {
  for (const value of [undefined, 'main', commit.slice(1), commit.toUpperCase(), commit + '0']) {
    await assert.rejects(schedule({ ...base, commit: value }), /commit/)
  }
})

test('GitHub requests refuse redirects, set a timeout, surface HTTP 403 and sanitize native errors', async (t) => {
  const timeout = t.mock.method(AbortSignal, 'timeout')
  const api = github('owner/repo', 'token', async (url, opts) => {
    assert.equal(url, 'https://api.github.com/repos/owner/repo/dispatches')
    assert.equal(opts.method, 'POST')
    assert.equal(opts.redirect, 'error')
    assert.equal(opts.headers.Authorization, 'Bearer token')
    assert.equal(opts.signal, timeout.mock.calls[0].result)
    return new Response(null, { status: 403 })
  })
  await assert.rejects(api('dispatches', {}), /GitHub HTTP 403/)
  assert.deepEqual(timeout.mock.calls[0].arguments, [15_000])

  const failingFetch = github('owner/repo', 'secret-token-value', async () => {
    throw new TypeError('invalid header secret-token-value')
  })
  await assert.rejects(failingFetch('actions/runs/1'), (err) => {
    assert.equal(err.message, 'GitHub API request failed')
    return !err.message.includes('secret-token-value')
  })

  const badJson = github('owner/repo', 'secret-token-value', async () => {
    return new Response('not-json secret-token-value', { status: 200 })
  })
  await assert.rejects(badJson('actions/runs/1'), (err) => {
    assert.equal(err.message, 'Invalid GitHub API JSON')
    return !err.message.includes('secret-token-value')
  })
})

const lost = {
  name: 'build-macos',
  conclusion: 'cancelled',
  created_at: '2026-01-01T00:00:00Z',
  completed_at: '2026-01-01T00:14:55Z',
  steps: []
}
test('a queue loss requires an unassigned job and at least 14m55s', () => {
  assert.equal(lostQueue(lost), true)
  assert.equal(lostQueue({ ...lost, conclusion: 'abandoned', steps: undefined }), true)
  assert.equal(lostQueue(undefined), false)
  for (const change of [
    { runner_name: 'runner' },
    { steps: [{}] },
    { conclusion: 'failure' },
    { conclusion: 'success' },
    { conclusion: 'timed_out' },
    { completed_at: '2026-01-01T00:14:54.999Z' },
    { created_at: null },
    { completed_at: 'invalid' }
  ]) assert.equal(lostQueue({ ...lost, ...change }), false)
})

function retryFixture({ jobs = [lost], run = { status: 'in_progress' }, readyAt } = {}) {
  const calls = []
  let checks = 0
  const options = {
    tag,
    id: 'original',
    attempt: 1,
    runId: '789',
    runAttempt: '4',
    branch: 'release/stable',
    publicWorkflow: 'rebuild.yaml',
    ready: async () => {
      calls.push('check')
      return ++checks === readyAt
    },
    pause: async (ms) => calls.push(ms),
    api: async (path, data) => {
      calls.push(data ? { path, data } : path)
      return path.endsWith('/jobs') ? { jobs } : run
    }
  }
  return { calls, options }
}

for (const attempt of [1, 2]) {
  test(`retry ${attempt} waits, rechecks and dispatches only the hosted job`, async () => {
    const f = retryFixture({ jobs: [{ ...lost, name: 'hosted mac' }] })
    assert.equal(await reconcile({ ...f.options, attempt, cloudJobName: 'hosted mac' }), true)
    assert.deepEqual(f.calls, [
      'check', 'actions/runs/789/attempts/4/jobs', 45_000, 'check', 'actions/runs/789',
      {
        path: 'actions/workflows/rebuild.yaml/dispatches',
        data: {
          ref: 'release/stable',
          inputs: {
            tag,
            request_id: 'original',
            cloud_attempt: String(attempt + 1),
            skip_private_dispatch: 'true'
          }
        }
      }
    ])
  })
}

test('no retry on attempt 3, outside the retry range or for a different job', async () => {
  const f = retryFixture()
  for (const attempt of [0, 3, 4, NaN]) {
    assert.equal(await reconcile({ ...f.options, attempt }), false)
  }
  assert.deepEqual(f.calls, [])
  assert.equal(await reconcile({ ...f.options, cloudJobName: 'other' }), false)
  assert.deepEqual(f.calls, ['check', 'actions/runs/789/attempts/4/jobs'])
})

test('stop if assets arrive before or during the grace period or the run stops', async () => {
  for (const config of [
    { readyAt: 1 },
    { readyAt: 2 },
    { run: { status: 'completed' } },
    { run: { status: 'in_progress', conclusion: 'cancelled' } }
  ]) {
    const f = retryFixture(config)
    assert.equal(await reconcile(f.options), false)
    assert.equal(f.calls.length, config.readyAt === 1 ? 1 : config.readyAt === 2 ? 4 : 5)
    assert.ok(f.calls.every((call) => typeof call !== 'object'))
  }
})
