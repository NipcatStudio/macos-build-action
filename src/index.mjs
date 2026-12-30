import { execFileSync } from 'node:child_process'
import { appendFileSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { github, reconcile, schedule } from './scheduler.mjs'

const env = process.env
const {
  GITHUB_REPOSITORY: repo,
  GITHUB_RUN_ID: runId,
  GITHUB_RUN_ATTEMPT: runAttempt,
  TAG: tag,
  INPUT_MODE: mode = 'schedule',
  INPUT_CHECK_SCRIPT: checkScript,
  INPUT_CHECK_ARG: checkArg = '--check',
  INPUT_ALLOWED_REF: allowedRef = 'refs/heads/main',
  INPUT_TAG_PATTERN: tagPattern = String.raw`^v\d+\.\d+\.\d+-nipcat\.\d+$`,
  INPUT_BUILDER_OWNER: builderOwner = 'NipcatStudio',
  INPUT_PUBLIC_WORKFLOW: publicWorkflow = 'nipcat-macos-backfill.yml'
} = env
const requestId = env.REQUEST_ID || runId
if (!['schedule', 'reconcile'].includes(mode)) throw new Error('Invalid mode')
if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error('Invalid GITHUB_REPOSITORY')
if (!/^refs\/heads\/([\w./-]+)$/.test(allowedRef) || env.GITHUB_REF !== allowedRef) {
  throw new Error('Invalid or mismatched allowed_ref')
}
if (!tag || !new RegExp(tagPattern).test(tag)) throw new Error('Invalid TAG')
if (!/^[\w.-]{1,100}$/.test(requestId ?? '')) throw new Error('Invalid request ID')
if (!/^[\w.-]+\.ya?ml$/.test(publicWorkflow)) throw new Error('Invalid public_workflow')
if (!/^[a-zA-Z0-9-]+$/.test(builderOwner)) throw new Error('Invalid builder_owner')

const cwd = process.cwd()
function assertInWorkspace(resolved) {
  const rel = relative(cwd, resolved)
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) throw new Error('Invalid check_script')
}
if (!checkScript || isAbsolute(checkScript)) throw new Error('Invalid check_script')
const resolvedCheckScript = resolve(cwd, checkScript)
assertInWorkspace(resolvedCheckScript)

// Each caller owns its asset names, signatures, checksums and readiness policy.
function ready() {
  const dir = mkdtempSync(join(env.RUNNER_TEMP, 'mac-check-'))
  const output = join(dir, 'result')
  try {
    const child = { ...env, GITHUB_OUTPUT: output }
    delete child.NIPCAT_MAC_BUILDER_TOKEN
    delete child.NIPCAT_MAC_BUILDER_REPO
    for (const key of Object.keys(child)) {
      if (key.startsWith('INPUT_')) delete child[key]
    }
    // Also guard against a workspace symlink pointing outside the checkout.
    assertInWorkspace(realpathSync(resolvedCheckScript))
    execFileSync(process.execPath, [resolvedCheckScript, checkArg], {
      env: child,
      stdio: 'inherit',
      timeout: 120_000
    })
    return readFileSync(output, 'utf8').split(/\r?\n/).includes('already_ready=true')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const summary = (text) => appendFileSync(env.GITHUB_STEP_SUMMARY, text + '\n')
const common = { tag, runId, ready }
if (mode === 'reconcile') {
  const retried = await reconcile({
    ...common,
    id: requestId,
    api: github(repo, env.GH_TOKEN),
    attempt: Number(env.INPUT_ATTEMPT ?? '1'),
    runAttempt,
    branch: allowedRef.slice('refs/heads/'.length),
    publicWorkflow,
    cloudJobName: env.INPUT_CLOUD_JOB_NAME
  })
  summary(retried ? 'Requeued the unassigned hosted Mac job.' : 'No cloud retry needed.')
} else {
  const builder = env.NIPCAT_MAC_BUILDER_REPO
  const token = env.NIPCAT_MAC_BUILDER_TOKEN
  const allowed =
    new RegExp('^' + builderOwner + '/[\\w.-]+$', 'i').test(builder) &&
    builder.toLowerCase() !== repo.toLowerCase()
  const api = env.INPUT_CLOUD_ONLY !== 'true' && allowed && token ? github(builder, token) : null
  const route = await schedule({
    ...common,
    repo,
    // A rerun of the same release must not attach to the old private job.
    id: `${runId}.${runAttempt}`,
    commit: env.INPUT_COMMIT,
    dispatchEvent: env.INPUT_DISPATCH_EVENT,
    privateWorkflow: env.INPUT_PRIVATE_WORKFLOW,
    privateTitlePrefix: env.INPUT_PRIVATE_TITLE_PREFIX,
    privateJobName: env.INPUT_PRIVATE_JOB_NAME,
    api,
    warn: (message) => console.log('::warning::' + message)
  })
  appendFileSync(env.GITHUB_OUTPUT, `route=${route}\n`)
  summary(route === 'cloud' ? 'Using hosted macOS.' : 'Verified private Mac release assets.')
}
