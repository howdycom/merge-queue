import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import type { FakePr, FakeScenario } from './fake-gh.ts'

const root = dirname(fileURLToPath(import.meta.url))

function pr(number: number, overrides: Partial<FakePr> = {}): FakePr {
  return {
    number,
    title: `PR ${number}`,
    labels: [{ name: 'ready to merge' }],
    createdAt: `2026-01-0${number}T00:00:00Z`,
    isDraft: false,
    reviewDecision: 'APPROVED',
    author: { login: 'ada' },
    state: 'OPEN',
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'CLEAN',
    headRefOid: `sha-${number}`,
    headAfterUpdate: `sha-${number}-next`,
    autoMergeRequest: { enabledBy: 'queue' },
    timeline: [
      { event: 'labeled', label: { name: 'ready to merge' }, created_at: '2026-01-02T00:00:00Z' },
    ],
    checks: [
      {
        name: 'unit',
        bucket: 'pass',
        link: 'https://github.com/howdycom/example/actions/runs/9',
      },
    ],
    runs: { 9: 'completed' },
    ...overrides,
  }
}

function run(command: string, scenario: FakeScenario, env: Record<string, string | null | undefined> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'mq-'))
  const scenarioPath = join(dir, 'scenario.json')
  const logPath = join(dir, 'calls.json')
  const ghPath = join(dir, 'gh')
  writeFileSync(scenarioPath, JSON.stringify(scenario))
  writeFileSync(logPath, '[]')
  writeFileSync(
    ghPath,
    `#!/bin/sh\nexec ${process.execPath} ${JSON.stringify(join(root, 'fake-gh.ts'))} "$@"\n`,
  )
  chmodSync(ghPath, 0o755)
  const childEnv: Record<string, string | undefined> = {
    ...process.env,
    PATH: `${dir}:/usr/bin:/bin`,
    GITHUB_REPOSITORY: 'howdycom/example',
    GITHUB_SERVER_URL: 'https://github.com',
    GITHUB_RUN_ID: '42',
    GH_TOKEN: 'test-token',
    MQ_GITHUB_TOKEN: 'gha-token',
    MQ_TARGET_BRANCH: 'develop',
    MQ_COMMAND: command,
    MQ_UPDATE_BRANCH_POLL_ATTEMPTS: '1',
    MQ_UPDATE_BRANCH_POLL_INTERVAL_MS: '0',
    MQ_MERGEABLE_POLL_ATTEMPTS: '2',
    MQ_MERGEABLE_POLL_INTERVAL_MS: '0',
    GH_SCENARIO: scenarioPath,
    GH_CALL_LOG: logPath,
  }
  for (const [key, value] of Object.entries(env)) {
    if (value == null) delete childEnv[key]
    else childEnv[key] = value
  }
  const result = spawnSync(process.execPath, [join(root, 'queue.ts')], {
    encoding: 'utf8',
    env: childEnv,
  })
  return {
    status: result.status,
    stdout: result.stdout || '',
    stderr: result.stderr || '',
    scenario: JSON.parse(readFileSync(scenarioPath, 'utf8')),
    calls: JSON.parse(readFileSync(logPath, 'utf8')) as string[][],
  }
}

type RunResult = ReturnType<typeof run>

function world(prs: FakePr[], extra: Partial<FakeScenario> = {}): FakeScenario {
  return { prs, ready: prs.map((item) => item.number), slurp: true, ...extra }
}

function claimed(number: number, json: Record<string, string> = {}): FakeScenario {
  return {
    stateBranch: true,
    stateFile: {
      sha: 'blob-0',
      json: {
        MERGE_QUEUE_PR: String(number),
        MERGE_QUEUE_SHA: `sha-${number}`,
        MERGE_QUEUE_CLAIMED_AT: '2020-01-01T00:00:00.000Z',
        ...json,
      },
    },
  }
}

function check(result: RunResult, snippet?: RegExp): void {
  assert.equal(
    result.status,
    0,
    `status ${result.status}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
  )
  if (snippet) assert.match(result.stdout, snippet)
}

const FLAG_ON = { MQ_EVICT_ON_REQUIRED_FAIL: 'true' }
const FAILED = [{ name: 'e2e-tests', bucket: 'fail', link: '' }]
const BLOCKED = [{ name: 'ready to merge' }, { name: 'dont merge' }]
const RECENT_CLAIM_AGE_MS = 60_000
const REFUSED = { mergeError: 'gh exploded' }
const ACCEPTED = { mergeError: undefined }

/** A claim well inside the stale window, so only an early eviction can end it. */
function recentClaim(number: number): FakeScenario {
  return claimed(number, { MERGE_QUEUE_CLAIMED_AT: new Date(Date.now() - RECENT_CLAIM_AGE_MS).toISOString() })
}

test('missing repository env fails closed', () => {
  const result = run('dequeue', world([]), { GITHUB_REPOSITORY: '' })
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /GITHUB_REPOSITORY/)
})

test('unknown command fails closed', () => {
  const result = run('nope', world([]))
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /Unknown command: nope/)
})

test('dequeue reports an empty queue', () => {
  check(run('dequeue', world([])), /Queue is empty/)
})

test('omitted tuning env uses the production defaults', () => {
  check(
    run('dequeue', world([]), {
      MQ_TARGET_BRANCH: null,
      MQ_UPDATE_BRANCH_POLL_ATTEMPTS: null,
      MQ_UPDATE_BRANCH_POLL_INTERVAL_MS: null,
      MQ_MERGEABLE_POLL_ATTEMPTS: null,
      MQ_MERGEABLE_POLL_INTERVAL_MS: null,
      MQ_MAX_DEQUEUE_RECURSION_DEPTH: null,
    }),
    /Queue is empty/,
  )
})

test('stale yield counts for PRs no longer ready are pruned', () => {
  const result = run('dequeue', {
    ...world([pr(7)]),
    stateBranch: true,
    stateFile: { sha: 'blob-0', json: { MERGE_QUEUE_YIELD_COUNTS: '99:2' } },
  })
  check(result, /Now watching/)
  assert.equal(result.scenario.stateFile.json.MERGE_QUEUE_YIELD_COUNTS, undefined)
})

test('a yielded PR is shown in the queue order', () => {
  check(
    run('dequeue', {
      ...world([pr(7, { isDraft: true })]),
      stateBranch: true,
      stateFile: { sha: 'blob-0', json: { MERGE_QUEUE_YIELD_COUNTS: '7:2' } },
    }),
    /#7\(t\d+,y2\)/,
  )
})

test('an in-flight PR with no labels is released', () => {
  check(
    run('dequeue', {
      ...world([pr(7, { labels: undefined })]),
      ...claimed(7),
    }),
    /no longer has `ready to merge`/,
  )
})

test('an unset tracked SHA is logged as unset', () => {
  check(
    run('dequeue', {
      ...world([pr(7, { headRefOid: 'sha-7' })]),
      ...claimed(7, { MERGE_QUEUE_SHA: '' }),
    }),
    /\(unset\)/,
  )
})

test('a matching failure PR with no stored count starts at one', () => {
  check(
    run('dequeue', {
      ...world([pr(7, { updateBranch: 'fail', mergeable: 'MERGEABLE' })]),
      stateBranch: true,
      stateFile: { sha: 'blob-0', json: { MERGE_QUEUE_UPDATE_FAIL_PR: '7' } },
    }),
    /Attempt 1\/3/,
  )
})

test('update-branch failure for a different PR starts the retry count at one', () => {
  check(
    run('dequeue', {
      ...world([pr(7, { updateBranch: 'fail', mergeable: 'MERGEABLE' })]),
      stateBranch: true,
      stateFile: {
        sha: 'blob-0',
        json: { MERGE_QUEUE_UPDATE_FAIL_PR: '99', MERGE_QUEUE_UPDATE_FAIL_COUNT: '2' },
      },
    }),
    /Attempt 1\/3/,
  )
})

test('cleanup with nothing in flight names the empty claim', () => {
  check(
    run('cleanup', world([]), { MQ_EVENT_PR_NUMBER: '4', MQ_EVENT_ACTION: 'closed' }),
    /tracked: none/,
  )
})

test('a cancelled check with no link does not invent a run id', () => {
  check(
    run('check-completion', {
      ...world([pr(7, { checks: [{ name: 'unit', bucket: 'cancel' }] })]),
      ...claimed(7),
    }),
    /no workflow run id/,
  )
})

test('dequeue ignores the PR excluded on this pass', () => {
  const result = run('cleanup', {
    ...world([pr(4)]),
    ...claimed(4),
  }, { MQ_EVENT_PR_NUMBER: '4', MQ_EVENT_ACTION: 'closed' })
  check(result, /excluded this pass/)
})

test('dequeue claims an approved PR and watches the new head', () => {
  const result = run('dequeue', world([pr(7, { autoMergeRequest: null })]))
  check(result, /Now watching PR #7 at sha-7-next/)
  assert.equal(result.scenario.stateFile.json.MERGE_QUEUE_PR, '7')
  assert.equal(result.scenario.prs[0].autoMergeRequest.enabledBy, 'queue')
})

test('dequeue warns when update-branch does not move the head', () => {
  check(
    run('dequeue', world([pr(7, { updateBranch: 'same' })])),
    /head SHA for PR #7 had not changed/,
  )
})

test('dequeue treats an already-current branch as success', () => {
  check(
    run('dequeue', world([pr(7, { updateBranch: 'up-to-date' })])),
    /already up to date with develop/,
  )
})

test('dequeue releases the claim on the first non-conflict update failure', () => {
  const result = run('dequeue', world([pr(7, { updateBranch: 'fail', mergeableSequence: ['MERGEABLE'] })]))
  check(result, /Attempt 1\/3 before eviction/)
  assert.equal(result.scenario.stateFile.json.MERGE_QUEUE_UPDATE_FAIL_COUNT, '1')
  assert.equal(result.scenario.stateFile.json.MERGE_QUEUE_PR, undefined)
})

test('dequeue polls UNKNOWN mergeable before deciding it is not a conflict', () => {
  check(
    run('dequeue', world([pr(7, { updateBranch: 'fail', mergeableSequence: ['UNKNOWN', 'MERGEABLE'] })])),
    /not a merge conflict/,
  )
})

test('dequeue evicts a real update-branch conflict', () => {
  check(
    run('dequeue', world([pr(7, { updateBranch: 'fail', mergeableSequence: ['CONFLICTING'] })])),
    /real merge conflict/,
  )
})

function queueComment(result: RunResult): string {
  const call = result.calls.find(([group, command]) => group === 'pr' && command === 'comment')
  assert.ok(call, 'the queue left no comment')
  return call[call.indexOf('--body') + 1]
}

function evictAfterRepeatedUpdateFailures(updateError?: string) {
  return run('dequeue', {
    ...world([pr(7, { updateBranch: 'fail', updateError, mergeable: 'MERGEABLE' })]),
    stateBranch: true,
    stateFile: {
      sha: 'blob-0',
      json: { MERGE_QUEUE_UPDATE_FAIL_PR: '7', MERGE_QUEUE_UPDATE_FAIL_COUNT: '2' },
    },
  })
}

test('dequeue evicts after repeated non-conflict update failures and quotes the GitHub error', () => {
  const result = evictAfterRepeatedUpdateFailures('gh: Server Error (HTTP 502)')
  check(result, /evicted/)
  const body = queueComment(result)
  assert.match(body, /after 3 attempts/)
  assert.ok(
    body.includes(
      'GitHub error ([run log](https://github.com/howdycom/example/actions/runs/42)):\n\n```text\ngh: Server Error (HTTP 502)\n```',
    ),
  )
  assert.doesNotMatch(body, /write a workflow file/)
})

for (const subject of ['a GitHub App', 'a Personal Access Token']) {
  test(`dequeue names the missing workflow permission when GitHub refuses ${subject}`, () => {
    const error = `gh: refusing to allow ${subject} to create or update workflow \`.github/workflows/ci.yml\` without \`workflows\` permission (HTTP 403)`
    const result = evictAfterRepeatedUpdateFailures(error)
    check(result, /evicted/)
    const body = queueComment(result)
    assert.match(body, /GitHub refused to let the merge queue token write a workflow file to this PR's branch/)
    assert.doesNotMatch(body, /changed the same workflow file/)
    assert.match(body, /Merge `develop` into this branch yourself, push, then re-add `ready to merge`/)
    assert.ok(body.includes(error))
  })
}

