import { describe, it, expect } from 'vite-plus/test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, relative, sep } from 'node:path';

/**
 * go-to-k/cdkd#8837: once the per-resource deadline (`--resource-timeout`)
 * fires, the provisioning code it wraps keeps running, so every loop that
 * re-sends an AWS call or polls after a wait must stop there. The stops are
 * shared: `deadlineSleep` (`src/deployment/resource-deadline.ts`) for a sleep,
 * `deadlineWaiterConfig(...)` for an SDK waiter (its guarded `send` and the
 * deadline's abort signal), `stopAtResourceDeadline: true` for a `withRetry`,
 * and `throwIfDeadlineExpired()` in a retry loop that re-sends a write (a read
 * or wait since its sleep may have crossed the deadline). A cleanup that must
 * finish runs under `continueAfterDeadline`; every failed create's cleanup
 * (a file calling `retractCreatedResource`) is one.
 *
 * This fences the POPULATION over `src/provisioning/**`, `src/deployment/**`
 * and `src/utils/**`: a raw `setTimeout` / `setInterval`, an SDK waiter
 * without the config, a `withRetry` without the literal opt-in, a retry loop
 * re-sending a write without the check, or a failed-create cleanup file with
 * no keep-going wrap reds this test with the file named, unless the file is
 * listed below with a count and a reason.
 * Behaviour is fenced by `deadline-sleep-8837.test.ts` and
 * `tests/unit/provisioning/deadline-loops-8837.test.ts`.
 *
 * Call-shaped needles with a comment-line exclusion (a line whose first
 * non-blank characters are `*`, `/*` or `//`), as in
 * `tests/unit/cli/readline-prompt-population.test.ts`.
 */

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..', '..', '..');
const roots = ['src/provisioning', 'src/deployment', 'src/utils'];

function sourceFiles(): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (name.endsWith('.ts') && !name.endsWith('.d.ts')) out.push(path);
    }
  };
  for (const root of roots) walk(join(repoRoot, root));
  return out.sort();
}

const rel = (path: string): string => relative(repoRoot, path).split(sep).join('/');

function isCommentLine(text: string, index: number): boolean {
  const start = text.lastIndexOf('\n', index - 1) + 1;
  const lead = text.slice(start, index).trimStart();
  return lead.startsWith('*') || lead.startsWith('//') || lead.startsWith('/*');
}

/** The balanced `(...)` argument list starting at `open` (the index of `(`). */
function argumentText(text: string, open: number): string {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    const c = text[i];
    if (c === '(') depth++;
    else if (c === ')') {
      depth--;
      if (depth === 0) return text.slice(open, i + 1);
    }
  }
  return text.slice(open);
}

function count(re: RegExp, pick?: (args: string) => boolean): Map<string, number> {
  const found = new Map<string, number>();
  for (const file of sourceFiles()) {
    const text = readFileSync(file, 'utf8');
    for (const m of text.matchAll(re)) {
      if (isCommentLine(text, m.index)) continue;
      if (pick && !pick(argumentText(text, m.index + m[0].length - 1))) continue;
      found.set(rel(file), (found.get(rel(file)) ?? 0) + 1);
    }
  }
  return found;
}

