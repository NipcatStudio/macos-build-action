import { setTimeout as sleep } from 'node:timers/promises'

const minute = 60_000

// Never replay a POST with an uncertain outcome. Reads are retried by the watch loop.
export function github(repo, token, request = fetch) {
  return async (path, data) => {
    let response
    try {
      response = await request(`https://api.github.com/repos/${repo}/${path}`, {
        method: data ? 'POST' : 'GET',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: data && JSON.stringify(data),
        redirect: 'error',
        signal: AbortSignal.timeout(15_000)
      })
    } catch {
      throw new Error('GitHub API request failed')
    }
    if (!response.ok) throw new Error(`GitHub HTTP ${response.status}`)
    if (!data) {
      try {
        return await response.json()
      } catch {
        throw new Error('Invalid GitHub API JSON')
      }
    }
  }
}

export async function privateState(api, options) {
  const { privateWorkflow, privateTitlePrefix, privateJobName = 'build', tag, id } = options
  if (!privateJobName?.trim() || /[\r\n]/.test(privateJobName)) {
    throw new Error('Invalid private_job_name')
  }
  const title = `${privateTitlePrefix} ${tag} #${id}`
  const { workflow_runs: runs } = await api(
    `actions/workflows/${privateWorkflow}/runs?event=repository_dispatch&per_page=100`
  )
  const run = runs.find((r) => r.display_title === title)
  if (!run) return 'missing'
  if (run.status === 'completed') return run.conclusion ?? 'failure'
  if (run.status !== 'in_progress') return 'queued'
  // The hosted preflight runs even when the Mac is offline.
  const { jobs } = await api(`actions/runs/${run.id}/jobs`)
  const build = jobs.find((job) => job.name === privateJobName)
  return build && ['in_progress', 'completed'].includes(build.status) ? 'started' : 'queued'
}

export async function schedule(options) {
  const {
    repo,
    tag,
    commit,
    id,
    runId,
    dispatchEvent,
    privateWorkflow,
    privateTitlePrefix,
    privateJobName = 'build',
    api,
    ready,
    now = Date.now,
    pause = sleep,
    warn = console.warn
  } = options
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error('Unverified release commit')
  if (!/^[a-zA-Z0-9_.-]{1,100}$/.test(dispatchEvent ?? '')) {
    throw new Error('Invalid dispatch_event')
  }
  if (!/^[\w.-]+\.ya?ml$/.test(privateWorkflow)) throw new Error('Invalid private_workflow')
  if (!privateTitlePrefix?.trim() || /[\r\n]/.test(privateTitlePrefix)) {
    throw new Error('Invalid private_title_prefix')
  }
  if (!privateJobName?.trim() || /[\r\n]/.test(privateJobName)) {
    throw new Error('Invalid private_job_name')
  }
  if (!api) return 'cloud'
  try {
    await api('dispatches', {
      event_type: dispatchEvent,
      client_payload: {
        source_repo: repo,
        tag,
        version: tag.replace(/^v/, ''),
        commit_sha: commit,
        request_id: id,
        source_run_id: runId
      }
    })
  } catch {
    warn('Private dispatch could not be confirmed. Using hosted macOS.')
    return 'cloud'
  }

  const start = now()
  let started = false
  let warned = false
  let previous
  for (;;) {
    let state
    try {
      state = await privateState(api, options)
    } catch {
      state = 'unknown'
      if (!warned) warn('Private run status unavailable. Checking published assets directly.')
      warned = true
    }
    if (state !== previous) console.log('Private macOS status:', state)
    previous = state
    const elapsed = now() - start
    started ||= state === 'started'
    const finished = !['missing', 'queued', 'unknown', 'started'].includes(state)
    // Missing Actions read access is different from a confirmed idle queue.
    const limit = started ? 35 * minute : state === 'unknown' ? 15 * minute : 3 * minute
    if (finished || state === 'unknown' || elapsed >= limit) {
      try {
        if ((await ready()) === true) return 'private_complete'
      } catch {
        // Never report success without verification. The cloud job checks again.
        warn('Could not verify release assets.')
      }
      if (finished || elapsed >= limit) {
        warn(`Private build incomplete (${state}). Using hosted macOS.`)
        return 'cloud'
      }
    }
    await pause(30_000)
  }
}

export function lostQueue(job) {
  return (
    ['cancelled', 'abandoned'].includes(job?.conclusion) &&
    !job.runner_name &&
    !job.steps?.length &&
    Date.parse(job.completed_at) - Date.parse(job.created_at) >= 15 * minute - 5000
  )
}

export async function reconcile({
  api,
  tag,
  id,
  attempt,
  runId,
  runAttempt,
  branch,
  publicWorkflow,
  cloudJobName = 'build-macos',
  ready,
  pause = sleep
}) {
  if (![1, 2].includes(attempt) || (await ready())) return false
  const path = `actions/runs/${runId}`
  const { jobs } = await api(`${path}/attempts/${runAttempt}/jobs`)
  if (!lostQueue(jobs.find((j) => j.name === cloudJobName))) return false
  await pause(45_000)
  if (await ready()) return false
  const run = await api(path)
  if (run.status !== 'in_progress' || run.conclusion) return false
  await api(`actions/workflows/${publicWorkflow}/dispatches`, {
    ref: branch,
    inputs: {
      tag,
      request_id: id,
      cloud_attempt: String(attempt + 1),
      skip_private_dispatch: 'true'
    }
  })
  return true
}