const DEBUG_TRACE = ['* Request at 2026-12-30 10:04:59', '> PUT /repos/howdycom/example/pulls/7/update-branch HTTP/1.1']

for (const { name, updateError, quoted } of [
  {
    name: 'the HTTP error after a debug trace',
    updateError: [...DEBUG_TRACE, '< HTTP/2.0 403 Forbidden', '{', '}', 'gh: Forbidden (HTTP 403)'].join('\n'),
    quoted: 'gh: Forbidden (HTTP 403)',
  },
  {
    name: 'a connection error after a debug trace',
    updateError: [...DEBUG_TRACE, 'error connecting to api.github.com'].join('\n'),
    quoted: 'error connecting to api.github.com',
  },
  { name: 'the first line when there is only a debug trace', updateError: DEBUG_TRACE.join('\n'), quoted: DEBUG_TRACE[0] },
]) {
  test(`dequeue quotes ${name}`, () => {
    const result = evictAfterRepeatedUpdateFailures(updateError)
    check(result, /evicted/)
    assert.ok(queueComment(result).includes(`\`\`\`text\n${quoted}\n\`\`\``))
    assert.ok(result.stdout.includes(`Raw error: ${quoted}`))
  })
}

test('dequeue skips a draft and claims the next approved PR', () => {
  check(
    run('dequeue', world([pr(1, { isDraft: true, createdAt: '2026-01-01T00:00:00Z' }), pr(2)])),
    /still a draft/,
  )
})

test('dequeue evicts a changes-requested PR and continues', () => {
  check(
    run('dequeue', world([
      pr(1, { reviewDecision: 'CHANGES_REQUESTED', createdAt: '2026-01-01T00:00:00Z' }),
      pr(2),
    ])),
    /reviewDecision=CHANGES_REQUESTED/,
  )
})

test('dequeue leaves the queue idle when every PR still needs review', () => {
  check(
    run('dequeue', world([pr(3, { reviewDecision: 'REVIEW_REQUIRED' })])),
    /No eligible PRs/,
  )
})

test('second timeline lookup reuses the slurp capability cache', () => {
  check(run('dequeue', world([pr(1, { isDraft: true }), pr(2, { isDraft: true })])), /still a draft/)
})

test('dequeue logs an empty focus list and empty deprioritized authors', () => {
  check(
    run('dequeue', world([pr(2)]), {
      MQ_TIER1_LABELS: ',',
      MQ_DEPRIORITIZED_AUTHORS: ',',
    }),
    /Priority labels \(first match wins\): \(none\)/,
  )
})

test('dry-run dequeue logs the actions it would take', () => {
  check(run('dequeue', world([pr(7)]), { MQ_DRY_RUN: 'true' }), /\[dry-run\] would add label/)
})

test('dry-run stops re-entry while the claim is still present', () => {
  check(
    run('dequeue', {
      ...world([pr(7, { reviewDecision: 'CHANGES_REQUESTED' })]),
      ...claimed(7),
    }, { MQ_DRY_RUN: 'true' }),
    /stopping re-entry/,
  )
})

test('in-flight PR with no auto-merge gets it enabled again', () => {
  check(
    run('dequeue', {
      ...world([pr(7, { autoMergeRequest: null, headRefOid: 'sha-7' })]),
      ...claimed(7),
    }),
    /no active auto-merge request/,
  )
})

test('in-flight PR refreshes a drifted SHA and stays on auto-merge', () => {
  check(
    run('dequeue', {
      ...world([pr(7, { headRefOid: 'sha-7-live' })]),
      ...claimed(7, { MERGE_QUEUE_SHA: 'pending' }),
    }),
    /Refreshing MERGE_QUEUE_SHA/,
  )
})

test('in-flight BEHIND PR is updated again', () => {
  check(
    run('dequeue', {
      ...world([pr(7, { mergeStateStatus: 'BEHIND', mergeable: 'MERGEABLE' })]),
      ...claimed(7),
    }),
    /Re-running update-branch/,
  )
})

test('in-flight conflicting PR is evicted', () => {
  check(
    run('dequeue', {
      ...world([pr(7, { mergeable: 'CONFLICTING' })]),
      ...claimed(7),
    }),
    /became CONFLICTING/,
  )
})

test('in-flight DIRTY PR is evicted', () => {
  check(
    run('dequeue', {
      ...world([pr(7, { mergeable: 'MERGEABLE', mergeStateStatus: 'DIRTY' })]),
      ...claimed(7),
    }),
    /DIRTY/,
  )
})

test('in-flight draft is soft-requeued', () => {
  check(
    run('dequeue', {
      ...world([pr(7, { isDraft: true })]),
      ...claimed(7),
    }),
    /converted to draft/,
  )
})

test('in-flight changes-requested PR is evicted', () => {
  check(
    run('dequeue', {
      ...world([pr(7, { reviewDecision: 'CHANGES_REQUESTED' })]),
      ...claimed(7),
    }),
    /requested changes/,
  )
})