/** Raw timers that are not a wait before the next AWS call, by file. */
const RAW_TIMERS: Record<string, { count: number; reason: string }> = {
  'src/deployment/resource-deadline.ts': {
    count: 5,
    reason: 'the deadline itself: its timers and the plain sleep deadlineSleep slices',
  },
  'src/deployment/retry.ts': {
    count: 1,
    reason: "withRetry's default sleep; stopAtResourceDeadline slices it",
  },
  'src/deployment/guard-read-retry.ts': {
    count: 1,
    reason: 'the backoff of a withRetry that opts into stopAtResourceDeadline',
  },
  'src/deployment/unsettled-convergence.ts': {
    count: 1,
    reason: 'a timer raced against a running call; rollback only (outside deadlines)',
  },
  'src/deployment/journaled-holder.ts': {
    count: 1,
    reason: 'a timer raced against a running read; sends nothing',
  },
  'src/deployment/deleted-outside-cdkd.ts': {
    count: 1,
    reason: 'a timer raced against a running read; sends nothing',
  },
  'src/deployment/deploy-engine/masking.ts': {
    count: 1,
    reason: 'a timer raced against a running read; sends nothing',
  },
  'src/deployment/intrinsic-resolver/account-drain.ts': {
    count: 1,
    reason: 'a timer raced against a running read; sends nothing',
  },
  'src/provisioning/cloud-control/companion-read-deadline.ts': {
    count: 1,
    reason: 'a timer raced against a running read; sends nothing',
  },
  'src/provisioning/cloud-control/delete-companions.ts': {
    count: 1,
    reason: 'a timer raced against a running read; sends nothing',
  },
  'src/provisioning/providers/s3-bucket/adopt.ts': {
    count: 1,
    reason: 'a timer raced against a running read; sends nothing',
  },
  'src/provisioning/providers/firehose/core.ts': {
    count: 1,
    reason: "an abort timer on the provider's own request",
  },
  'src/provisioning/deferred-readiness.ts': {
    count: 1,
    reason: 'abortableSleep: deferred readiness runs under its own deadline signal',
  },
  'src/deployment/deferred-readiness-run.ts': {
    count: 1,
    reason: 'a Ctrl-C poller, not a wait before a send',
  },
  'src/provisioning/lambda-pending-functions.ts': {
    count: 1,
    reason: 'a Ctrl-C poller, not a wait before a send',
  },
  'src/provisioning/providers/custom-resource/dispatch.ts': {
    count: 1,
    reason: 'a Ctrl-C poller, not a wait before a send',
  },
  'src/provisioning/providers/elbv2/core.ts': {
    count: 1,
    reason: 'a Ctrl-C poller, not a wait before a send',
  },
  'src/provisioning/describe-type.ts': {
    count: 2,
    reason: 'process-wide shared schema reads other resources await',
  },
  'src/deployment/noecho-mac-key.ts': {
    count: 1,
    reason: 'the run-level NoEcho MAC key set-up other resources share',
  },
  'src/deployment/noecho-mac-key-notice.ts': {
    count: 2,
    reason: 'the run-level NoEcho MAC key set-up other resources share',
  },
  'src/deployment/noecho-value-macs.ts': {
    count: 2,
    reason: 'the run-level NoEcho MAC key set-up other resources share',
  },
  'src/deployment/generated-name-guard.ts': {
    count: 2,
    reason: "the guard's group-commit window, settled before the lock is released",
  },
  'src/deployment/generated-name-guard/types.ts': {
    count: 1,
    reason: "the guard's group-commit window, settled before the lock is released",
  },
  'src/deployment/deploy-engine/signal-receiver.ts': {
    count: 3,
    reason: "the signal receiver stack's cleanup",
  },
  'src/deployment/deploy-engine/execute/cleanup-removals.ts': {
    count: 2,
    reason: 'the post-success cleanup pass, outside any resource deadline',
  },
  'src/deployment/deploy-engine/execute/force-quit-flush.ts': {
    count: 1,
    reason: 'the force-quit flush, outside any resource deadline',
  },
  'src/deployment/rollback-executor/orphan-identity.ts': {
    count: 1,
    reason: 'rollback, outside any resource deadline',
  },
  'src/deployment/rollback-executor/plan/failed-ops.ts': {
    count: 1,
    reason: 'rollback, outside any resource deadline',
  },
  'src/deployment/rollback-executor/replaced-survivor.ts': {
    count: 4,
    reason: 'rollback, outside any resource deadline',
  },
  'src/deployment/rollback-executor/replay-noecho.ts': {
    count: 1,
    reason: 'rollback, outside any resource deadline',
  },
  'src/utils/apigateway-pacing.ts': {
    count: 1,
    reason:
      'the API Gateway rate pacing of a call its caller already sent (one token interval); the loops around those calls stop',
  },
  'src/utils/live-renderer.ts': {
    count: 1,
    reason: 'the progress display redraw; sends nothing',
  },
};

/**
 * Waiters joining a caller's own signal as `deadlineWaiterConfig`'s second
 * argument, by file: the three deferred-readiness waits (the deferred run's own
 * deadline) and two Ctrl-C / circuit-breaker aborts.
 */
