# macos-build-action

Schedule a private macOS build from a Linux job. Start a hosted Mac only when the
caller cannot verify the release assets. A separate reconciliation job can
recover a hosted job that lost its place in the queue.

## Schedule

Pin **both** uses of this action to the same reviewed 40-character commit SHA.
Replace `REVIEWED_SHA` below. Keep the checker, branch, tag pattern and private
dispatch settings under trusted workflow control. Check out the caller's trusted
release scripts and verify that the tag points to the intended commit first.

Add this step after your `verify` step in a job with `contents: read`. Allow time
for the private build and release checks.

```yaml
- name: Choose a macOS builder
  id: route
  uses: NipcatStudio/macos-build-action@REVIEWED_SHA
  with:
    check_script: scripts/release/check.mjs
    commit: ${{ steps.verify.outputs.commit_sha }}
    dispatch_event: macos-backfill
    private_workflow: build-macos.yml
    private_title_prefix: Private macOS Build
    cloud_only: ${{ inputs.skip_private_dispatch }}
  env:
    TAG: ${{ inputs.tag }}
    GH_TOKEN: ${{ github.token }}
    NIPCAT_MAC_BUILDER_REPO: ${{ secrets.NIPCAT_MAC_BUILDER_REPO }}
    NIPCAT_MAC_BUILDER_TOKEN: ${{ secrets.NIPCAT_MAC_BUILDER_TOKEN }}
```

Expose `route: ${{ steps.route.outputs.route }}` as a job output. Run the hosted
job when `needs.schedule.outputs.route == 'cloud'`. The only other value,
`private_complete`, means the checker exited successfully and wrote an exact
`already_ready=true` line to `GITHUB_OUTPUT`. Write `already_ready=false` when
assets are missing. Recheck before packaging or uploading in case a late build
finished first.

The private workflow receives a `repository_dispatch` payload with `source_repo`,
`tag`, `version` (one leading `v` removed), `commit_sha`, `request_id` and
`source_run_id`. Its run title must exactly match
`<private_title_prefix> <tag> #<run_id>.<run_attempt>`. Only the configured
private job claims the build. The scheduler waits up to 3 minutes for pickup,
15 minutes if status is unreadable, or 35 minutes from dispatch once claimed.
A completed run triggers immediate verification, regardless of conclusion.

## Reconcile

The caller workflow must accept `workflow_dispatch` inputs `tag`, `request_id`,
`cloud_attempt` (string, default `'1'`) and `skip_private_dispatch` (boolean,
default `false`). Pass the latter to `cloud_only` as above. This example assumes
jobs named `schedule` and `build-macos`.

```yaml
reconcile:
  needs: [schedule, build-macos]
  if: >-
    always() && needs.schedule.outputs.route == 'cloud' &&
    (needs.build-macos.result == 'cancelled' || needs.build-macos.result == 'abandoned')
  runs-on: ubuntu-latest
  permissions:
    contents: read
    actions: write
  steps:
    - uses: actions/checkout@v6
      with:
        ref: ${{ github.workflow_sha }}
        persist-credentials: false
    - uses: NipcatStudio/macos-build-action@REVIEWED_SHA
      with:
        mode: reconcile
        check_script: scripts/release/check.mjs
        attempt: ${{ inputs.cloud_attempt }}
      env:
        TAG: ${{ inputs.tag }}
        REQUEST_ID: ${{ inputs.request_id || github.run_id }}
        GH_TOKEN: ${{ github.token }}
```

Only a cancelled or abandoned job with no runner and no steps after at least
14m55s qualifies. The action waits 45 seconds, checks assets again and verifies
that the run is still active before dispatching a cloud-only retry on the
allowed branch. It preserves the original request ID and retries at most twice.
Reconciliation writes a step summary and leaves `route` unset.

## Inputs

| Input | Default or requirement | Purpose |
| --- | --- | --- |
| `mode` | `schedule` | Choose `schedule` or `reconcile`. |
| `check_script` | Required | Workspace-relative Node script for release verification. |
| `check_arg` | `--check` | Single argument passed to the checker. |
| `commit` | Required for schedule | Verified 40-character lowercase hex commit SHA. |
| `cloud_only` | `false` | Set to `true` to skip private dispatch. |
| `attempt` | `1` | Current hosted queue attempt, from 1 to 3. |
| `dispatch_event` | Required for schedule | Private `repository_dispatch` event type. |
| `private_workflow` | Required for schedule | Private workflow filename. |
| `private_title_prefix` | Required for schedule | Single-line text before the tag in the private run title. |
| `private_job_name` | `build` | Private job name indicating pickup. |
| `public_workflow` | `nipcat-macos-backfill.yml` | Caller workflow filename for retries. |
| `cloud_job_name` | `build-macos` | Hosted job name inspected for queue loss. |
| `allowed_ref` | `refs/heads/main` | Required caller branch ref, also used for retries. |
| `tag_pattern` | `^v\d+\.\d+\.\d+-nipcat\.\d+$` | JavaScript regular expression for `TAG`. |
| `builder_owner` | `NipcatStudio` | Allowed owner of the private builder repository. |

## Permissions and secrets

- Give `GH_TOKEN` read access to release assets and, only in reconciliation,
  Actions write access to the caller repository for workflow dispatch.
- Scope `NIPCAT_MAC_BUILDER_TOKEN` to the private builder repository. Grant
  Contents write for dispatch and Actions read for status. Set
  `NIPCAT_MAC_BUILDER_REPO` to `owner/repository`. An absent token, a different
  owner or the caller's own repository selects the hosted route.
- The checker inherits `GH_TOKEN` and a temporary `GITHUB_OUTPUT`. The action
  removes the two builder variables and every `INPUT_*` variable before launch.
  Pass builder secrets only to the scheduling step.

Run `node --test tests/*.test.mjs` with Node 24. No dependency installation is required.