test('in-flight PR that lost its approval is soft-requeued', () => {
  check(
    run('dequeue', {
      ...world([pr(7, { reviewDecision: 'REVIEW_REQUIRED' })]),
      ...claimed(7),
    }),
    /needs an approving review/,
  )
})

test('in-flight closed PR advances the queue', () => {
  check(
    run('dequeue', {
      ...world([pr(7, { state: 'MERGED' }), pr(8)]),
      ...claimed(7),
    }),
    /is MERGED/,
  )
})

test('in-flight PR that cannot be loaded clears the claim', () => {
  check(
    run('dequeue', {
      ...world([pr(7, { viewError: 'boom' })]),
      ...claimed(7),
    }),
    /Could not load in-flight PR #7/,
  )
})

test('in-flight PR that lost the ready label advances the queue', () => {
  check(
    run('dequeue', {
      ...world([pr(7, { labels: [] })]),
      ...claimed(7),
    }),
    /no longer has `ready to merge`/,
  )
})

test('soft-requeue warns when the ready label cannot be put back', () => {
  check(
    run('watchdog', {
      ...world([pr(7, { checks: [{ name: 'slow', bucket: 'pending', link: '' }] })]),
      ...claimed(7),
      labelAddFails: true,
    }, { MQ_STALE_AFTER_MINUTES: '0' }),
    /OUT of the queue/,
  )
})

test('removing a label warns on a non-404 and stays quiet on 404', () => {
  check(
    run('watchdog', {
      ...world([pr(7, { checks: [{ name: 'bad', bucket: 'fail', link: '' }] })]),
      ...claimed(7),
      removeLabelError: 'HTTP 500 nope',
    }, { MQ_STALE_AFTER_MINUTES: '0' }),
    /could not remove label/,
  )
  check(
    run('watchdog', {
      ...world([pr(7, { checks: [{ name: 'bad', bucket: 'fail', link: '' }] })]),
      ...claimed(7),
      removeLabelError: 'HTTP 404 Not Found',
    }, { MQ_STALE_AFTER_MINUTES: '0' }),
    /failing required check/,
  )
})