const WAITER_CALLER_SIGNAL: Record<string, number> = {
  // Deferred readiness.
  'src/provisioning/providers/elbv2/load-balancer.ts': 1,
  'src/provisioning/providers/ec2/nat-gateway.ts': 1,
  'src/provisioning/providers/ec2/instance-create.ts': 1,
  // The custom resource's referenced-function wait (Ctrl-C).
  'src/provisioning/providers/custom-resource/lambda-waiter.ts': 1,
  // The ECS deployment circuit breaker's verdict.
  'src/provisioning/providers/ecs/service-create.ts': 1,
};

/** Retry loops that re-send a write without the deadline check, by file. */
const UNCHECKED_WRITE_LOOPS: Record<string, { count: number; reason: string }> = {
  'src/provisioning/providers/custom-resource/recycle.ts': {
    count: 1,
    reason: "the recycle's restore, which runs on past the deadline",
  },
  'src/provisioning/providers/lambda-function/create.ts': {
    count: 1,
    reason: "a failed create's function delete, which runs on past the deadline",
  },
};

/** Files calling `retractCreatedResource` with no keep-going wrap of their own. */
const RETRACT_WITHOUT_KEEP_GOING: Record<string, string> = {
  'src/provisioning/created-resource-sink.ts': 'defines it',
  'src/provisioning/providers/rds-dbproxy-targetgroup-provider.ts':
    'retireRegistrationAfterFailedCreate, whose every caller (rds-dbproxy-targetgroup/create.ts) wraps it',
};

/** `withRetry` calls that do not stop at the deadline, by file. */
const UNSTOPPED_WITH_RETRY: Record<string, { count: number; reason: string }> = {
  'src/deployment/deploy-engine.ts': {
    count: 1,
    reason: "the engine's own withRetry, which passes stopAtResourceDeadline itself",
  },
  'src/deployment/deploy-engine/engine-deps.ts': {
    count: 2,
    reason: "forwards to the engine's withRetry",
  },
  'src/deployment/deploy-engine/create.ts': { count: 2, reason: "the engine's withRetry" },
  'src/deployment/deploy-engine/delete.ts': { count: 1, reason: "the engine's withRetry" },
  'src/deployment/deploy-engine/replacement/create-first.ts': {
    count: 1,
    reason: "the engine's withRetry",
  },
  'src/deployment/deploy-engine/replacement/delete-first.ts': {
    count: 2,
    reason: "the engine's withRetry",
  },
  'src/deployment/deploy-engine/replacement/name-change.ts': {
    count: 1,
    reason: "the engine's withRetry",
  },
  'src/deployment/deploy-engine/resume-abandoned-create.ts': {
    count: 1,
    reason: "the engine's withRetry",
  },
  'src/deployment/deploy-engine/update-in-place.ts': { count: 1, reason: "the engine's withRetry" },
  'src/deployment/deploy-engine/update-in-place/replace-fallback.ts': {
    count: 2,
    reason: "the engine's withRetry",
  },
  'src/deployment/deploy-engine/update-replace/create-first.ts': {
    count: 1,
    reason: "the engine's withRetry",
  },
  'src/deployment/deploy-engine/update-replace/recreate.ts': {
    count: 2,
    reason: "the engine's withRetry",
  },
  'src/deployment/retry.ts': { count: 1, reason: 'a doc example / wrapper inside withRetry itself' },
  'src/deployment/intrinsic-resolver/dynamic-ref-lookups.ts': {
    count: 1,
    reason: "a shared resolution cache's throttle retry other resources await",
  },
  'src/deployment/recreate-targets/probe.ts': {
    count: 2,
    reason: 'plan time, before any resource deadline',
  },
  'src/deployment/rollback-executor/replay-retry.ts': {
    count: 6,
    reason: 'rollback, outside any resource deadline',
  },
  'src/provisioning/describe-type.ts': {
    count: 1,
    reason: 'process-wide shared schema reads other resources await',
  },
  'src/provisioning/providers/ec2/igw-eip.ts': {
    count: 1,
    reason: "releases a failed create's address, which nothing else would",
  },
};

