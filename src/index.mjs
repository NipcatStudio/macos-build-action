import { execFileSync } from 'node:child_process'
import { appendFileSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { github, reconcile, schedule } from './scheduler.mjs'

const env = process.env
const opt = (key, fallback) => (env[key] === undefined ? fallback : env[key])
const {
  GITHUB_REPOSITORY: repo,
  GITHUB_RUN_ID: runId,
  GITHUB_RUN_ATTEMPT: runAttempt,
  TAG: tag
} = env
const mode = opt('INPUT_MODE', 'schedule')
const checkScript = env.INPUT_CHECK_SCRIPT
const checkArg = opt('INPUT_CHECK_ARG', '--check')
const allowedRef = opt('INPUT_ALLOWED_REF', 'refs/heads/main')
const tagPattern = opt('INPUT_TAG_PATTERN', String.raw`^v\d+\.\d+\.\d+-nipcat\.\d+$`)
const builderOwner = opt('INPUT_BUILDER_OWNER', 'NipcatStudio')
const publicWorkflow = opt('INPUT_PUBLIC_WORKFLOW', 'nipcat-macos-backfill.yml')
const requestId = env.REQUEST_ID || runId
if (!['schedule', 'reconcile'].includes(mode)) throw new Error('Invalid mode')
if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error('Invalid GITHUB_REPOSITORY')
if (!/^[1-9]\d*$/.test(runId ?? '')) throw new Error('Invalid GITHUB_RUN_ID')
if (!/^[1-9]\d*$/.test(runAttempt ?? '')) throw new Error('Invalid GITHUB_RUN_ATTEMPT')
if (!/^refs\/heads\/([\w./-]+)$/.test(allowedRef) || env.GITHUB_REF !== allowedRef) {
  throw new Error('Invalid or mismatched allowed_ref')
}
if (!tagPattern.trim() || tagPattern.length > 256) throw new Error('Invalid tag_pattern')
let tagRegex
try {
  tagRegex = new RegExp(tagPattern)
} catch {
  throw new Error('Invalid tag_pattern')
}
if (!tag || tag.length > 128 || !tagRegex.test(tag)) throw new Error('Invalid TAG')
if (!/^[\w.-]{1,100}$/.test(requestId ?? '')) throw new Error('Invalid request ID')
if (!/^[\w.-]+\.ya?ml$/.test(publicWorkflow)) throw new Error('Invalid public_workflow')
if (!/^[a-zA-Z0-9-]+$/.test(builderOwner)) throw new Error('Invalid builder_owner')
if (!checkArg.trim()) throw new Error('Invalid check_arg')

const cwd = process.cwd()
function assertContained(root, target) {
  const rel = relative(root, target)
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error('Invalid check_script')
  }
}
if (!checkScript || isAbsolute(checkScript)) throw new Error('Invalid check_script')
const resolvedCheckScript = resolve(cwd, checkScript)
assertContained(cwd, resolvedCheckScript)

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
    // Canonicalize both sides, guard against escaping symlinks, and require a regular file.
    const realRoot = realpathSync(cwd)
    const realScript = realpathSync(resolvedCheckScript)
    assertContained(realRoot, realScript)
    if (!statSync(realScript).isFile()) throw new Error('Invalid check_script')
    execFileSync(process.execPath, [realScript, checkArg], {
      env: child,
      stdio: 'inherit',
      timeout: 120_000
    })
    const declarations = readFileSync(output, 'utf8')
      .split(/\r?\n/)
      .filter((line) => line.startsWith('already_ready='))
    return declarations.length === 1 && declarations[0] === 'already_ready=true'
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const summary = (text) => appendFileSync(env.GITHUB_STEP_SUMMARY, text + '\n')
const common = { tag, runId, ready }
if (mode === 'reconcile') {
  const rawAttempt = opt('INPUT_ATTEMPT', '1')
  if (!/^[123]$/.test(rawAttempt)) throw new Error('Invalid attempt')
  const cloudJobName = opt('INPUT_CLOUD_JOB_NAME', 'build-macos')
  if (!cloudJobName.trim() || !/^[\w .-]{1,100}$/.test(cloudJobName)) {
    throw new Error('Invalid cloud_job_name')
  }
  const retried = await reconcile({
    ...common,
    id: requestId,
    api: github(repo, env.GH_TOKEN),
    attempt: Number(rawAttempt),
    runAttempt,
    branch: allowedRef.slice('refs/heads/'.length),
    publicWorkflow,
    cloudJobName
  })
  summary(retried ? 'Requeued the unassigned hosted Mac job.' : 'No cloud retry needed.')
} else {
  const cloudOnlyRaw = opt('INPUT_CLOUD_ONLY', 'false').trim().toLowerCase()
  if (!['true', 'false'].includes(cloudOnlyRaw)) throw new Error('Invalid cloud_only')
  const cloudOnly = cloudOnlyRaw === 'true'
  const privateJobName = opt('INPUT_PRIVATE_JOB_NAME', 'build')
  if (!privateJobName.trim() || /[\r\n]/.test(privateJobName)) {
    throw new Error('Invalid private_job_name')
  }
  const builder = env.NIPCAT_MAC_BUILDER_REPO
  const token = env.NIPCAT_MAC_BUILDER_TOKEN
  const allowed =
    new RegExp('^' + builderOwner + '/[\\w.-]+$', 'i').test(builder) &&
    builder.toLowerCase() !== repo.toLowerCase()
  const api = !cloudOnly && allowed && token ? github(builder, token) : null
  const route = await schedule({
    ...common,
    repo,
    // A rerun of the same release must not attach to the old private job.
    id: `${runId}.${runAttempt}`,
    commit: env.INPUT_COMMIT,
    dispatchEvent: env.INPUT_DISPATCH_EVENT,
    privateWorkflow: env.INPUT_PRIVATE_WORKFLOW,
    privateTitlePrefix: env.INPUT_PRIVATE_TITLE_PREFIX,
    privateJobName,
    api,
    warn: (message) => console.log('::warning::' + message)
  })
  appendFileSync(env.GITHUB_OUTPUT, `route=${route}\n`)
  summary(route === 'cloud' ? 'Using hosted macOS.' : 'Verified private Mac release assets.')
}
