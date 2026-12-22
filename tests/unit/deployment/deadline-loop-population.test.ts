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

/** Writes after an await with no deadline check between, by file (keep-going work outside a `continueAfterDeadline` the scan sees). */
const UNCHECKED_WRITES: Record<string, { count: number; reason: string }> = {
  'src/provisioning/providers/lambda-function/create.ts': {
    count: 1,
    reason: "a failed create's function delete, which runs on past the deadline",
  },
};

const LOOP_HEAD = /^[ \t]*(for\s*\(|while\s*\(|do\s*\{)/gm;

/** An awaited sleep or backoff. */
const CATCH_SLEEP = /await\s+(?:[\w$]+(?:\(\))?\.)*(\w*[sS]leep\w*|\w*[dD]elay|\w*[bB]ackoff\w*|wait)\(/g;

/**
 * Sleeps in a loop's catch that are neither `deadlineRetrySleep(ms, error)`
 * nor `sleepWithinDeadline` (whose caller reports its own refusal), by file.
 */
const CATCH_SLEEP_EXCEPTIONS: Record<string, { count: number; reason: string }> = {
  'src/deployment/retry.ts': { count: 1, reason: "the engine's own retry (stops through its #8836 deadline check)" },
  'src/provisioning/cloud-control/create.ts': { count: 1, reason: "a failed create's remnant delete, which runs on past the deadline" },
  'src/provisioning/providers/custom-resource/create-update.ts': { count: 1, reason: 'an interruptible sleep whose own catch rethrows the refusal at the deadline' },
  'src/provisioning/providers/custom-resource/invoke-retry.ts': { count: 1, reason: 'an interruptible sleep whose own catch rethrows the refusal at the deadline' },
  // A read poll's transient failure is no refusal: the deadline sleep's own stop is the verdict.
  'src/provisioning/providers/agentcore-runtime/wait.ts': { count: 1, reason: 'a status poll backing off a transient read failure (deadlineSleep)' },
  'src/provisioning/providers/elbv2/load-balancer.ts': { count: 1, reason: 'a status poll backing off a transient read failure (deadlineSleep)' },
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

/**
 * Cleanups that run on past the deadline (`continueAfterDeadline`), by file. The
 * write check skips everything such a wrap covers, so a count change needs a
 * review of what the new wrap holds: a forward write inside it goes unchecked.
 */
const KEEP_GOING: Record<string, { count: number; reason: string }> = {
  'src/provisioning/providers/asg/instance-refresh.ts': { count: 1, reason: "cancels this process's own instance refresh, from every caller" },
  'src/provisioning/providers/asg/update-lists.ts': { count: 1, reason: 'enables the desired metrics again once a Disable went out' },
  'src/provisioning/providers/ec2/instance-ssm.ts': { count: 1, reason: "a terminated instance's SSM association cleanup" },
  'src/provisioning/providers/ec2/subnet-attributes.ts': { count: 1, reason: 'puts back the subnet attributes this run cleared' },
  'src/provisioning/providers/iam-role/update.ts': { count: 1, reason: 'the inline policy restore after a failed re-put' },
  'src/provisioning/providers/iam-user-group/user-update.ts': { count: 1, reason: 'the inline policy restore after a failed re-put' },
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
  'src/provisioning/providers/iam-policy/update.ts': { count: 1, reason: 'puts a respelled inline policy back after its re-put failed' },
  'src/provisioning/providers/iam-role/create.ts': { count: 1, reason: "a failed create's cleanup (#2169)" },
  'src/provisioning/providers/iam-user-group/group.ts': { count: 2, reason: "a failed create's cleanup (#2169); the inline policy restore after a failed re-put" },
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
/** `new <X>Command(`: the command's verb. A command is sent where it is built or forwarded. */
const COMMAND = /\bnew (\w+)Command\(/g;
const READ_VERB =
  /^(Describe|Get|List|Head|Search|Query|Scan|BatchGet|Lookup|Select|Check|Validate|Test|Detect|Estimate|Preview|Simulate|Verify|Filter|Read|Retrieve|Export|Generate\w*Url|Discover)/;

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

/** Comments blanked to spaces (offsets kept), so their words read as nothing. */
function stripComments(text: string): string {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, ' '))
    .replace(/(^|[^:'"`\\])\/\/[^\n]*/g, (c, lead: string) => lead + ' '.repeat(c.length - lead.length));
}

/** An await that itself throws once the deadline fired. */
const STOPPING_AWAIT = /^await\s+(?:deadlineSleep|deadlineRetrySleep)\(/;

/** The statement or `{...}` block starting at `at` (up to its `;` at depth 0). */
function statementAt(text: string, at: number): string {
  const lead = text.slice(at).search(/\S/);
  if (lead < 0) return '';
  if (text[at + lead] === '{') return blockText(text, at + lead);
  let depth = 0;
  for (let i = at; i < text.length; i++) {
    const c = text[i];
    if (c === '(' || c === '{' || c === '[') depth++;
    else if (c === ')' || c === '}' || c === ']') {
      if (depth === 0) return text.slice(at, i);
      depth--;
    } else if (c === ';' && depth === 0) return text.slice(at, i + 1);
  }
  return text.slice(at);
}

/** The text of the arrow body or `{...}` block starting at `at`. */
function bodyAt(text: string, at: number): string {
  const rest = text.slice(at);
  const lead = rest.length - rest.trimStart().length;
  if (rest.trimStart().startsWith('{')) return blockText(text, at + lead);
  let depth = 0;
  for (let i = at; i < text.length; i++) {
    const c = text[i];
    if (c === '(' || c === '{' || c === '[') depth++;
    else if (c === ')' || c === '}' || c === ']') {
      if (depth === 0) return text.slice(at, i);
      depth--;
    } else if ((c === ';' || c === ',') && depth === 0) return text.slice(at, i);
  }
  return rest;
}

/** A loop's body (braced, or one unbraced statement) and where it starts. */
function loopBody(text: string, m: RegExpMatchArray & { index: number }): { open: number; body: string } | undefined {
  if (m[1].startsWith('do')) {
    const open = m.index + m[0].length - 1;
    return { open, body: blockText(text, open) };
  }
  const paren = m.index + m[0].length - 1;
  const after = paren + argumentText(text, paren).length;
  const lead = text.slice(after).search(/\S/);
  if (lead < 0 || text[after + lead] === ';') return undefined; // a do-while's tail
  const open = after + lead;
  return { open, body: statementAt(text, open) };
}

/** `[start, end)` of every `continueAfterDeadline(...)` argument list in `body`. */
function keepGoingRanges(body: string): Array<[number, number]> {
  return [...body.matchAll(/\bcontinueAfterDeadline\(/g)].map((m) => {
    const open = m.index + m[0].length - 1;
    return [open, open + argumentText(body, open).length];
  });
}

const inRanges = (at: number, ranges: Array<[number, number]>): boolean =>
  ranges.some(([a, b]) => at >= a && at < b);

interface Def {
  name: string;
  /** Offset of the name (a call there is the definition). */
  nameAt: number;
  start: number;
  body: string;
  /** A method or property arrow, reached as `<receiver>.<name>(`; a function or const as `<name>(`. */
  member: boolean;
}

/**
 * Every function a file defines with a name: `const` / `let` closures, object
 * property arrows (`name: () => ...`), functions and (object or class) methods.
 */
function definitions(text: string): Def[] {
  const defs: Def[] = [];
  const arrow = /(?:\b(?:const|let)\s+(\w+)\s*=|(?<=[{,\s])(\w+)\s*:)\s*(?:async\s*)?(?:\([^()]*\)|\w+)\s*(?::[^=;,{}()]+)?=>/g;
  for (const m of text.matchAll(arrow)) {
    const name = m[1] ?? m[2];
    const start = m.index + m[0].length;
    defs.push({ name, nameAt: m.index + m[0].indexOf(name), start, body: bodyAt(text, start), member: m[2] !== undefined });
  }
  const fn =
    /^[ \t]*(?:export\s+)?(?:default\s+)?(?:private\s+|protected\s+|public\s+|static\s+|override\s+|async\s+|function\s*\*?\s+)*(\w+)\s*(?:<[^>]*>)?\(/gm;
  for (const m of text.matchAll(fn)) {
    if (/^(if|for|while|switch|catch|return|await|new|super|function|throw|else|typeof)$/.test(m[1])) continue;
    const paren = m.index + m[0].length - 1;
    const params = argumentText(text, paren);
    const after = text.slice(paren + params.length);
    const lead = after.search(/\S/);
    let brace = -1;
    if (after[lead] === '{') brace = lead;
    else if (after[lead] === ':') {
      const k = after.search(/\{\s*\n/);
      if (k >= 0 && !/[;=]/.test(after.slice(0, k))) brace = k;
    }
    if (brace < 0) continue;
    const start = paren + params.length + brace;
    defs.push({
      name: m[1],
      nameAt: m.index + m[0].lastIndexOf(m[1]),
      start,
      body: blockText(text, start),
      member: !/\bfunction\b/.test(m[0]),
    });
  }
  return defs;
}

/** Identifiers a file assigns a write command to (`const cmd = new PutXCommand(`). */
function writeIdents(text: string, sdkCommands: Set<string>): Set<string> {
  return new Set(
    [...text.matchAll(/\b(\w+)\s*=\s*new (\w+)Command\(/g)]
      .filter((m) => !READ_VERB.test(m[2]) && sdkCommands.has(m[2]))
      .map((m) => m[1])
  );
}

const COLLECTION_METHOD = /^(delete|set|get|add|clear|has|push|pop|shift|unshift|splice)$/;

/** Whether `at` sits directly in a call's argument list (not an array or object literal). */
function insideCallArgs(body: string, at: number): boolean {
  let depth = 0;
  for (let k = at - 1; k >= 0; k--) {
    const c = body[k];
    if (c === ')' || c === ']' || c === '}') depth++;
    else if (c === '(' || c === '[' || c === '{') {
      if (depth > 0) {
        depth--;
        continue;
      }
      if (c !== '(') return false;
      const callee = /([\w$]+)\s*$/.exec(body.slice(Math.max(0, k - 40), k));
      return callee !== null && !COLLECTION_METHOD.test(callee[1]) && !/^(if|for|while|switch|catch)$/.test(callee[1]);
    }
  }
  return false;
}

/** The `<X>` of every `<X>Command` the file imports from the AWS SDK. */
function sdkCommandNames(text: string): Set<string> {
  const out = new Set<string>();
  for (const m of text.matchAll(
    /(?:import\s*(?:type\s*)?\{([^}]*)\}\s*from\s*|\{([^}]*)\}\s*=\s*await\s+import\(\s*)['"]@aws-sdk\/[^'"]+['"]/g
  ))
    for (const n of (m[1] ?? m[2]).matchAll(/\b(\w+)Command\b(?!\s+as\b)|\bas\s+(\w+)Command\b/g)) out.add(n[1] ?? n[2]);
  return out;
}

interface FileScan {
  sdkCommands: Set<string>;
  defs: Def[];
  defNames: Set<number>;
  writers: Set<string>;
  memberWriters: Set<string>;
  idents: Set<string>;
}

/** A writer whose body checks the deadline before its first await. */
function selfChecking(body: string): boolean {
  const first = body.search(/\bawait\b/);
  return (first < 0 ? body : body.slice(0, first)).includes('throwIfDeadlineExpired(');
}

/**
 * Offsets in `body` (at `base` in the file) of each write: a write command
 * built or forwarded (`new PutXCommand(`, not when assigned to a name), a
 * command variable passed on (`.send(cmd)`, `f(cmd)`), and a call of a
 * file-local writer, qualified or not. A keep-going scope's are left out.
 */
function writeOffsets(
  body: string,
  base: number,
  scan: Pick<FileScan, 'defNames' | 'writers' | 'memberWriters' | 'idents' | 'sdkCommands'>
): number[] {
  const out: number[] = [];
  for (const w of body.matchAll(COMMAND)) {
    if (READ_VERB.test(w[1]) || !scan.sdkCommands.has(w[1])) continue;
    // Sent or forwarded only as a call's argument (`.send(new X`, `f(a, new
    // X`): built into a variable or a data structure, it is sent where used.
    if (!/[(,?:]\s*$/.test(body.slice(Math.max(0, w.index - 80), w.index))) continue;
    if (!insideCallArgs(body, w.index)) continue;
    out.push(w.index);
  }
  for (const ident of scan.idents)
    for (const w of body.matchAll(new RegExp(`[(,]\\s*(${ident})\\s*[,)]`, 'g'))) out.push(w.index + w[0].indexOf(ident));
  for (const w of body.matchAll(/(?<![\w$.])((?:[\w$]+\.)*)(\w+)(?:\.call)?\(/g)) {
    if (!scan.writers.has(w[2])) continue;
    // `<receiver>.<name>(` reaches a method or property writer only, never a
    // module function (`new Other().update(` is not this file's `update`), and
    // a collection's own method (`cache.delete(`) is no writer at all.
    if (w[1] !== '' && !scan.memberWriters.has(w[2])) continue;
    if (w[1] !== '' && w[1] !== 'this.' && COLLECTION_METHOD.test(w[2])) continue;
    const at = w.index + w[1].length;
    if (scan.defNames.has(base + at)) continue;
    out.push(w.index);
  }
  const keep = keepGoingRanges(body);
  return [...new Set(out)].filter((at) => !inRanges(at, keep)).sort((a, b) => a - b);
}

function scanFile(text: string): FileScan {
  const defs = definitions(text);
  const defNames = new Set(defs.map((d) => d.nameAt));
  const sdkCommands = sdkCommandNames(text);
  const idents = writeIdents(text, sdkCommands);
  const writers = new Set<string>();
  const memberWriters = new Set<string>();
  const done = new Set<Def>();
  for (let grew = true; grew; ) {
    grew = false;
    for (const d of defs) {
      if (done.has(d) || selfChecking(d.body)) continue;
      if (writeOffsets(d.body, d.start, { defNames, writers, memberWriters, idents, sdkCommands }).length > 0) {
        done.add(d);
        writers.add(d.name);
        if (d.member) memberWriters.add(d.name);
        grew = true;
      }
    }
  }
  return { sdkCommands, defs, defNames, writers, memberWriters, idents };
}

/** `body` with the bodies of the functions defined inside it blanked. */
function ownCode(body: string, base: number, defs: Def[]): string {
  const cuts = defs
    .map((d) => [d.start - base, d.start - base + d.body.length] as const)
    .filter(([from]) => from > 0 && from < body.length)
    .sort((a, b) => a[0] - b[0]);
  if (cuts.length === 0) return body;
  let out = '';
  let at = 0;
  for (const [from, to] of cuts) {
    if (to <= at) continue;
    const start = Math.max(from, at);
    out += body.slice(at, start) + body.slice(start, Math.min(to, body.length)).replace(/[^\n]/g, ' ');
    at = Math.min(to, body.length);
  }
  return out + body.slice(at);
}

/**
 * Where the statement holding offset `at` begins: back over balanced
 * brackets to a `;`, an unmatched `{`, or a block's closing `}`.
 */
function statementStart(body: string, at: number): number {
  let depth = 0;
  for (let k = at - 1; k >= 0; k--) {
    const c = body[k];
    if (c === ')' || c === ']') depth++;
    else if (c === '(' || c === '[') depth = Math.max(0, depth - 1);
    else if (c === '}') {
      if (depth === 0 && !/^\s*[),.;:\]]/.test(body.slice(k + 1))) return k + 1;
      depth++;
    } else if (c === '{') {
      if (depth === 0) return k + 1;
      depth--;
    } else if (c === ';' && depth === 0) return k + 1;
  }
  return 0;
}

/**
 * Whether the write at `at` has a deadline check after the last await before
 * its statement: `throwIfDeadlineExpired(`, or that await being a stopping
 * sleep. With no await before it, a function's write is checked (its caller's
 * call is), a loop's needs the check anywhere before it in the body (the
 * previous round's awaits come first).
 */
function writeIsChecked(body: string, at: number, inLoop: boolean): boolean {
  let start = statementStart(body, at);
  // An `else` arm belongs to its `if`: the check before the `if` covers it.
  while (start > 0 && /^\s*else\b/.test(body.slice(start))) start = statementStart(body, start - 1);
  const prior = body.slice(0, start);
  const awaits = [...prior.matchAll(/\bawait\b/g)];
  const prev = awaits.length > 0 ? awaits[awaits.length - 1].index : -1;
  if (prev < 0 && !inLoop) return true;
  if (prev >= 0 && STOPPING_AWAIT.test(prior.slice(prev))) return true;
  return (prev < 0 ? prior : prior.slice(prev)).includes('throwIfDeadlineExpired(');
}

/** Unchecked write offsets of a file (absolute), and what the scan saw. */
function uncheckedWrites(
  text: string,
  seen?: { loops: Record<string, number>; shapes: Record<string, number> }
): number[] {
  const scan = scanFile(text);
  const keepGoing = keepGoingRanges(text);
  const callsByName = new Map<string, number[]>();
  for (const c of text.matchAll(/(?<![\w$])(\w+)(?:\.call)?\(/g)) {
    const list = callsByName.get(c[1]);
    if (list === undefined) callsByName.set(c[1], [c.index]);
    else list.push(c.index);
  }
  // A function every call of which a keep-going scope wraps runs on past the
  // deadline as a whole (transitively: called only from such a function).
  for (let grew = true; grew; ) {
    grew = false;
    for (const d of scan.defs) {
      if (inRanges(d.start, keepGoing)) continue;
      const calls = (callsByName.get(d.name) ?? []).filter((at) => at !== d.nameAt);
      if (calls.length > 0 && calls.every((at) => inRanges(at, keepGoing))) {
        keepGoing.push([d.start, d.start + d.body.length]);
        grew = true;
      }
    }
  }
  const bad = new Set<number>();
  const loopBodies: string[] = [];
  const check = (base: number, raw: string, inLoop: boolean): void => {
    if (inRanges(base, keepGoing)) return;
    const body = ownCode(raw, base, scan.defs);
    const writes = writeOffsets(body, base, scan);
    if (seen && inLoop && writes.length > 0) {
      for (const at of writes) {
        const head = body.slice(at, at + 4);
        const shape = head === 'new ' ? 'command' : scan.idents.has(body.slice(at).match(/^\w+/)?.[0] ?? '') ? 'ident' : 'helper';
        seen.shapes[shape] = (seen.shapes[shape] ?? 0) + 1;
      }
    }
    for (const at of writes) if (!writeIsChecked(body, at, inLoop)) bad.add(base + at);
  };
  for (const m of text.matchAll(LOOP_HEAD)) {
    const loop = loopBody(text, m as RegExpMatchArray & { index: number });
    if (loop === undefined) continue;
    if (seen) {
      const kind = /^\{/.test(loop.body) ? m[1][0] : `${m[1][0]}-unbraced`;
      seen.loops[kind] = (seen.loops[kind] ?? 0) + 1;
    }
    check(loop.open, loop.body, true);
    loopBodies.push(ownCode(loop.body, loop.open, scan.defs));
  }
  // A writer a loop calls runs once per round: its own writes after an await
  // in it need the check too (the round's first await may be the slow one).
  const called = new Set<string>();
  const writerDefs = scan.defs.filter((d) => scan.writers.has(d.name));
  const own = new Map(scan.defs.map((d) => [d, ownCode(d.body, d.start, scan.defs)]));
  for (let grew = true; grew; ) {
    grew = false;
    for (const d of writerDefs) {
      if (called.has(d.name) || !scan.writers.has(d.name)) continue;
      const re = d.member
        ? new RegExp(`(?<![\\w$])(?:[\\w$]+\\.)*${d.name}\\(`)
        : new RegExp(`(?<![\\w$.])${d.name}(?:\\.call)?\\(`);
      const fromLoop = loopBodies.some((b) => re.test(b));
      const fromCalled = scan.defs.some((c) => called.has(c.name) && re.test(own.get(c) ?? ''));
      if (fromLoop || fromCalled) {
        called.add(d.name);
        grew = true;
      }
    }
  }
  for (const d of writerDefs) if (called.has(d.name)) check(d.start, d.body, false);
  return [...bad].sort((a, b) => a - b);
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

  it('every write checks the deadline after the last await before it, or is listed', () => {
    const found = new Map<string, number>();
    const seen = { loops: {} as Record<string, number>, shapes: {} as Record<string, number> };
    for (const file of sourceFiles()) {
      const text = stripComments(readFileSync(file, 'utf8'));
      const bad = uncheckedWrites(text, seen);
      if (process.env['FENCE_DEBUG']) for (const at of bad) console.error('UNCHECKED', rel(file), at);
      if (bad.length > 0) found.set(rel(file), bad.length);
    }
    // The scan sees each loop kind and each write shape (floors).
    if (process.env['FENCE_DEBUG']) console.error('SEEN', JSON.stringify(seen));
    expect(seen.loops['f'] ?? 0).toBeGreaterThanOrEqual(150);
    expect(seen.loops['w'] ?? 0).toBeGreaterThanOrEqual(3);
    expect(seen.loops['d'] ?? 0).toBeGreaterThanOrEqual(1);
    expect(seen.loops['f-unbraced'] ?? 0).toBeGreaterThanOrEqual(1);
    expect(seen.shapes['command'] ?? 0).toBeGreaterThanOrEqual(150);
    expect(seen.shapes['helper'] ?? 0).toBeGreaterThanOrEqual(10);
    expect(Object.fromEntries([...found].sort())).toEqual(
      Object.fromEntries(Object.entries(asCounts(UNCHECKED_WRITES)).sort())
    );
  });

  it("every sleep in a loop's catch keeps the refusal it backs off from, or is listed", () => {
    const found = new Map<string, number>();
    let seen = 0;
    let qualified = 0;
    for (const file of sourceFiles()) {
      const text = stripComments(readFileSync(file, 'utf8'));
      const counted = new Set<number>();
      for (const m of text.matchAll(LOOP_HEAD)) {
        const loop = loopBody(text, m as RegExpMatchArray & { index: number });
        if (loop === undefined) continue;
        for (const c of loop.body.matchAll(/\bcatch\s*(?:\([^)]*\))?\s*\{/g)) {
          const open = c.index + c[0].length - 1;
          const block = blockText(loop.body, open);
          for (const sl of block.matchAll(CATCH_SLEEP)) {
            const at = loop.open + open + sl.index;
            if (counted.has(at)) continue;
            counted.add(at);
            seen++;
            if (/\.\w+\(\s*$/.test(sl[0]) && !/^await\s+this\.\w+\($/.test(sl[0])) qualified++;
            if (/^(deadlineRetrySleep|sleepWithinDeadline)$/.test(sl[1]) && !/\./.test(sl[0])) continue;
            if (process.env['FENCE_DEBUG']) console.error('CATCHSLEEP', rel(file), text.slice(0, at).split('\n').length, sl[0]);
            found.set(rel(file), (found.get(rel(file)) ?? 0) + 1);
          }
        }
      }
    }
    expect(seen).toBeGreaterThanOrEqual(35);
    // Sleeps on another object (`provider.sleep(`, `this.wait.sleep(`) are read.
    expect(qualified).toBeGreaterThanOrEqual(1);
    expect(Object.fromEntries([...found].sort())).toEqual(
      Object.fromEntries(Object.entries(asCounts(CATCH_SLEEP_EXCEPTIONS)).sort())
    );
  });

  it('the write scan reads every shape it claims (synthetic)', () => {
    const imports = "import { GetXCommand, PutXCommand } from '@aws-sdk/client-x';\n";
    const one = (code: string): number => uncheckedWrites(imports + code).length;
    const loop = (head: string, body: string): string => `async function f() {\n  ${head}\n  for (const x of xs) ${body}\n}`;
    // A command built outside the loop (hoisted), sent inside it.
    expect(one(loop('const c = new PutXCommand({});', '{ await x.send(c); }'))).toBe(1);
    // An unbraced loop.
    expect(one(loop('', 'await c.send(new PutXCommand(x));'))).toBe(1);
    // An object-property writer, called qualified.
    expect(one(`const ops = { put: (x) => c.send(new PutXCommand(x)) };\n${loop('', '{ await ops.put(x); }')}`)).toBe(1);
    // A command forwarded to another function.
    expect(one(loop('', '{ await retry(new PutXCommand(x)); }'))).toBe(1);
    // A command imported by a dynamic import.
    expect(
      uncheckedWrites("const { PutXCommand } = await import('@aws-sdk/client-x');\n" + loop('', '{ await c.send(new PutXCommand(x)); }'))
    ).toHaveLength(1);
    // Checked, and a collection method or a non-SDK `...Command` is no write.
    expect(one(loop('', '{ throwIfDeadlineExpired(); await c.send(new PutXCommand(x)); }'))).toBe(0);
    expect(one(`const put = () => c.send(new PutXCommand({}));\n${loop('', '{ cache.delete(x); new PasteableAwsCommand(x); }')}`)).toBe(0);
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