/** Cleanups that run on past the deadline (`continueAfterDeadline`), by file. */
const KEEP_GOING: Record<string, { count: number; reason: string }> = {
  'src/provisioning/cloud-control/copied-nested-tags.ts': { count: 1, reason: "a failed create's remnant delete" },
  'src/provisioning/cloud-control/create.ts': { count: 2, reason: "a failed create's remnant delete and its companions' sweep" },
  'src/provisioning/cloud-control/ec2-instance-restart.ts': { count: 1, reason: 'starts again an instance a failed update stopped' },
  'src/provisioning/providers/acm-certificate/create.ts': { count: 1, reason: "a failed create's cleanup (#2169)" },
  'src/provisioning/providers/agentcore-runtime-provider.ts': { count: 1, reason: "a failed create's cleanup (#2169)" },
  'src/provisioning/providers/apigateway/method.ts': { count: 1, reason: "a failed create's cleanup (#2169)" },
  'src/provisioning/providers/apigateway/stage.ts': { count: 1, reason: "a failed create's cleanup (#2169)" },
  'src/provisioning/providers/appsync/graphql-api.ts': { count: 1, reason: "a failed create's cleanup (#2169)" },
  'src/provisioning/providers/asg/create.ts': { count: 1, reason: "a failed create's cleanup (#2169)" },
  'src/provisioning/providers/codecommit-repository/create.ts': { count: 1, reason: "a failed create's cleanup (#2169)" },
  'src/provisioning/providers/cognito/create.ts': { count: 1, reason: "a failed create's cleanup (#2169)" },
  'src/provisioning/providers/cognito/mfa-apply.ts': { count: 1, reason: 'restores the MFA configuration a failed update changed' },
  'src/provisioning/providers/connect-instance-provider.ts': { count: 1, reason: "a failed create's cleanup (#2169)" },
  'src/provisioning/providers/custom-resource/recycle.ts': { count: 1, reason: "restores the function description the recycle's marker changed" },
  'src/provisioning/providers/custom-resource/response.ts': { count: 1, reason: 'removes the response object from the state bucket' },
  'src/provisioning/providers/deletion-protection-compensation.ts': { count: 1, reason: 'puts back the protection --remove-protection turned off' },
  'src/provisioning/providers/dynamodb-globaltable/create-commit.ts': { count: 4, reason: "a failed create's whole cleanup: replicas, scaling targets, table" },
  'src/provisioning/providers/dynamodb-globaltable/delete-replicas.ts': { count: 1, reason: "puts back a replica's deletion protection" },
  'src/provisioning/providers/dynamodb-table/create.ts': { count: 1, reason: "a failed create's cleanup (#2169)" },
  'src/provisioning/providers/ec2/igw-eip.ts': { count: 1, reason: "a failed create's cleanup (#2169)" },
  'src/provisioning/providers/ec2/instance-create.ts': { count: 2, reason: "a failed launch's terminate and its wait (a held volume)" },
  'src/provisioning/providers/ec2/security-group.ts': { count: 1, reason: "a failed create's cleanup (#2169)" },
  'src/provisioning/providers/ec2/subnet.ts': { count: 1, reason: "a failed create's cleanup (#2169)" },
  'src/provisioning/providers/ec2/vpc.ts': { count: 1, reason: "a failed create's cleanup (#2169)" },
  'src/provisioning/providers/ecs/service-create.ts': { count: 1, reason: "a failed create's cleanup (#2169)" },
  'src/provisioning/providers/efs/file-system-create.ts': { count: 1, reason: "a failed create's cleanup (#2169)" },
  'src/provisioning/providers/elbv2/listener.ts': { count: 1, reason: "a failed create's cleanup (#2169)" },
  'src/provisioning/providers/elbv2/load-balancer.ts': { count: 1, reason: "a failed create's cleanup (#2169)" },
  'src/provisioning/providers/elbv2/target-group.ts': { count: 1, reason: "a failed create's cleanup (#2169)" },
  'src/provisioning/providers/emr-cluster/create.ts': { count: 1, reason: "a failed create's cleanup (#2169)" },
  'src/provisioning/providers/emr-instance-group-config-provider.ts': { count: 1, reason: "a failed create's cleanup (#2169)" },
  'src/provisioning/providers/eventbridge-archive-provider.ts': { count: 1, reason: "a failed create's cleanup (#2169)" },
  'src/provisioning/providers/eventbridge-rule/create.ts': { count: 1, reason: "a failed create's cleanup (#2169)" },
  'src/provisioning/providers/fsx-filesystem/create.ts': { count: 1, reason: "a failed create's cleanup (#2169)" },
  'src/provisioning/providers/gamelift-game-server-group-provider.ts': { count: 1, reason: "a failed create's cleanup (#2169)" },
  'src/provisioning/providers/iam-access-key-provider.ts': { count: 3, reason: "a failed create's key delete and orphan reconcile" },
  'src/provisioning/providers/iam-instance-profile-provider.ts': { count: 1, reason: "a failed create's cleanup (#2169)" },
  'src/provisioning/providers/iam-managed-policy/create.ts': { count: 1, reason: "a failed create's cleanup (#2169)" },
  'src/provisioning/providers/iam-policy/create.ts': { count: 1, reason: "detaches a failed create's policy from the principals it reached" },
  'src/provisioning/providers/iam-role/create.ts': { count: 1, reason: "a failed create's cleanup (#2169)" },
  'src/provisioning/providers/iam-user-group/group.ts': { count: 1, reason: "a failed create's cleanup (#2169)" },
  'src/provisioning/providers/iam-user-group/user-create.ts': { count: 1, reason: "a failed create's cleanup (#2169)" },
  'src/provisioning/providers/lambda-function/create.ts': { count: 1, reason: "a failed create's function delete retry" },
  'src/provisioning/providers/lambda-web-function-revision-provider.ts': { count: 1, reason: "a failed create's cleanup (#2169)" },
  'src/provisioning/providers/logs-loggroup/create.ts': { count: 1, reason: "a failed create's cleanup (#2169)" },
  'src/provisioning/providers/pipes/create.ts': { count: 1, reason: "a failed create's cleanup (#2169)" },
  'src/provisioning/providers/rds-dbproxy-targetgroup/create.ts': { count: 4, reason: "deregisters a failed create's targets" },
  'src/provisioning/providers/rds-parameter-group-provider.ts': { count: 1, reason: "a failed create's cleanup (#2169)" },
  'src/provisioning/providers/rds/cluster-create.ts': { count: 1, reason: "a failed create's cleanup (#2169)" },
  'src/provisioning/providers/route53/hosted-zone.ts': { count: 1, reason: "a failed create's cleanup (#2169)" },
  'src/provisioning/providers/s3-bucket/create.ts': { count: 1, reason: "a failed create's cleanup (#2169)" },
  'src/provisioning/providers/servicediscovery/service.ts': { count: 1, reason: "a failed create's cleanup (#2169)" },
  'src/provisioning/providers/sns-topic/create.ts': { count: 1, reason: "a failed create's cleanup (#2169)" },
  'src/provisioning/providers/ssm-document-provider.ts': { count: 1, reason: "a failed create's cleanup (#2169)" },
};