test('dequeue arms auto-merge when the opted-in CI tier status succeeded', () => {
  const result = run(
    'dequeue',
    world([pr(7, { autoMergeRequest: null, ciTierState: 'success' })]),
    { MQ_CI_TIER_CONTEXT: 'CI tier' },
  )
  check(result, /enable auto-merge \(--squash\) on PR #7/)
  assert.equal(result.scenario.prs[0].autoMergeRequest.enabledBy, 'queue')
  // Job token, not GH_TOKEN (`test-token` / inputs.github_token).
  assert.equal(result.scenario.ciTierPullToken, 'gha-token')
  assert.equal(result.scenario.ciTierStatusToken, 'gha-token')
})

test('dequeue still updates the branch but does not arm auto-merge while CI tier is pending', () => {
  const result = run(
    'dequeue',
    world([pr(7, { autoMergeRequest: null, ciTierState: 'pending' })]),
    { MQ_CI_TIER_CONTEXT: 'CI tier' },
  )
  check(result, /CI tier is pending/)
  check(result, /Now watching PR #7 at sha-7-next/)
  assert.equal(result.scenario.prs[0].autoMergeRequest, null)
  assert.doesNotMatch(result.stdout, /enable auto-merge/)
})

test('dequeue does not arm auto-merge when the job token cannot read commit statuses', () => {
  const result = run(
    'dequeue',
    world([pr(7, { autoMergeRequest: null, ciTierState: 'success' })]),
    { MQ_CI_TIER_CONTEXT: 'CI tier', MQ_GITHUB_TOKEN: '' },
  )
  check(result, /could not read CI tier on PR #7/)
  check(result, /Now watching PR #7 at sha-7-next/)
  assert.equal(result.scenario.prs[0].autoMergeRequest, null)
  assert.doesNotMatch(result.stdout, /enable auto-merge/)
  assert.equal(result.scenario.ciTierStatusToken, undefined)
})

test('dequeue does not arm auto-merge when the CI tier status is missing or the lookup fails', () => {
  const missing = run(
    'dequeue',
    world([pr(7, { autoMergeRequest: null, ciTierState: null })]),
    { MQ_CI_TIER_CONTEXT: 'CI tier' },
  )
  check(missing, /CI tier is missing/)
  assert.equal(missing.scenario.prs[0].autoMergeRequest, null)

  const failed = run(
    'dequeue',
    world([pr(8, { autoMergeRequest: null, ciTierError: 'status api down' })]),
    { MQ_CI_TIER_CONTEXT: 'CI tier' },
  )
  check(failed, /could not read CI tier on PR #8/)
  assert.equal(failed.scenario.prs[0].autoMergeRequest, null)
})

test('auto-merge failure is logged and the claim continues', () => {
  check(
    run('dequeue', world([pr(7, { autoMergeRequest: null }), ]), { }),
    /Now watching/,
  )
  check(
    run('dequeue', { ...world([pr(8, { autoMergeRequest: null })]), mergeError: 'auto-merge disabled' }),
    /could not enable auto-merge/,
  )
})

test('check-completion does nothing without a resolvable claim', () => {
  check(run('check-completion', world([])), /Nothing resolvable/)
  check(
    run('check-completion', { ...world([pr(7)]), ...claimed(7, { MERGE_QUEUE_SHA: 'pending' }) }),
    /Nothing resolvable/,
  )
})

test('check-completion advances a closed PR', () => {
  check(
    run('check-completion', {
      ...world([pr(7, { state: 'CLOSED' })]),
      ...claimed(7),
    }),
    /is CLOSED/,
  )
})

test('check-completion cannot load the PR and leaves the claim', () => {
  check(
    run('check-completion', {
      ...world([pr(7, { viewError: 'gone' })]),
      ...claimed(7),
    }),
    /Could not load PR #7/,
  )
})

test('check-completion soft-requeues a draft and a missing approval', () => {
  check(
    run('check-completion', {
      ...world([pr(7, { isDraft: true })]),
      ...claimed(7),
    }),
    /converted to draft/,
  )
  check(
    run('check-completion', {
      ...world([pr(7, { reviewDecision: 'REVIEW_REQUIRED' })]),
      ...claimed(7),
    }),
    /needs an approving review/,
  )
})

test('check-completion evicts changes requested and re-syncs BEHIND', () => {
  check(
    run('check-completion', {
      ...world([pr(7, { reviewDecision: 'CHANGES_REQUESTED' })]),
      ...claimed(7),
    }),
    /requested changes/,
  )
  check(
    run('check-completion', {
      ...world([pr(7, { mergeStateStatus: 'BEHIND' })]),
      ...claimed(7),
    }),
    /Re-syncing instead of waiting/,
  )
})

test('check-completion evicts a dirty head and follows a moved SHA', () => {
  check(
    run('check-completion', {
      ...world([pr(7, { mergeStateStatus: 'DIRTY' })]),
      ...claimed(7),
    }),
    /CONFLICTING\/DIRTY/,
  )
  check(
    run('check-completion', {
      ...world([pr(7, { headRefOid: 'sha-7-live' })]),
      ...claimed(7, { MERGE_QUEUE_SHA: 'sha-7' }),
    }),
    /Head SHA for PR #7 moved/,
  )
})

test('check-completion waits when a cancelled check still has a sibling pending', () => {
  check(
    run('check-completion', {
      ...world([pr(7, {
        checks: [
          { name: 'unit', bucket: 'cancel', link: 'https://github.com/howdycom/example/actions/runs/9' },
          { name: 'e2e', bucket: 'pending', link: 'https://github.com/howdycom/example/actions/runs/8' },
        ],
      })]),
      ...claimed(7),
    }),
    /still pending/,
  )
})

test('check-completion re-runs a completed cancelled workflow', () => {
  const result = run('check-completion', {
    ...world([pr(7, {
      checks: [{ name: 'unit', bucket: 'cancel', link: 'https://github.com/howdycom/example/actions/runs/9/job/3' }],
    })]),
    ...claimed(7),
  })
  check(result, /re-run cancelled workflow run 9/)
  assert.deepEqual(result.scenario.reruns, ['9'])
})

test('check-completion leaves the claim when a cancelled check has no run id', () => {
  check(
    run('check-completion', {
      ...world([pr(7, { checks: [{ name: 'deploy-lock', bucket: 'cancel', link: 'https://example.test/status' }] })]),
      ...claimed(7),
    }),
    /no workflow run id/,
  )
})

test('check-completion ignores a cancelled run that is already restarting', () => {
  check(
    run('check-completion', {
      ...world([pr(7, {
        checks: [{ name: 'unit', bucket: 'cancel', link: 'https://github.com/howdycom/example/actions/runs/9' }],
        runs: { 9: 'in_progress' },
      })]),
      ...claimed(7),
    }),
    /already underway/,
  )
})

test('check-completion skips a run whose status cannot be read', () => {
  check(
    run('check-completion', {
      ...world([pr(7, {
        checks: [{ name: 'unit', bucket: 'cancel', link: 'https://github.com/howdycom/example/actions/runs/9' }],
        runs: { 9: 'error' },
      })]),
      ...claimed(7),
    }),
    /could not read status of run 9/,
  )
})

test('check-completion does not refresh the clock when the re-run itself fails', () => {
  const result = run('check-completion', {
    ...world([pr(7, {
      checks: [{ name: 'unit', bucket: 'cancel', link: 'https://github.com/howdycom/example/actions/runs/9' }],
    })]),
    ...claimed(7),
    rerunError: 'Resource not accessible',
  })
  check(result, /Claim clock NOT refreshed/)
  assert.equal(result.scenario.stateFile.json.MERGE_QUEUE_CLAIMED_AT, '2020-01-01T00:00:00.000Z')
})

test('check-completion evicts when cancelled re-runs are exhausted', () => {
  check(
    run('check-completion', {
      ...world([pr(7, {
        checks: [{ name: 'unit', bucket: 'cancel', link: 'https://github.com/howdycom/example/actions/runs/9' }],
      })]),
      ...claimed(7, { MERGE_QUEUE_RERUN_PR: '7', MERGE_QUEUE_RERUN_COUNT: '2' }),
    }),
    /keep ending cancelled/,
  )
})

test('a corrupted re-run counter does not disable the cap', () => {
  const result = run('check-completion', {
    ...world([pr(7, {
      checks: [{ name: 'unit', bucket: 'cancel', link: 'https://github.com/howdycom/example/actions/runs/9' }],
    })]),
    ...claimed(7, { MERGE_QUEUE_RERUN_PR: '7', MERGE_QUEUE_RERUN_COUNT: 'nope' }),
  })
  check(result, /attempt 1\/2/)
})

test('dry-run re-run still refreshes the claim clock', () => {
  check(
    run('check-completion', {
      ...world([pr(7, {
        checks: [{ name: 'unit', bucket: 'cancel', link: 'https://github.com/howdycom/example/actions/runs/9' }],
      })]),
      ...claimed(7),
    }, { MQ_DRY_RUN: 'true' }),
    /\[dry-run\] would re-run/,
  )
})

test('check-completion retries auto-merge when checks are green and records an active one', () => {
  check(
    run('check-completion', {
      ...world([pr(7, { autoMergeRequest: null })]),
      ...claimed(7),
    }),
    /Retrying enableAutoMerge/,
  )
  check(
    run('check-completion', {
      ...world([pr(7)]),
      ...claimed(7),
    }),
    /auto-merge already active/,
  )
})

test('check-completion evicts failing checks and survives a checks API error', () => {
  check(
    run('check-completion', {
      ...world([pr(7, { checks: [{ name: 'lint', bucket: 'fail', link: '' }] })]),
      ...claimed(7),
    }),
    /Required check\(s\) failed/,
  )
  check(
    run('check-completion', {
      ...world([pr(7, { checksError: 'no checks reported' })]),
      ...claimed(7),
    }),
    /Could not read required checks/,
  )
})

test('check-completion without the default token reports the permission gap', () => {
  const result = run('check-completion', {
    ...world([pr(7)]),
    ...claimed(7),
  }, { MQ_GITHUB_TOKEN: '' })
  check(result, /Could not read required checks/)
})

test('cleanup ignores an event for a different PR and refreshes on synchronize', () => {
  check(
    run('cleanup', { ...world([pr(7)]), ...claimed(7) }, { MQ_EVENT_PR_NUMBER: '8', MQ_EVENT_ACTION: 'closed' }),
    /is not the tracked in-flight PR/,
  )
  check(
    run('cleanup', { ...world([pr(7, { headRefOid: 'sha-sync' })]), ...claimed(7) }, {
      MQ_EVENT_PR_NUMBER: '7',
      MQ_EVENT_ACTION: 'synchronize',
    }),
    /Now watching PR #7 at sha-sync/,
  )
  check(
    run('cleanup', { ...world([pr(7)]), ...claimed(7) }, {
      MQ_DRY_RUN: 'true',
      MQ_EVENT_PR_NUMBER: '7',
      MQ_EVENT_ACTION: 'synchronize',
    }),
    /refreshing watched SHA/,
  )
})

test('watchdog dequeues when idle and waits out a fresh claim', () => {
  check(run('watchdog', world([])), /Queue is idle/)
  check(
    run('watchdog', {
      ...world([pr(7)]),
      ...claimed(7, { MERGE_QUEUE_CLAIMED_AT: new Date().toISOString() }),
    }),
    /under the 90m threshold/,
  )
})

test('dequeue still claims a required-fail PR when evict_on_required_fail is off', () => {
  const result = run(
    'dequeue',
    world([pr(7, { checks: [{ name: 'e2e-tests', bucket: 'fail', link: '' }] })]),
  )
  check(result, /Now watching PR #7/)
  assert.equal(result.scenario.stateFile.json.MERGE_QUEUE_PR, '7')
})

test('dequeue skips a required-fail PR when evict_on_required_fail is on and claims the next', () => {
  const result = run(
    'dequeue',
    world([
      pr(1, {
        createdAt: '2026-01-01T00:00:00Z',
        checks: [{ name: 'e2e-tests', bucket: 'fail', link: '' }],
      }),
      pr(2, { autoMergeRequest: null }),
    ]),
    { MQ_EVICT_ON_REQUIRED_FAIL: 'true' },
  )
  check(result, /Skipping PR #1 "PR 1": required check\(s\) failed \(e2e-tests\)/)
  assert.equal(result.scenario.stateFile.json.MERGE_QUEUE_PR, '2')
})

test('dequeue claims when evict_on_required_fail is on but required checks cannot be read', () => {
  const result = run(
    'dequeue',
    world([pr(7, { checks: [{ name: 'e2e-tests', bucket: 'fail', link: '' }] })]),
    { MQ_EVICT_ON_REQUIRED_FAIL: 'true', MQ_GITHUB_TOKEN: '' },
  )
  check(result, /Could not read required checks for PR #7/)
  check(result, /Now watching PR #7/)
})

test('dequeue still claims a pending required check when evict_on_required_fail is on', () => {
  const result = run(
    'dequeue',
    world([pr(7, { checks: [{ name: 'e2e', bucket: 'pending', link: '' }] })]),
    { MQ_EVICT_ON_REQUIRED_FAIL: 'true' },
  )
  check(result, /Now watching PR #7/)
})

test('watchdog evicts a fresh required-fail claim when evict_on_required_fail is on', () => {
  check(
    run(
      'watchdog',
      {
        ...world([pr(7, { checks: [{ name: 'e2e-tests', bucket: 'fail', link: '' }] })]),
        ...claimed(7, { MERGE_QUEUE_CLAIMED_AT: new Date().toISOString() }),
      },
      { MQ_EVICT_ON_REQUIRED_FAIL: 'true' },
    ),
    /Required check\(s\) failed after updating with `develop`: e2e-tests/,
  )
})

test('watchdog leaves a fresh required-fail claim seated when evict_on_required_fail is off', () => {
  check(
    run(
      'watchdog',
      {
        ...world([pr(7, { checks: [{ name: 'e2e-tests', bucket: 'fail', link: '' }] })]),
        ...claimed(7, { MERGE_QUEUE_CLAIMED_AT: new Date().toISOString() }),
      },
    ),
    /under the 90m threshold/,
  )
})

test('watchdog does not evict pending required checks early when evict_on_required_fail is on', () => {
  check(
    run(
      'watchdog',
      {
        ...world([pr(7, { checks: [{ name: 'e2e', bucket: 'pending', link: '' }] })]),
        ...claimed(7, { MERGE_QUEUE_CLAIMED_AT: new Date().toISOString() }),
      },
      { MQ_EVICT_ON_REQUIRED_FAIL: 'true' },
    ),
    /under the 90m threshold/,
  )
})

test('watchdog stays under the stale window when required-check read fails with the flag on', () => {
  check(
    run(
      'watchdog',
      {
        ...world([pr(7, { checks: [{ name: 'e2e-tests', bucket: 'fail', link: '' }] })]),
        ...claimed(7, { MERGE_QUEUE_CLAIMED_AT: new Date().toISOString() }),
      },
      { MQ_EVICT_ON_REQUIRED_FAIL: 'true', MQ_GITHUB_TOKEN: '' },
    ),
    /under the 90m threshold/,
  )
})

test('an optional failure neither skips nor evicts a PR when evict_on_required_fail is on', () => {
  const checks = [
    { name: 'e2e-tests', bucket: 'pass', link: '' },
    { name: 'preview', bucket: 'fail', link: '', required: false },
  ]
  check(run('dequeue', world([pr(7, { checks })]), FLAG_ON), /Now watching PR #7/)
  check(run('watchdog', { ...world([pr(7, { checks })]), ...recentClaim(7) }, FLAG_ON), /under the 90m threshold/)
})

test('dequeue treats a checks answer that is not a list as unreadable', () => {
  const result = run('dequeue', world([pr(7, { checksResult: { message: 'unexpected' } })]), FLAG_ON)
  check(result, /Could not read required checks for PR #7: gh pr checks did not return a list/)
  check(result, /Now watching PR #7/)
})

test('dequeue turns auto-merge off on a required-fail PR it skips', () => {
  const result = run('dequeue', world([pr(1, { checks: FAILED }), pr(2)]), FLAG_ON)
  check(result, /Skipping PR #1[\s\S]*disable auto-merge on PR #1[\s\S]*Now watching PR #2/)
  assert.equal(result.scenario.prs[0].autoMergeRequest, null)
})

test('dequeue preserves manual auto-merge on a skipped red PR only when opted in', () => {
  const manual = { enabledBy: { is_bot: false } }
  const bot = { enabledBy: { is_bot: true } }
  const enabled = { ...FLAG_ON, MQ_PRESERVE_MANUAL_AUTO_MERGE: 'true' }
  const result = run('dequeue', world([
    pr(1, { checks: FAILED, autoMergeRequest: manual }),
    pr(2, { checks: FAILED, autoMergeRequest: bot }),
    pr(3, { checks: FAILED, autoMergeRequest: {} }),
    pr(4, { labels: BLOCKED, autoMergeRequest: manual }),
    pr(5),
  ]), enabled)
  check(result, /Now watching PR #5/)
  assert.deepEqual(result.scenario.prs[0].autoMergeRequest, manual)
  assert.equal(result.scenario.prs[1].autoMergeRequest, null)
  assert.equal(result.scenario.prs[2].autoMergeRequest, null)
  assert.equal(result.scenario.prs[3].autoMergeRequest, null)

  const defaultResult = run('dequeue', world([pr(1, { checks: FAILED, autoMergeRequest: manual })]), FLAG_ON)
  assert.equal(defaultResult.scenario.prs[0].autoMergeRequest, null)
})

test('dequeue disarms a fallback PAT request even though GitHub reports a human', () => {
  const pat = { enabledBy: { is_bot: false, login: 'Queue-Owner' } }
  const human = { enabledBy: { is_bot: false, login: 'human' } }
  const missingLogin = { enabledBy: { is_bot: false } }
  const env = { ...FLAG_ON, MQ_PRESERVE_MANUAL_AUTO_MERGE: 'true', MQ_FALLBACK_PAT: 'test-fallback-pat' }
  const result = run('dequeue', world([
    pr(1, { checks: FAILED, autoMergeRequest: pat }),
    pr(2, { checks: FAILED, autoMergeRequest: human }),
    pr(3, { checks: FAILED, autoMergeRequest: missingLogin }),
  ]), env)
  assert.deepEqual(result.scenario.prs.map((item: FakePr) => item.autoMergeRequest), [null, human, missingLogin])
  assert.equal(result.calls.filter((call) => call[0] === 'api' && call[1] === 'user').length, 1)
  assert.equal(result.scenario.stateFile.json.MERGE_QUEUE_DISARM_PENDING, 'skip:3')
})

test('dequeue retries a failed fallback PAT owner lookup before deciding ownership', () => {
  const pat = { enabledBy: { is_bot: false, login: 'queue-owner' } }
  const human = { enabledBy: { is_bot: false, login: 'human' } }
  const env = { ...FLAG_ON, MQ_PRESERVE_MANUAL_AUTO_MERGE: 'true', MQ_FALLBACK_PAT: 'flaky-fallback-pat' }
  const result = run('dequeue', { ...world([
    pr(1, { checks: FAILED, autoMergeRequest: human }),
    pr(2, { checks: FAILED, autoMergeRequest: pat }),
  ]), fallbackPatLookupFailures: 2 }, env)
  assert.deepEqual(result.scenario.prs.map((item: FakePr) => item.autoMergeRequest), [human, null])
  assert.equal(result.calls.filter((call) => call[0] === 'api' && call[1] === 'user').length, 3)
  assert.equal(result.scenario.stateFile?.json.MERGE_QUEUE_DISARM_PENDING, undefined)
})

test('an unidentified fallback PAT owner keeps a human request and holds the queue', () => {
  const human = { enabledBy: { is_bot: false, login: 'human' } }
  const env = {
    ...FLAG_ON,
    MQ_PRESERVE_MANUAL_AUTO_MERGE: 'true',
    MQ_FALLBACK_PAT: 'invalid-pat',
  }
  const unresolved = run('dequeue', world([
    pr(1, { checks: FAILED, autoMergeRequest: human }),
    pr(2),
  ]), env)
  check(unresolved, /Could not identify the fallback PAT owner/)
  assert.deepEqual(unresolved.scenario.prs[0].autoMergeRequest, human)
  assert.equal(unresolved.calls.filter((call) => call[0] === 'api' && call[1] === 'user').length, 3)
  assert.equal(unresolved.scenario.stateFile.json.MERGE_QUEUE_DISARM_PENDING, 'skip:1')
  assert.equal(unresolved.scenario.stateFile.json.MERGE_QUEUE_PR, undefined)

  const blocked = run('dequeue', world([
    pr(1, { checks: FAILED, labels: BLOCKED, autoMergeRequest: human }),
  ]), env)
  assert.equal(blocked.scenario.prs[0].autoMergeRequest, null)

  const recovered = run('dequeue', unresolved.scenario, { ...env, MQ_FALLBACK_PAT: 'test-fallback-pat' })
  check(recovered, /Now watching PR #2/)
  assert.deepEqual(recovered.scenario.prs[0].autoMergeRequest, human)
  assert.equal(recovered.scenario.stateFile.json.MERGE_QUEUE_DISARM_PENDING, undefined)
})

test('a failed-check disarm retry preserves a replacement manual request', () => {
  const env = { ...FLAG_ON, MQ_PRESERVE_MANUAL_AUTO_MERGE: 'true' }
  const refused = run('dequeue', { ...world([pr(1, { checks: FAILED }), pr(2)]), ...REFUSED }, env)
  assert.equal(refused.scenario.stateFile.json.MERGE_QUEUE_DISARM_PENDING, 'skip:1')

  const manual = { enabledBy: { is_bot: false, login: 'human' } }
  const retry = { ...refused.scenario, ...ACCEPTED, prs: [
    { ...refused.scenario.prs[0], autoMergeRequest: manual },
    refused.scenario.prs[1],
  ] }
  const replaced = run('dequeue', retry, env)
  check(replaced, /Now watching PR #2/)
  assert.deepEqual(replaced.scenario.prs[0].autoMergeRequest, manual)
  assert.equal(replaced.scenario.stateFile.json.MERGE_QUEUE_DISARM_PENDING, undefined)

  const blocked = run('dequeue', { ...retry, prs: [
    { ...retry.prs[0], labels: BLOCKED },
    retry.prs[1],
  ] }, env)
  assert.equal(blocked.scenario.prs[0].autoMergeRequest, null)
})

test('dequeue leaves a skipped required-fail PR alone when auto-merge is already off', () => {
  const result = run('dequeue', world([pr(1, { checks: FAILED, autoMergeRequest: null })]), FLAG_ON)
  check(result, /Skipping PR #1/)
  assert.doesNotMatch(result.stdout, /disable auto-merge/)
})

test('dequeue claims no peer until a refused disable is settled, even a new one with priority', () => {
  const refused = run('dequeue', { ...world([pr(1, { checks: FAILED }), pr(2)]), ...REFUSED }, FLAG_ON)
  check(refused, /Auto-merge could not be turned off on #1. Not claiming another PR/)
  assert.equal(refused.scenario.stateFile.json.MERGE_QUEUE_DISARM_PENDING, '1')
  assert.equal(refused.scenario.stateFile.json.MERGE_QUEUE_PR, undefined)

  // PR 3 sorts ahead of PR 1, so the walk alone would claim it first.
  const urgent = pr(3, { labels: [{ name: 'ready to merge' }, { name: 'bug' }] })
  const joined = { ...refused.scenario, prs: [...refused.scenario.prs, urgent], ready: [1, 2, 3] }
  const stillRefused = run('dequeue', joined, FLAG_ON)
  check(stillRefused, /Auto-merge could not be turned off on #1. Not claiming another PR/)
  assert.equal(stillRefused.scenario.stateFile.json.MERGE_QUEUE_PR, undefined)

  const accepted = run('dequeue', { ...joined, ...ACCEPTED }, FLAG_ON)
  check(accepted, /Now watching PR #3/)
  assert.equal(accepted.scenario.prs[0].autoMergeRequest, null)
  assert.equal(accepted.scenario.stateFile.json.MERGE_QUEUE_DISARM_PENDING, undefined)
})

test('dequeue drops a pending disable once that PR is no longer open', () => {
  // GitHub keeps autoMergeRequest on a merged PR and rejects the disable.
  const merged = world([pr(1, { state: 'MERGED' }), pr(2)], { ready: [2] })
  const state = { stateBranch: true, stateFile: { sha: 'blob-0', json: { MERGE_QUEUE_DISARM_PENDING: '1' } } }
  const result = run('dequeue', { ...merged, ...state, ...REFUSED })
  check(result, /Now watching PR #2/)
  assert.equal(result.scenario.stateFile.json.MERGE_QUEUE_DISARM_PENDING, undefined)
})

test('dequeue finds a green PR behind more than one page of required-fail PRs', () => {
  const redCount = 100
  const createdAt = '2026-01-01T00:00:00Z'
  const red = Array.from({ length: redCount }, (_, index) => pr(index + 1, { createdAt, checks: FAILED, autoMergeRequest: null }))
  const result = run('dequeue', world([...red, pr(redCount + 1, { createdAt })]), FLAG_ON)
  check(result, /Now watching PR #101/)
})

test('watchdog does not judge a claim it re-synced in the same pass', () => {
  // The fake head keeps its old failing check, like a lagging read would.
  const result = run('watchdog', { ...world([pr(7, { mergeStateStatus: 'BEHIND', checks: FAILED })]), ...recentClaim(7) }, FLAG_ON)
  check(result, /Re-running update-branch[\s\S]*under the 90m threshold/)
  assert.equal(result.scenario.stateFile.json.MERGE_QUEUE_PR, '7')
})

test('a dry-run watchdog does not report an eviction after a re-sync it only logged', () => {
  const result = run(
    'watchdog',
    { ...world([pr(7, { mergeStateStatus: 'BEHIND', checks: FAILED })]), ...recentClaim(7) },
    { ...FLAG_ON, MQ_DRY_RUN: 'true' },
  )
  check(result, /Re-running update-branch/)
  assert.doesNotMatch(result.stdout, /Evicting/)
})

test('watchdog does not judge the replacement it claimed in the same pass', () => {
  const result = run('watchdog', { ...world([pr(1, { state: 'MERGED' }), pr(2)], { ready: [2] }), ...recentClaim(1) }, FLAG_ON)
  check(result, /In-flight PR #1 is MERGED[\s\S]*Now watching PR #2/)
  // One read, by dequeue before the claim. None after the branch update.
  const reads = result.calls.filter((call) => call[0] === 'pr' && call[1] === 'checks')
  assert.deepEqual(reads.map((call) => call[2]), ['2'])
})

test('watchdog waits a tick when a push moved the head since the last pass', () => {
  const pushed = { ...world([pr(7, { headRefOid: 'sha-pushed', checks: FAILED })]), ...recentClaim(7) }
  const first = run('watchdog', pushed, FLAG_ON)
  check(first, /Refreshing MERGE_QUEUE_SHA for PR #7[\s\S]*under the 90m threshold/)
  // The next tick tracks the pushed head, so its own failures count.
  check(run('watchdog', first.scenario, FLAG_ON), /Evicting PR #7/)
})

test('watchdog keeps a claim whose head moves while its checks are read', () => {
  const result = run(
    'watchdog',
    { ...world([pr(7, { checks: FAILED, headAfterChecks: 'sha-pushed' })]), ...recentClaim(7) },
    FLAG_ON,
  )
  check(result, /under the 90m threshold/)
  assert.equal(result.scenario.stateFile.json.MERGE_QUEUE_PR, '7')
})

test('watchdog keeps a required-fail claim when it cannot confirm the head', () => {
  // maintainInFlight reads the PR twice; the third read is the head check.
  const result = run('watchdog', { ...world([pr(7, { checks: FAILED, viewErrorAfter: 2 })]), ...recentClaim(7) }, FLAG_ON)
  check(result, /Could not read the head of PR #7: later view failed[\s\S]*under the 90m threshold/)
})

const CANCELLED = [{ name: 'unit', bucket: 'cancel', link: 'https://github.com/howdycom/example/actions/runs/9' }]
const SPENT_RERUNS = { MERGE_QUEUE_RERUN_PR: '7', MERGE_QUEUE_RERUN_COUNT: '2' }

for (const [path, command, checks, claim, env] of [
  ['an early watchdog eviction', 'watchdog', FAILED, recentClaim(7), FLAG_ON],
  ['a stale watchdog eviction', 'watchdog', FAILED, claimed(7), {}],
  ['a check-completion eviction', 'check-completion', FAILED, claimed(7), {}],
  ['an eviction past the re-run cap', 'check-completion', CANCELLED, claimed(7, SPENT_RERUNS), {}],
  ['an eviction with nothing failing', 'watchdog', [], claimed(7), {}],
] as const) {
  test(`${path} keeps the claim until auto-merge is off`, () => {
    const refused = run(command, { ...world([pr(7, { checks: [...checks] })]), ...claim, ...REFUSED }, env)
    check(refused, /Not evicting PR #7 yet: its auto-merge could not be turned off/)
    assert.doesNotMatch(refused.stdout, /Evicting/)
    assert.equal(refused.scenario.stateFile.json.MERGE_QUEUE_PR, '7')
    assert.deepEqual(refused.scenario.prs[0].labels, [{ name: 'ready to merge' }])

    const accepted = run(command, { ...refused.scenario, ...ACCEPTED }, env)
    check(accepted, /Evicting PR #7/)
    assert.equal(accepted.scenario.prs[0].autoMergeRequest, null)
  })
}

const PENDING = [{ name: 'e2e-tests', bucket: 'pending', link: '' }]

for (const [path, command, original, claim] of [
  ['a soft-requeue past the stale window', 'watchdog', pr(7, { checks: PENDING }), claimed(7)],
  ['a soft-requeue for a missing approval', 'check-completion', pr(7, { reviewDecision: 'REVIEW_REQUIRED' }), claimed(7)],
  ['an eviction for a conflict', 'watchdog', pr(7, { mergeable: 'CONFLICTING' }), claimed(7)],
  ['a claim whose ready label is gone', 'watchdog', pr(7, { labels: [] }), claimed(7)],
  ['a claim whose PR cannot be read', 'watchdog', pr(7, { viewError: 'bad gateway' }), claimed(7)],
  ['a stale claim that becomes unreadable', 'watchdog', pr(7, { checks: PENDING, viewErrorAfter: 2 }), claimed(7)],
  ['an eviction of an unclaimed PR', 'dequeue', pr(7, { reviewDecision: 'CHANGES_REQUESTED' }), {}],
  ['a hold on an unclaimed PR', 'dequeue', pr(7, { labels: BLOCKED }), {}],
] as const) {
  test(`${path} claims no peer until auto-merge is off`, () => {
    const refused = run(command, { ...world([original, pr(8)]), ...claim, ...REFUSED })
    check(refused, /Auto-merge could not be turned off on #7. Not claiming another PR/)
    assert.equal(refused.scenario.stateFile.json.MERGE_QUEUE_PR, undefined)
    assert.equal(refused.scenario.stateFile.json.MERGE_QUEUE_DISARM_PENDING, '7')

    const accepted = run('watchdog', { ...refused.scenario, ready: [8], ...ACCEPTED })
    check(accepted, /Now watching PR #8/)
    assert.equal(accepted.scenario.prs[0].autoMergeRequest, null)
    assert.equal(accepted.scenario.stateFile.json.MERGE_QUEUE_DISARM_PENDING, undefined)
  })
}

test('removing the ready label from the in-flight PR turns its auto-merge off', () => {
  const unlabeled = { MQ_EVENT_PR_NUMBER: '7', MQ_EVENT_ACTION: 'unlabeled' }
  const inFlight = { ...world([pr(7, { labels: [] }), pr(8)], { ready: [8] }), ...claimed(7) }
  const refused = run('cleanup', { ...inFlight, ...REFUSED }, unlabeled)
  check(refused, /Auto-merge could not be turned off on #7. Not claiming another PR/)

  const accepted = run('cleanup', inFlight, unlabeled)
  check(accepted, /Now watching PR #8/)
  assert.equal(accepted.scenario.prs[0].autoMergeRequest, null)
})

test('a claim released after a failed branch update blocks peers until auto-merge is off', () => {
  const broken = pr(7, { updateBranch: 'fail', updateError: 'boom' })
  const released = run('dequeue', { ...world([broken, pr(8)]), ...REFUSED })
  assert.equal(released.scenario.stateFile.json.MERGE_QUEUE_PR, undefined)
  assert.equal(released.scenario.stateFile.json.MERGE_QUEUE_DISARM_PENDING, '7')
  check(run('dequeue', { ...released.scenario, ready: [8] }), /Auto-merge could not be turned off on #7. Not claiming/)
  check(run('dequeue', { ...released.scenario, ready: [8], ...ACCEPTED }), /Now watching PR #8/)
})

test('a closed in-flight PR needs no disable', () => {
  const closed = { MQ_EVENT_PR_NUMBER: '7', MQ_EVENT_ACTION: 'closed' }
  const merged = { ...world([pr(7, { state: 'MERGED' }), pr(8)], { ready: [8] }), ...claimed(7) }
  const result = run('cleanup', merged, closed)
  check(result, /Now watching PR #8/)
  assert.doesNotMatch(result.stdout, /disable auto-merge/)
})

test('a refused disable is remembered before a soft-requeue clears the claim', () => {
  const { calls } = run('watchdog', { ...world([pr(7, { checks: PENDING })]), ...claimed(7), ...REFUSED })
  const disable = calls.findIndex((call) => call.includes('--disable-auto'))
  const release = calls.findIndex((call) => call.includes('DELETE'))
  assert.ok(disable !== -1 && disable < release, `disable ${disable}, release ${release}`)
})

for (const [path, change] of [
  ['the PR cannot be read', { viewError: 'bad gateway' }],
  ['a re-run leaves its checks pending', { checks: [{ name: 'e2e-tests', bucket: 'pending', link: '' }] }],
] as const) {
  test(`a claim released because ${path} blocks the next one until auto-merge is off`, () => {
    const red = { ...world([pr(7, { checks: FAILED }), pr(8)]), ...claimed(7), ...REFUSED }
    const { scenario } = run('watchdog', red)
    const [original, peer] = scenario.prs
    const released = run('watchdog', { ...scenario, prs: [{ ...original, ...change }, peer] })
    check(released, /Auto-merge could not be turned off on #7. Not claiming another PR/)
    assert.equal(released.scenario.stateFile.json.MERGE_QUEUE_PR, undefined)
    assert.equal(released.scenario.stateFile.json.MERGE_QUEUE_DISARM_PENDING, '7')

    const readable = { ...released.scenario.prs[0], viewError: undefined }
    const accepted = run('watchdog', { ...released.scenario, prs: [readable, peer], ready: [8], ...ACCEPTED })
    check(accepted, /Now watching PR #8/)
    assert.equal(accepted.scenario.prs[0].autoMergeRequest, null)
  })
}

test('watchdog evicts a required-fail claim once it reads that auto-merge was already off', () => {
  // gh errors on --disable-auto when there is nothing to disable.
  const red = world([pr(7, { checks: FAILED, autoMergeRequest: null })], { mergeError: "Can't disable auto-merge for this pull request" })
  const result = run('watchdog', { ...red, ...recentClaim(7) }, FLAG_ON)
  check(result, /Evicting PR #7/)
  const disable = result.calls.findIndex((call) => call.includes('--disable-auto'))
  const read = result.calls.findIndex((call) => call.includes('state,autoMergeRequest'))
  const unlabel = result.calls.findIndex((call) => call.includes('DELETE'))
  assert.ok(disable !== -1 && disable < read && read < unlabel, `disable ${disable}, read ${read}, unlabel ${unlabel}`)
})

test('watchdog keeps a required-fail claim when it cannot read auto-merge', () => {
  // Two reads by maintainInFlight, one by the head check; the fourth fails.
  const red = world([pr(7, { checks: FAILED, viewErrorAfter: 3 })], { mergeError: 'gh exploded' })
  const result = run('watchdog', { ...red, ...recentClaim(7) }, FLAG_ON)
  check(result, /Could not read auto-merge on PR #7: later view failed[\s\S]*Keeping the claim/)
  assert.equal(result.scenario.stateFile.json.MERGE_QUEUE_PR, '7')
})

test('watchdog keeps a blocked required-fail claim until auto-merge is off', () => {
  const result = run(
    'watchdog',
    { ...world([pr(7, { labels: BLOCKED, checks: FAILED })]), ...recentClaim(7), mergeError: 'gh exploded' },
    FLAG_ON,
  )
  check(result, /Keeping the claim so the next pass retries/)
  assert.doesNotMatch(result.stdout, /Evicting/)
  assert.equal(result.scenario.stateFile.json.MERGE_QUEUE_PR, '7')
  assert.deepEqual(result.scenario.prs[0].labels, BLOCKED)
})

test('dequeue stays idle when every PR has a failed required check and the flag is on', () => {
  const result = run(
    'dequeue',
    world([pr(7, { checks: [{ name: 'e2e-tests', bucket: 'fail', link: '' }] })]),
    { MQ_EVICT_ON_REQUIRED_FAIL: 'true' },
  )
  check(result, /No eligible PRs/)
  // Nothing was claimed, so no queue state was ever written.
  assert.equal(result.scenario.stateFile, undefined)
})

test('watchdog evicts a stale claim with failing checks', () => {
  check(
    run('watchdog', {
      ...world([pr(7, { checks: [{ name: 'lint', bucket: 'fail', link: '' }] })]),
      ...claimed(7),
    }, { MQ_STALE_AFTER_MINUTES: '0' }),
    /failing required check/,
  )
})

test('watchdog soft-requeues stale pending checks and re-runs a settled cancel', () => {
  check(
    run('watchdog', {
      ...world([pr(7, { checks: [{ name: 'e2e', bucket: 'pending', link: '' }] })]),
      ...claimed(7),
    }, { MQ_STALE_AFTER_MINUTES: '0' }),
    /Soft-requeueing/,
  )
  check(
    run('watchdog', {
      ...world([pr(7, {
        checks: [{ name: 'unit', bucket: 'cancel', link: 'https://github.com/howdycom/example/actions/runs/9' }],
      })]),
      ...claimed(7),
    }, { MQ_STALE_AFTER_MINUTES: '0' }),
    /bounded re-run/,
  )
})

test('watchdog clears a stale claim it cannot load or that is no longer open', () => {
  check(
    run('watchdog', {
      ...world([pr(7, { viewErrorAfter: 2 })]),
      ...claimed(7),
    }, { MQ_STALE_AFTER_MINUTES: '0' }),
    /Evicting claim/,
  )
  check(
    run('watchdog', {
      ...world([pr(7, { state: 'MERGED' })]),
      ...claimed(7),
    }, { MQ_STALE_AFTER_MINUTES: '0' }),
    /is MERGED/,
  )
})

test('an unexpected label failure rejects the run', () => {
  const result = run('dequeue', { ...world([pr(7)]), labelAddFails: true })
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /label add failed/)
})

test('watchdog advances a claim that closes after it was confirmed in flight', () => {
  check(
    run('watchdog', {
      ...world([pr(7, { closeAfterViews: 3 })]),
      ...claimed(7),
    }, { MQ_STALE_AFTER_MINUTES: '0' }),
    /is CLOSED/,
  )
})

test('watchdog names a missing review decision when a stale claim has no checks', () => {
  check(
    run('watchdog', {
      ...world([pr(7, { reviewDecision: undefined, checks: [] })]),
      ...claimed(7),
    }, { MQ_STALE_AFTER_MINUTES: '0' }),
    /reviewDecision=none/,
  )
})

test('watchdog evicts a stale green claim and survives a checks read error', () => {
  check(
    run('watchdog', {
      ...world([pr(7)]),
      ...claimed(7),
    }, { MQ_STALE_AFTER_MINUTES: '0' }),
    /no resolution/,
  )
  check(
    run('watchdog', {
      ...world([pr(7, { checksError: 'unavailable' })]),
      ...claimed(7),
    }, { MQ_STALE_AFTER_MINUTES: '0' }),
    /Could not read required checks for stale/,
  )
})

test('older gh without slurp still reads the ready-label timeline', () => {
  check(run('dequeue', { ...world([pr(7)]), slurp: false }), /Now watching/)
})

test('gh help failure falls back to explicit pagination', () => {
  check(run('dequeue', { ...world([pr(7)]), helpThrows: true, slurp: false }), /Now watching/)
})

test('dequeue stops at the recursion ceiling', () => {
  check(
    run('dequeue', {
      ...world([pr(7, { reviewDecision: 'CHANGES_REQUESTED' })]),
      ...claimed(7),
    }, { MQ_MAX_DEQUEUE_RECURSION_DEPTH: '0' }),
    /max recursion depth/,
  )
})

test('timeline with no ready label falls back to createdAt', () => {
  check(
    run('dequeue', world([pr(7, { timeline: [{ event: 'commented' }] })])),
    /ready since 2026-01-07/,
  )
})

// Twice execFileSync's 1 MiB default. A long, comment-heavy PR returned a
// ~1.1 MB first timeline page in production, and every dequeue pass died
// with `spawnSync gh ENOBUFS` while that PR carried the ready label.
const OVERSIZE_TIMELINE_BYTES = 2 * 1024 * 1024

test('dequeue reads a timeline page larger than the default child-process buffer', () => {
  check(
    run('dequeue', world([pr(7, { timelinePadBytes: OVERSIZE_TIMELINE_BYTES })])),
    /ready since 2026-01-02T00:00:00Z/,
  )
})



test('dequeue skips a block-labeled PR, disables its auto-merge, and claims the next', () => {
  const result = run('dequeue', world([
    pr(1, { labels: BLOCKED, createdAt: '2026-01-01T00:00:00Z' }),
    pr(2, { autoMergeRequest: null }),
  ]))
  check(result, /Skipping PR #1 "PR 1": labeled `dont merge`/)
  assert.equal(result.scenario.prs[0].autoMergeRequest, null)
  assert.equal(result.scenario.stateFile.json.MERGE_QUEUE_PR, '2')
})

test('dequeue leaves auto-merge alone on a block-labeled PR that has none', () => {
  const result = run('dequeue', world([pr(1, { labels: BLOCKED, autoMergeRequest: null })]))
  check(result, /labeled `dont merge`/)
  assert.doesNotMatch(result.stdout, /disable auto-merge/)
})

test('block_labels input replaces the default list', () => {
  const result = run('dequeue', world([pr(1, { labels: BLOCKED })]), { MQ_BLOCK_LABELS: 'hold' })
  check(result)
  assert.equal(result.scenario.stateFile.json.MERGE_QUEUE_PR, '1')
})

test('in-flight PR that gains a block label is released with auto-merge disabled', () => {
  const result = run('dequeue', {
    ...world([pr(7, { labels: [...BLOCKED, { name: 'merge-queue: processing' }] })]),
    ...claimed(7),
  })
  check(result, /In-flight PR #7 is labeled `dont merge`/)
  assert.equal(result.scenario.prs[0].autoMergeRequest, null)
  assert.equal(result.scenario.stateFile.json.MERGE_QUEUE_PR, undefined)
  assert.deepEqual(result.scenario.prs[0].labels, BLOCKED)
})

test('check-completion releases a block-labeled in-flight PR', () => {
  const result = run('check-completion', {
    ...world([pr(7, { labels: BLOCKED })]),
    ...claimed(7),
  })
  check(result, /In-flight PR #7 is labeled `dont merge`/)
  assert.equal(result.scenario.prs[0].autoMergeRequest, null)
  assert.equal(result.scenario.stateFile.json.MERGE_QUEUE_PR, undefined)
})

test('a failed auto-merge disable is logged and the queue stays green', () => {
  check(
    run('dequeue', {
      ...world([pr(7, { labels: BLOCKED })]),
      ...claimed(7),
      mergeError: 'gh exploded',
    }),
    /Warning: could not disable auto-merge on PR #7: gh exploded/,
  )
})

test('dry-run only logs the auto-merge disable', () => {
  const result = run('dequeue', world([pr(1, { labels: BLOCKED })]), { MQ_DRY_RUN: 'true' })
  check(result, /\[dry-run\] would disable auto-merge on PR #1/)
  assert.equal(result.scenario.prs[0].autoMergeRequest.enabledBy, 'queue')
})

function disableCalls(result: RunResult): string[] {
  return [...result.stdout.matchAll(/disable auto-merge on PR #(\d+)/g)].map((match) => match[1])
}

test('a soft-requeued PR has its auto-merge turned off', () => {
  const result = run('dequeue', {
    ...world([pr(7, { reviewDecision: 'REVIEW_REQUIRED' })]),
    ...claimed(7),
  })
  check(result, /needs an approving review/)
  assert.equal(result.scenario.prs[0].autoMergeRequest, null)
  assert.equal(result.scenario.stateFile.json.MERGE_QUEUE_PR, undefined)
})

test('an evicted PR has its auto-merge turned off', () => {
  const result = run('dequeue', {
    ...world([pr(7, { reviewDecision: 'CHANGES_REQUESTED' })]),
    ...claimed(7),
  })
  check(result, /Evicting PR #7/)
  assert.equal(result.scenario.prs[0].autoMergeRequest, null)
})

test('a soft-requeued PR gets auto-merge back when it is claimed again', () => {
  // Pass 1: the watchdog soft-requeues stale #7; nothing else is ready.
  const first = run('watchdog', {
    ...world([pr(7, { checks: [{ name: 'slow', bucket: 'pending', link: '' }] })]),
    ...claimed(7),
  }, { MQ_STALE_AFTER_MINUTES: '0' })
  check(first, /Soft-requeueing/)
  assert.equal(first.scenario.prs[0].autoMergeRequest, null)
  // Pass 2: the next dequeue re-claims it and re-arms auto-merge.
  const second = run('dequeue', first.scenario)
  check(second, /Now watching PR #7/)
  assert.equal(second.scenario.stateFile.json.MERGE_QUEUE_PR, '7')
  assert.equal(second.scenario.prs[0].autoMergeRequest.enabledBy, 'queue')
})

test('synchronize on a block-labeled in-flight PR releases it instead of re-arming', () => {
  const result = run('cleanup', {
    ...world([pr(7, { labels: [...BLOCKED, { name: 'merge-queue: processing' }], headRefOid: 'sha-sync' }), pr(8)]),
    ...claimed(7),
  }, { MQ_EVENT_PR_NUMBER: '7', MQ_EVENT_ACTION: 'synchronize' })
  check(result, /In-flight PR #7 is labeled `dont merge`. Releasing the claim/)
  assert.doesNotMatch(result.stdout, /Now watching PR #7/)
  assert.doesNotMatch(result.stdout, /enable auto-merge \(--squash\) on PR #7/)
  assert.equal(result.scenario.prs[0].autoMergeRequest, null)
  assert.deepEqual(result.scenario.prs[0].labels, BLOCKED)
  // The queue advanced to the next ready PR.
  assert.equal(result.scenario.stateFile.json.MERGE_QUEUE_PR, '8')
})

test('dequeue disables auto-merge on blocked PRs queued behind the claimed one', () => {
  const result = run('dequeue', world([
    pr(1, { labels: BLOCKED }),
    pr(2, { autoMergeRequest: null }),
    pr(3, { labels: BLOCKED }),
    pr(4, { labels: BLOCKED, autoMergeRequest: null }),
    pr(5, { labels: BLOCKED }),
  ]))
  check(result, /Now watching PR #2/)
  assert.equal(result.scenario.stateFile.json.MERGE_QUEUE_PR, '2')
  // One disable per armed blocked PR, none for the unarmed #4.
  assert.deepEqual(disableCalls(result), ['1', '3', '5'])
  for (const index of [0, 2, 3, 4]) assert.equal(result.scenario.prs[index].autoMergeRequest, null)
  assert.equal(result.scenario.prs[1].autoMergeRequest.enabledBy, 'queue')
})

test('a normal claimed PR still gets auto-merge with blocked PRs in the queue', () => {
  const result = run('dequeue', world([
    pr(1, { autoMergeRequest: null }),
    pr(2, { labels: BLOCKED }),
  ]))
  check(result, /enable auto-merge \(--squash\) on PR #1/)
  assert.equal(result.scenario.prs[0].autoMergeRequest.enabledBy, 'queue')
  assert.deepEqual(disableCalls(result), ['2'])
})

test('a blocked in-flight PR keeps its claim when auto-merge cannot be disabled', () => {
  const result = run('dequeue', {
    ...world([pr(7, { labels: BLOCKED }), pr(8)]),
    ...claimed(7),
    mergeError: 'gh exploded',
  })
  check(result, /Keeping the claim so the next pass retries/)
  assert.equal(result.scenario.stateFile.json.MERGE_QUEUE_PR, '7')
  assert.match(result.scenario.prs[0].labels.map((label: { name: string }) => label.name).join(','), /dont merge/)
  assert.doesNotMatch(result.stdout, /Paused by the merge queue/)
})

test('a blocked in-flight PR with no auto-merge is released without a disable call', () => {
  const result = run('check-completion', {
    ...world([pr(7, { labels: BLOCKED, autoMergeRequest: null })]),
    ...claimed(7),
    mergeError: 'gh exploded',
  })
  check(result, /In-flight PR #7 is labeled `dont merge`. Releasing the claim/)
  assert.deepEqual(disableCalls(result), [])
  assert.equal(result.scenario.stateFile.json.MERGE_QUEUE_PR, undefined)
})