/** `.send(new XCommand(` — the command's verb. */
const SEND_COMMAND = /\.send\(\s*new (\w+)Command/g;
const READ_VERB =
  /^(Describe|Get|List|Head|Search|Query|Scan|BatchGet|Lookup|Select|Check|Validate|Test|Detect|Estimate|Preview|Simulate|Verify|Filter|Read|Retrieve|Export|Generate\w*Url|Discover)/;

/** The `{` opening a loop's body, from the `(` of its header (or `do {`). */
function loopBodyOpen(text: string, at: number, isDo: boolean): number | undefined {
  if (isDo) return at;
  const header = argumentText(text, at);
  const after = at + header.length;
  const rest = text.slice(after).trimStart();
  return rest.startsWith('{') ? text.indexOf('{', after) : undefined;
}

/** The balanced `{...}` block starting at `open`. */
function blockText(text: string, open: number): string {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    const c = text[i];
    if (c === '{') depth++;
    else if (c === '}') {
      depth--;
      if (depth === 0) return text.slice(open, i + 1);
    }
  }
  return text.slice(open);
}

const asCounts = (table: Record<string, { count: number }>): Record<string, number> =>
  Object.fromEntries(Object.entries(table).map(([k, v]) => [k, v.count]));

describe('loops under --resource-timeout stop at the deadline (#8837)', () => {
  it('every raw setTimeout / setInterval is listed with a reason', () => {
    const found = count(/\bset(?:Timeout|Interval)\(/g);
    expect(Object.fromEntries([...found].sort())).toEqual(
      Object.fromEntries(Object.entries(asCounts(RAW_TIMERS)).sort())
    );
  });

  it('every SDK waiter goes through deadlineWaiterConfig', () => {
    const all = count(/\bwaitUntil\w+\(/g);
    const unstopped = count(/\bwaitUntil\w+\(/g, (args) => !/^\(\s*deadlineWaiterConfig\(/.test(args.replace(/\/\/[^\n]*/g, '')));
    // The scan sees waiters at all (a floor), and none lacks the config.
    expect([...all.values()].reduce((a, b) => a + b, 0)).toBeGreaterThanOrEqual(15);
    expect(Object.fromEntries(unstopped)).toEqual({});
    // A second argument (a caller's own signal) only where listed.
    const callerSignal = count(/\bdeadlineWaiterConfig\(/g, (args) =>
      /\}\s*,\s*[\w.?]+\s*\)$/.test(args)
    );
    callerSignal.delete('src/deployment/resource-deadline.ts');
    expect(Object.fromEntries([...callerSignal].sort())).toEqual(
      Object.fromEntries(Object.entries(WAITER_CALLER_SIGNAL).sort())
    );
  });

  it('every retry loop re-sending a write checks the deadline before it, or is listed', () => {
    const found = new Map<string, number>();
    let loops = 0;
    for (const file of sourceFiles()) {
      const text = readFileSync(file, 'utf8');
      for (const m of text.matchAll(/^[ \t]*(for\s*\(|while\s*\(|do\s*\{)/gm)) {
        const brace = loopBodyOpen(text, m.index + m[0].length - 1, m[1].startsWith('do'));
        if (brace === undefined) continue;
        const body = blockText(text, brace);
        const writes = [...body.matchAll(SEND_COMMAND)].filter((w) => !READ_VERB.test(w[1]));
        if (writes.length === 0) continue;
        if (!/[sS]leep\w*\(|setTimeout|waitFor\w*\(|waitUntil|\bcontinue\b|catch/.test(body))
          continue;
        loops++;
        if (body.includes('throwIfDeadlineExpired(')) continue;
        found.set(rel(file), (found.get(rel(file)) ?? 0) + 1);
      }
    }
    // The scan sees retry loops at all, per shape.
    expect(loops).toBeGreaterThanOrEqual(100);
    expect(Object.fromEntries([...found].sort())).toEqual(
      Object.fromEntries(Object.entries(asCounts(UNCHECKED_WRITE_LOOPS)).sort())
    );
  });

  it("every failed create's cleanup runs on past the deadline", () => {
    const missing: string[] = [];
    let seen = 0;
    for (const file of sourceFiles()) {
      const text = readFileSync(file, 'utf8');
      if (!/\bretractCreatedResource\(/.test(text)) continue;
      seen++;
      if (/\bcontinueAfterDeadline\(/.test(text)) continue;
      missing.push(rel(file));
    }
    expect(seen).toBeGreaterThanOrEqual(40);
    expect(missing.sort()).toEqual(Object.keys(RETRACT_WITHOUT_KEEP_GOING).sort());
  });

  it('every cleanup that runs past the deadline is listed with a reason', () => {
    const found = count(/\bcontinueAfterDeadline\(/g);
    found.delete('src/deployment/resource-deadline.ts');
    expect(Object.fromEntries([...found].sort())).toEqual(
      Object.fromEntries(Object.entries(asCounts(KEEP_GOING)).sort())
    );
  });

  it('every withRetry stops at the deadline or is listed with a reason', () => {
    const all = count(/\bwithRetry(?:<[^>(]*>)?\(/g);
    const unstopped = count(
      /\bwithRetry(?:<[^>(]*>)?\(/g,
      (args) => !/\bstopAtResourceDeadline:\s*true\b/.test(args)
    );
    expect([...all.values()].reduce((a, b) => a + b, 0)).toBeGreaterThanOrEqual(40);
    expect(Object.fromEntries([...unstopped].sort())).toEqual(
      Object.fromEntries(Object.entries(asCounts(UNSTOPPED_WITH_RETRY)).sort())
    );
  });
});
