import { describe, it, expect } from 'vite-plus/test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, relative, sep } from 'node:path';
import { CONTENDED_CASE_TIMEOUT_MS } from '../../contended-case-timeout.js';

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

const RAW_TIMERS: Record<string, { count: number; reason: string }> = {
  'src/deployment/resource-deadline.ts': {
    count: 5,
    reason: 'the deadline itself: its timers and the plain sleep deadlineSleep slices',
  },
  'src/deployment/same-id-holder.ts': {
    count: 1,
    reason: 'one bounded wait for another stack\'s write; the caller checks the deadline right after it',
  },
  'src/deployment/retry.ts': {
    count: 2,
    reason:
      "withRetry's default sleep; stopAtResourceDeadline slices it. untilStopped's interrupt poll, cleared when its wait ends",
  },
  'src/deployment/diagnosis/run.ts': {
    count: 3,
    reason: "the failure lookup's own time limit, its Ctrl-C poll and its one short sleep",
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
  'src/deployment/held-copy-gone.ts': {
    count: 2,
    reason: "a read timeout and the gap between a kept key's two gone reads; cleanup, sends nothing",
  },
  'src/deployment/deleted-outside-cdkd.ts': {
    count: 1,
    reason: 'a timer raced against a running read; sends nothing',
  },
  'src/deployment/deploy-engine/deploy-flow/destroy-unsettled.ts': {
    count: 1,
    reason: 'a timer raced against an existence read; sends nothing',
  },
  'src/deployment/deploy-engine/masking.ts': {
    count: 1,
    reason: 'a timer raced against a running read; sends nothing',
  },
  'src/deployment/intrinsic-resolver/account-drain.ts': {
    count: 1,
    reason: 'a timer raced against a running read; sends nothing',
  },
  'src/provisioning/cloud-control/create-slot.ts': {
    count: 1,
    reason: "releases a create's place in line where no deadline does; waits for and sends nothing",
  },
  'src/provisioning/lambda-policy-turn.ts': {
    count: 1,
    reason: "releases a policy change's place in line; waits for and sends nothing",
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
  'src/deployment/deploy-engine/signal-receiver.ts': {
    count: 3,
    reason: "the signal receiver stack's cleanup",
  },
  'src/deployment/deploy-engine/execute/cleanup-removals.ts': {
    count: 2,
    reason: 'the post-success cleanup pass, outside any resource deadline',
  },
  'src/deployment/deploy-engine/execute/helpers.ts': {
    count: 1,
    reason: 'runs after the deadline fired: a bounded wait for an answer already on its way',
  },
  'src/deployment/deploy-engine/execute/expiry-checkpoint.ts': {
    count: 1,
    reason: 'watches the credentials of the whole deploy, outside any resource deadline',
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
  'src/deployment/rollback-executor/recreated-copy-read.ts': {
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
  'src/deployment/deploy-engine/deploy-flow/used-assets-check.ts': {
    count: 2,
    reason: "the pre-provisioning gc-marker wait and its Ctrl-C watch, before any resource deadline starts",
  },
  'src/deployment/deploy-engine/observed-capture.ts': {
    count: 1,
    reason: 'the one wait before a missed baseline read is repeated, outside any resource deadline; sends no write',
  },
  'src/deployment/optional-resource-deadline.ts': {
    count: 1,
    reason: 'the slow-resource warning of a row with no deadline; sends nothing',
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

const WAITER_CALLER_SIGNAL: Record<string, number> = {
  'src/provisioning/providers/elbv2/load-balancer.ts': 1,
  'src/provisioning/providers/ec2/nat-gateway.ts': 1,
  'src/provisioning/providers/ec2/instance-create.ts': 1,
  'src/provisioning/providers/custom-resource/lambda-waiter.ts': 1,
  'src/provisioning/providers/ecs/service-create.ts': 1,
};

const UNCHECKED_WRITES: Record<string, { count: number; reason: string }> = {
  'src/provisioning/providers/apigatewayv2/stage.ts': {
    count: 1,
    reason: 'the resend of the route settings a drift revert just deleted',
  },
  'src/deployment/dependent-release-wait.ts': {
    count: 1,
    reason: 'the resend after deadlineRetrySleep, which ends the loop at the deadline',
  },
  'src/deployment/deploy-engine/create-over-leftover.ts': {
    count: 1,
    reason: 'the resend after sleepWithinDeadline, which ends the loop at the deadline',
  },
  'src/provisioning/cloud-control/tag-entry-removals.ts': {
    count: 2,
    reason: 'untagCanary and untagFunctions check the deadline right before each of their writes',
  },
  'src/provisioning/lambda-policy-turn.ts': {
    count: 1,
    reason: "the resend after deadlineRetrySleep, which ends the loop at the deadline; the first send may be an update's add after its remove, which must still run",
  },
  'src/deployment/retry.ts': {
    count: 1,
    reason: "withRetry's own resend; stopAtResourceDeadline is fenced by its own test below",
  },
  'src/provisioning/providers/dynamodb-globaltable/replica-limit-updates.ts': {
    count: 2,
    reason: 'the local send helper checks the deadline right before its only request',
  },
  'src/provisioning/providers/dynamodb-globaltable/replica-ops.ts': {
    count: 1,
    reason: 'the deletion-protection restore, called only under keep-going from delete-replicas.ts',
  },
  'src/provisioning/providers/ec2-vpn-gateway-route-propagation-provider.ts': {
    count: 1,
    reason: "inMemberTurn checks the deadline when the write's turn comes",
  },
  'src/provisioning/providers/elbv2-listener-certificate-provider.ts': {
    count: 1,
    reason: "inMemberTurn checks the deadline when the write's turn comes",
  },
  'src/provisioning/cloud-control/canary-remnant.ts': {
    count: 1,
    reason: "the delete of a failed create's canary, called only under keep-going from create.ts",
  },
  'src/provisioning/providers/sns-topic-policy-provider.ts': {
    count: 1,
    reason: "inMemberTurn checks the deadline when the write's turn comes",
  },
  'src/provisioning/providers/sqs-queue-policy-provider.ts': {
    count: 1,
    reason: "inMemberTurn checks the deadline when the write's turn comes",
  },
  'src/provisioning/surviving-holders.ts': {
    count: 1,
    reason: "inMemberTurn checks the deadline when the write's turn comes",
  },
};

const RESTORE_NOT_KEPT_GOING: Record<string, { count: number; reason: string }> = {
  'src/provisioning/providers/elasticache/cache-cluster.ts': {
    count: 1,
    reason: "the refused delete's own resend, not a compensation; it must stop at the deadline",
  },
  'src/deployment/deploy-engine/create-over-leftover.ts': { count: 1, reason: "re-sends the refused create once this resource's own leftover is deleted; nothing undone" },
  'src/deployment/deploy-engine/signal-receiver.ts': { count: 3, reason: "engine-level, not under a per-resource deadline" },
  'src/deployment/refused-undo.ts': { count: 1, reason: "re-sends the refused update with less to undo; checks the deadline first" },
  'src/provisioning/cc-moot-removals.ts': { count: 1, reason: "re-sends the refused update without removals AWS already holds; checks the deadline first" },
  'src/provisioning/cloud-control/datasync-secret-move.ts': { count: 1, reason: "re-sends the refused update without a KMS key DataSync cannot use; checks the deadline first" },
  'src/provisioning/cloud-control/delete.ts': { count: 2, reason: "the compensation's reEnable callbacks, which deleteWithProtectionCompensation runs keep-going" },
  'src/provisioning/cloud-control/model-dependent-deletes.ts': { count: 1, reason: "a read (readLive), not a write" },
  'src/provisioning/cloud-control/whole-object-resend.ts': { count: 1, reason: "re-sends the refused update with the whole object; checks the deadline first" },
  'src/provisioning/providers/apigateway/method.ts': { count: 2, reason: "replaces a prior attempt's leftover, then re-sends the same put" },
  'src/provisioning/providers/apigateway/resource-deployment.ts': { count: 1, reason: "retries the same delete after a canary detach" },
  'src/provisioning/providers/asg/delete.ts': { count: 2, reason: "scales in, then retries the refused delete; reEnableLaunchedInstance is the compensation's reEnable callback (run keep-going)" },
  'src/provisioning/providers/cloudtrail/tags.ts': { count: 1, reason: "forward tag diff: removes dropped keys, adds desired ones" },
  'src/provisioning/providers/cloudtrail/update.ts': { count: 1, reason: "Stop and Start are alternate branches applying the desired IsLogging" },
  'src/provisioning/providers/cognito/password-validity-send.ts': { count: 1, reason: "re-sends the refused update with the other of two members, once; nothing was written" },
  'src/provisioning/providers/ec2/gateway-attachment.ts': { count: 1, reason: "re-sends a refused detach inside the swap's own wait" },
  'src/provisioning/providers/ec2/instance-apply.ts': { count: 1, reason: "starts again an instance cdkd left stopped earlier, whose change failed before any stop of this call (the swap's own recovery handles its stop)" },
  'src/provisioning/providers/ec2/instance-lifecycle.ts': { count: 2, reason: "remove and associate are alternate branches applying the desired profile; the compensation's reEnable callback (run keep-going)" },
  'src/provisioning/providers/ecs/service-update.ts': { count: 1, reason: "resends the same update with forceNewDeployment" },
  'src/provisioning/providers/efs/file-system.ts': { count: 1, reason: "retries the same delete after the replication teardown" },
  'src/provisioning/providers/elbv2/attributes.ts': { count: 1, reason: "forward tag diff" },
  'src/provisioning/providers/emr-cluster/update.ts': { count: 1, reason: "forward tag diff" },
  'src/provisioning/providers/firehose/encryption.ts': { count: 1, reason: "Stop and Start are alternate branches applying the desired encryption" },
  'src/provisioning/providers/fsx-filesystem/aliases.ts': { count: 1, reason: "forward alias delta: removes dropped, adds desired" },
  'src/provisioning/providers/glue/crawler.ts': { count: 4, reason: "stops the running crawler, then retries the same update or delete" },
  'src/provisioning/providers/iam-user-group/user-create.ts': { count: 1, reason: "sets an adopted user's login profile to the declared one" },
  'src/provisioning/providers/kinesis/update.ts': { count: 1, reason: "forward metric delta: disables removed metrics, enables added ones" },
  'src/provisioning/providers/lambda-event-invoke-config-provider.ts': { count: 2, reason: "fallback writes of the desired config after a refusal" },
  'src/provisioning/providers/lambda-function/update.ts': { count: 1, reason: "resends the same update once the function is Active" },
  'src/provisioning/providers/logs-loggroup/delete.ts': { count: 1, reason: "deletes again a log group late Lambda logs re-created" },
  'src/provisioning/providers/pipes/update.ts': { count: 1, reason: "resends the update without a refused restored key" },
  'src/provisioning/providers/route53/record-set-group.ts': { count: 2, reason: "retries the same delete (zone settle, per-record split)" },
  'src/provisioning/providers/route53/record-set.ts': { count: 2, reason: "retries the same delete (zone settle, live record values)" },
  'src/provisioning/providers/s3-bucket/apply-core.ts': { count: 1, reason: "converges an existing metadata configuration to the desired one" },
  'src/provisioning/providers/s3-bucket/create.ts': { count: 1, reason: "retries the create without tags" },
  'src/provisioning/providers/s3-bucket/update-delete.ts': { count: 1, reason: "empties the bucket, then retries the delete" },
  'src/provisioning/providers/s3-directory-bucket/delete.ts': { count: 1, reason: "empties the bucket, then retries the delete" },
  'src/provisioning/providers/secretsmanager-secret/delete.ts': { count: 2, reason: "removes the replica regions, then retries the delete" },
  'src/provisioning/providers/servicediscovery/service.ts': { count: 1, reason: "retries the delete after the instances drain" },
  'src/provisioning/providers/stepfunctions/update.ts': { count: 1, reason: "resends the update without refused restored configs" },
  'src/provisioning/surviving-holders.ts': { count: 2, reason: "writes another holder's value in place of a delete; nothing undone" },
  'src/provisioning/system-tags.ts': { count: 1, reason: "resends the refused update with the live aws: tags; nothing undone" },
};

const LOOP_HEAD = /^[ \t]*(for\s*\(|while\s*\(|do\s*\{)/gm;

const CATCH_SLEEP = /await\s+(?:[\w$]+(?:\(\))?\.)*(\w*[sS]leep\w*|\w*[dD]elay|\w*[bB]ackoff\w*|wait)\(/g;

const CATCH_SLEEP_EXCEPTIONS: Record<string, { count: number; reason: string }> = {
  'src/deployment/retry.ts': { count: 1, reason: "the engine's own retry (stops through its #8836 deadline check)" },
  'src/provisioning/cloud-control/create.ts': { count: 1, reason: "a failed create's remnant delete, which runs on past the deadline" },
  'src/provisioning/cloud-control/update-conflict-resend.ts': { count: 1, reason: 'the loop waits only when more than the wait is left before the deadline' },
  'src/provisioning/cloud-control/canary-remnant.ts': { count: 1, reason: "a failed create's remnant delete, which runs on past the deadline" },
  'src/provisioning/providers/custom-resource/create-update.ts': { count: 1, reason: 'an interruptible sleep whose own catch rethrows the refusal at the deadline' },
  'src/provisioning/providers/custom-resource/invoke-retry.ts': { count: 1, reason: 'an interruptible sleep whose own catch rethrows the refusal at the deadline' },
  'src/provisioning/providers/agentcore-runtime/wait.ts': { count: 1, reason: 'a status poll backing off a transient read failure (deadlineSleep)' },
  'src/provisioning/providers/elbv2/load-balancer.ts': { count: 1, reason: 'a status poll backing off a transient read failure (deadlineSleep)' },
  'src/provisioning/providers/lakeformation-data-lake-settings-provider.ts': { count: 1, reason: 'the undo of a failed write, which runs on past the deadline' },
};

const RETRACT_WITHOUT_KEEP_GOING: Record<string, string> = {
  'src/provisioning/created-resource-sink.ts': 'defines it',
  'src/provisioning/providers/custom-resource/failed-create-id.ts':
    'no cleanup: AWS refused the request, so the handler never ran',
  'src/provisioning/providers/rds-dbproxy-targetgroup-provider.ts':
    'retireRegistrationAfterFailedCreate, whose every caller (rds-dbproxy-targetgroup/create.ts) wraps it',
};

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
    count: 5,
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

/** The write check skips runSwap halves, so on a count change, review what the new swap holds. */
const SWAPS: Record<string, { count: number; reason: string }> = {
  'src/provisioning/cloud-control/lakeformation-role-switch.ts': { count: 1, reason: 'deregisters, then registers the location off the service-linked role' },
  'src/provisioning/cloud-control/update-steps.ts': { count: 1, reason: 'detaches the Classic ELB policies, then sends the update' },
  'src/provisioning/providers/asg/update-lists.ts': { count: 2, reason: "detaches, then attaches one list's load balancers, target groups or traffic sources; disables, then enables metrics" },
  'src/provisioning/providers/dynamodb-globaltable/replica-settings.ts': { count: 1, reason: "disables a replica's old stream destination, then enables the new one" },
  'src/provisioning/providers/ec2/instance-apply.ts': { count: 1, reason: 'stops the instance, then modifies and starts it' },
  'src/provisioning/providers/dynamodb-table/kinesis.ts': { count: 1, reason: 'disables the old stream destination, then enables the new one' },
  'src/provisioning/providers/ec2/gateway-attachment.ts': { count: 1, reason: 'detaches the old gateway, then attaches the new one' },
  'src/provisioning/providers/ec2/subnet-attributes.ts': { count: 1, reason: 'clears the blockers and the IPv6 block, then associates the new block' },
  'src/provisioning/providers/elbv2/target-group.ts': { count: 1, reason: 'deregisters targets changing QuicServerId, then registers them' },
  'src/provisioning/providers/glue/trigger.ts': { count: 1, reason: 'stops the trigger, then updates and starts it' },
  'src/provisioning/providers/iam-instance-profile-roles.ts': { count: 1, reason: 'removes the old role, then adds the new one' },
  'src/provisioning/providers/iam-policy/respell.ts': { count: 1, reason: 'removes the old inline policy spelling, then puts the new one (IAM::Policy, role, user, group)' },
  'src/provisioning/providers/kinesis/update.ts': { count: 1, reason: "stops the old key's encryption, then starts the new key" },
  'src/provisioning/providers/rds-dbproxy-targetgroup/update.ts': { count: 1, reason: 'deregisters the old proxy target, then registers the new one' },
  'src/provisioning/providers/rds/calls.ts': { count: 1, reason: 'stops the backup replication, then starts it in the desired region' },
  'src/provisioning/providers/sns-subscription/filter-policy-swap.ts': { count: 1, reason: 'clears the FilterPolicy, then sets the new one with its scope' },
};

const CALLER_FINISHES: Record<string, { count: number; finisher: string | null; reason: string }> = {
  'src/provisioning/providers/ec2/gateway-attachment.ts': { count: 1, finisher: null, reason: 'reports the whole change done: only its result records the new gateway' },
  'src/provisioning/providers/ec2/instance-apply.ts': { count: 1, finisher: 'src/provisioning/providers/ec2/instance-apply.ts', reason: 'checks after the start, before the next step' },
  'src/provisioning/providers/ec2/subnet-attributes.ts': { count: 1, finisher: 'src/provisioning/providers/ec2/subnet.ts', reason: 'the subnet update turns the cleared attributes back on, then checks' },
};

// Swap finishers by file, exempt from the deadline: only the swap's last, restoring step may run
// inside one, and no scan checks that.
const FINISHES: Record<string, number> = {
  'src/provisioning/providers/ec2/instance-apply.ts': 1,
  'src/provisioning/providers/ec2/subnet.ts': 2,
};

// `continueAfterDeadline` wraps by file. The write check skips what they cover, so on a count
// change, review the new wrap for forward writes.
const KEEP_GOING: Record<string, { count: number; reason: string }> = {
  'src/provisioning/providers/asg/instance-refresh.ts': { count: 1, reason: "cancels this process's own instance refresh, from every caller" },
  'src/provisioning/providers/ec2/instance-ssm.ts': { count: 1, reason: "a terminated instance's SSM association cleanup" },
  'src/provisioning/cloud-control/elb-classic-policy-detach.ts': { count: 3, reason: 'finishes the detach it started; puts back what a failed prepare detached; re-attaches the listener policies after the update' },
  'src/provisioning/providers/ec2/instance-apply.ts': { count: 1, reason: 'starts again an instance cdkd left stopped earlier, on failure' },
  'src/provisioning/providers/firehose/create.ts': { count: 1, reason: 'deletes the stream AWS keeps of a create it refused over its KMS key' },
  'src/provisioning/providers/frauddetector-detector-provider.ts': { count: 3, reason: "a failed create's cleanup (#2169), and the entities to record and the rule and detector versions a failed update made" },
  'src/provisioning/providers/lambda-alias-provider.ts': { count: 1, reason: "a failed create's cleanup (#2169)" },
  'src/provisioning/cloud-control/copied-nested-tags.ts': { count: 1, reason: "a failed create's remnant delete" },
  'src/provisioning/cloud-control/create.ts': { count: 3, reason: "a failed create's remnant delete, its companions' sweep and a multi-location canary's delete" },
  'src/provisioning/cloud-control/ec2-instance-restart.ts': { count: 1, reason: 'starts again an instance a failed update stopped' },
  'src/provisioning/providers/acm-certificate/create.ts': { count: 1, reason: "a failed create's cleanup (#2169)" },
  'src/provisioning/providers/agentcore-runtime-provider.ts': { count: 1, reason: "a failed create's cleanup (#2169)" },
  'src/provisioning/providers/apigateway/method.ts': { count: 1, reason: "a failed create's cleanup (#2169)" },
  'src/provisioning/providers/apigateway/stage.ts': { count: 1, reason: "a failed create's cleanup (#2169)" },
  'src/provisioning/providers/appsync/graphql-api.ts': { count: 1, reason: "a failed create's cleanup (#2169)" },
  'src/provisioning/providers/asg/delete.ts': { count: 1, reason: "puts back the retention trigger a refused force delete turned off (#9047)" },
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
  'src/provisioning/providers/ec2/instance-create.ts': { count: 3, reason: "a failed launch's terminate and its wait (a held volume), and its SSM association delete" },
  'src/provisioning/providers/ec2/security-group.ts': { count: 1, reason: "a failed create's cleanup (#2169)" },
  'src/provisioning/providers/ec2/subnet.ts': { count: 1, reason: "a failed create's cleanup (#2169)" },
  'src/provisioning/providers/ec2/vpc.ts': { count: 1, reason: "a failed create's cleanup (#2169)" },
  'src/provisioning/providers/ecs/service-create.ts': { count: 1, reason: "a failed create's cleanup (#2169)" },
  'src/provisioning/providers/efs/file-system-create.ts': { count: 1, reason: "a failed create's cleanup (#2169)" },
  'src/provisioning/providers/lakeformation-data-lake-settings-provider.ts': { count: 1, reason: 'takes back what a failed write added to the shared settings (#8998)' },
  'src/provisioning/providers/elbv2/listener.ts': { count: 1, reason: "a failed create's cleanup (#2169)" },
  'src/provisioning/providers/elbv2/load-balancer.ts': { count: 1, reason: "a failed create's cleanup (#2169)" },
  'src/provisioning/providers/elbv2/target-group.ts': { count: 1, reason: "a failed create's cleanup (#2169)" },
  'src/provisioning/providers/emr-cluster/create.ts': { count: 1, reason: "a failed create's cleanup (#2169)" },
  'src/provisioning/providers/emr-instance-group-config-provider.ts': { count: 1, reason: "a failed create's cleanup (#2169)" },
  'src/provisioning/providers/eventbridge-archive-provider.ts': { count: 1, reason: "a failed create's cleanup (#2169)" },
  'src/provisioning/providers/eventbridge-rule/create.ts': { count: 1, reason: "a failed create's cleanup (#2169)" },
  'src/provisioning/providers/fsx-filesystem/create.ts': { count: 1, reason: "a failed create's cleanup (#2169)" },
  'src/provisioning/providers/gamelift-game-server-group-provider.ts': { count: 1, reason: "a failed create's cleanup (#2169)" },
  'src/provisioning/providers/iam-access-key-provider.ts': { count: 2, reason: "a failed create's key delete and orphan reconcile" },
  'src/provisioning/providers/iam-instance-profile-provider.ts': { count: 1, reason: "a failed create's cleanup (#2169)" },
  'src/provisioning/providers/iam-managed-policy/create.ts': { count: 1, reason: "a failed create's cleanup (#2169)" },
  'src/provisioning/providers/iam-policy/create.ts': { count: 1, reason: "detaches a failed create's policy from the principals it reached" },
  'src/provisioning/providers/iam-role/create.ts': { count: 1, reason: "a failed create's cleanup (#2169)" },
  'src/provisioning/providers/iam-user-group/group.ts': { count: 1, reason: "a failed create's cleanup (#2169)" },
  'src/provisioning/providers/iam-user-group/user-create.ts': { count: 1, reason: "a failed create's cleanup (#2169)" },
  'src/provisioning/providers/lambda-function/create.ts': { count: 2, reason: "a failed create's function delete and its retry" },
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

const COMMAND = /\bnew (\w+)Command\(/g;
const READ_VERB =
  /^(Describe|Get|List|Head|Search|Query|Scan|BatchGet|Lookup|Select|Check|Validate|Test|Detect|Estimate|Preview|Simulate|Verify|Filter|Read|Retrieve|Export|Generate\w*Url|Discover)/;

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

function stripComments(text: string): string {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, ' '))
    .replace(/(^|[^:'"`\\])\/\/[^\n]*/g, (c, lead: string) => lead + ' '.repeat(c.length - lead.length));
}

const STOPPING_AWAIT = /^await\s+(?:deadlineSleep|deadlineRetrySleep)\(/;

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

function loopBody(text: string, m: RegExpMatchArray & { index: number }): { open: number; body: string } | undefined {
  if (m[1].startsWith('do')) {
    const open = m.index + m[0].length - 1;
    return { open, body: blockText(text, open) };
  }
  const paren = m.index + m[0].length - 1;
  const after = paren + argumentText(text, paren).length;
  const lead = text.slice(after).search(/\S/);
  if (lead < 0 || text[after + lead] === ';') return undefined;
  const open = after + lead;
  return { open, body: statementAt(text, open) };
}

function argumentRanges(body: string, name: RegExp): Array<[number, number]> {
  return [...body.matchAll(name)].map((m) => {
    const open = m.index + m[0].length - 1;
    return [open, open + argumentText(body, open).length];
  });
}

const swapRanges = (body: string): Array<[number, number]> => argumentRanges(body, /\brunSwap\(/g);

function keepGoingRanges(body: string): Array<[number, number]> {
  return [...argumentRanges(body, /\bcontinueAfterDeadline\(/g), ...swapRanges(body)];
}

const inRanges = (at: number, ranges: Array<[number, number]>): boolean =>
  ranges.some(([a, b]) => at >= a && at < b);

interface Def {
  name: string;
  nameAt: number;
  start: number;
  body: string;
  member: boolean;
  thisType?: string;
}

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
    const thisType = /^\(\s*this\s*:\s*(\w+)/.exec(params)?.[1];
    defs.push({
      name: m[1],
      nameAt: m.index + m[0].lastIndexOf(m[1]),
      start,
      body: blockText(text, start),
      member: !/\bfunction\b/.test(m[0]) || thisType !== undefined,
      ...(thisType !== undefined ? { thisType } : {}),
    });
  }
  return defs;
}

function writeIdents(text: string, sdkCommands: Set<string>): Set<string> {
  return new Set(
    [...text.matchAll(/\b(\w+)\s*=\s*new (\w+)Command\(/g)]
      .filter((m) => !READ_VERB.test(m[2]) && sdkCommands.has(m[2]))
      .map((m) => m[1])
  );
}

const COLLECTION_METHOD = /^(delete|set|get|add|clear|has|push|pop|shift|unshift|splice)$/;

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
  callbacks: Set<string>;
  external: Set<string>;
}

const WRITE_CALLBACK =
  /^(send|resend|call|op|operation|attempt|write|put|remove|delete|create|update|modify|apply|attach|detach|redetach|enable|disable|restore|tag|untag|putBack|re(?:[Aa]ttach|[Aa]ssociate|[Ee]nable|[Rr]egister|[Ss]tart))(?![a-z])/;

function callbackNames(text: string): Set<string> {
  const out = new Set<string>();
  for (const m of text.matchAll(/(?<![\w$.])(\w+)\??\s*:\s*(?:<[^<>]*>\s*)?\((?:[^()]|\([^()]*\))*\)\s*=>\s*Promise</g))
    if (WRITE_CALLBACK.test(m[1])) out.add(m[1]);
  return out;
}

function thisTypes(text: string): Set<string> {
  return new Set([...text.matchAll(/\bclass\s+(\w+)|\(\s*this\s*:\s*(\w+)/g)].map((m) => m[1] ?? m[2]));
}

function selfChecking(body: string): boolean {
  const first = body.search(/\bawait\b/);
  return (first < 0 ? body : body.slice(0, first)).includes('throwIfDeadlineExpired(');
}

function writeOffsets(
  body: string,
  base: number,
  scan: Pick<FileScan, 'defNames' | 'writers' | 'memberWriters' | 'idents' | 'sdkCommands' | 'callbacks' | 'external'>
): number[] {
  const out: number[] = [];
  for (const w of body.matchAll(COMMAND)) {
    if (READ_VERB.test(w[1]) || !scan.sdkCommands.has(w[1])) continue;
    if (!/[(,?:]\s*$/.test(body.slice(Math.max(0, w.index - 80), w.index))) continue;
    if (!insideCallArgs(body, w.index)) continue;
    out.push(w.index);
  }
  for (const ident of scan.idents)
    for (const w of body.matchAll(new RegExp(`[(,]\\s*(${ident})\\s*[,)]`, 'g'))) out.push(w.index + w[0].indexOf(ident));
  for (const w of body.matchAll(/(?<![\w$.])((?:[\w$]+\.)*)(\w+)(?:\.call)?\(/g)) {
    const at = w.index + w[1].length;
    if (scan.defNames.has(base + at)) continue;
    const args = body.slice(w.index + w[0].length);
    if (scan.callbacks.has(w[2]) && !/^\s*(?:new\s|[a-z]\w*Command\b)/.test(args)) {
      out.push(w.index);
      continue;
    }
    if (w[1] === 'this.' && scan.external.has(w[2])) {
      out.push(w.index);
      continue;
    }
    if (!scan.writers.has(w[2])) continue;
    if (w[1] !== '' && !scan.memberWriters.has(w[2])) continue;
    if (w[1] !== '' && w[1] !== 'this.' && COLLECTION_METHOD.test(w[2])) continue;
    out.push(w.index);
  }
  const keep = keepGoingRanges(body);
  return [...new Set(out)].filter((at) => !inRanges(at, keep)).sort((a, b) => a - b);
}

function scanFile(text: string, external?: Map<string, Set<string>>): FileScan {
  const defs = definitions(text);
  const defNames = new Set(defs.map((d) => d.nameAt));
  const sdkCommands = sdkCommandNames(text);
  const idents = writeIdents(text, sdkCommands);
  const callbacks = callbackNames(text);
  const ext = new Set<string>();
  if (external) for (const t of thisTypes(text)) for (const n of external.get(t) ?? []) ext.add(n);
  const writers = new Set<string>();
  const memberWriters = new Set<string>();
  const done = new Set<Def>();
  for (let grew = true; grew; ) {
    grew = false;
    for (const d of defs) {
      if (done.has(d) || selfChecking(d.body)) continue;
      const scan = { defNames, writers, memberWriters, idents, sdkCommands, callbacks, external: ext };
      if (writeOffsets(d.body, d.start, scan).length > 0) {
        done.add(d);
        writers.add(d.name);
        if (d.member) memberWriters.add(d.name);
        grew = true;
      }
    }
  }
  return { sdkCommands, defs, defNames, writers, memberWriters, idents, callbacks, external: ext };
}

function externalWriters(texts: string[]): Map<string, Set<string>> {
  const external = new Map<string, Set<string>>();
  const files = texts
    .filter((t) => /\(\s*this\s*:/.test(t))
    .map((text) => ({
      text,
      types: thisTypes(text),
      callees: new Set([...text.matchAll(/\bthis\.(\w+)\(/g)].map((m) => m[1])),
    }));
  let dirty = files;
  while (dirty.length > 0) {
    const added: Array<[string, string]> = [];
    for (const f of dirty) {
      const scan = scanFile(f.text, external);
      for (const d of scan.defs) {
        if (d.thisType === undefined || !scan.writers.has(d.name)) continue;
        if (external.get(d.thisType)?.has(d.name)) continue;
        added.push([d.thisType, d.name]);
      }
    }
    for (const [t, n] of added) {
      const set = external.get(t) ?? new Set<string>();
      set.add(n);
      external.set(t, set);
    }
    dirty = files.filter((f) => added.some(([t, n]) => f.types.has(t) && f.callees.has(n)));
  }
  return external;
}

type CallIndex = { thisCalls: Map<string, string[]>; importCalls: Map<string, string[]>; types: Map<string, Set<string>> };

function callIndex(texts: Map<string, string>): CallIndex {
  const index: CallIndex = { thisCalls: new Map(), importCalls: new Map(), types: new Map() };
  const add = (map: Map<string, string[]>, name: string, file: string): void => {
    const files = map.get(name) ?? [];
    if (!files.includes(file)) files.push(file);
    map.set(name, files);
  };
  for (const [file, text] of texts) {
    index.types.set(file, thisTypes(text));
    for (const m of text.matchAll(/\bthis\.(\w+)\(/g)) add(index.thisCalls, m[1]!, file);
    const imported = new Map<string, string>();
    for (const m of text.matchAll(/\bimport\s*(?:type\s*)?\{([^}]*)\}/g))
      for (const n of m[1]!.split(',')) {
        const [from, local] = n.trim().split(/\s+as\s+/).map((x) => x.trim());
        if (from) imported.set(local ?? from, from);
      }
    for (const [local, name] of imported) {
      const calls: number[] = [];
      for (const needle of [`${local}(`, `${local}.call(`, `${local}.apply(`])
        for (let at = text.indexOf(needle); at >= 0; at = text.indexOf(needle, at + 1))
          if (!/[\w$.]/.test(text[at - 1] ?? '')) calls.push(at);
      for (const at of calls) {
        const lineStart = text.lastIndexOf('\n', at) + 1;
        const lineEnd = text.indexOf('\n', at);
        if (
          /^\s*(?:async\s+)?$/.test(text.slice(lineStart, at)) &&
          /\)\s*(?::[^;{]*)?\{\s*$/.test(text.slice(at, lineEnd < 0 ? undefined : lineEnd))
        )
          continue;
        add(index.importCalls, name, file);
        break;
      }
    }
  }
  return index;
}

function calledElsewhereOf(file: string, index: CallIndex): (d: Def) => boolean {
  return (d) =>
    d.thisType !== undefined
      ? (index.thisCalls.get(d.name) ?? []).some((f) => f !== file && index.types.get(f)!.has(d.thisType!))
      : (index.importCalls.get(d.name) ?? []).some((f) => f !== file);
}

function exportedFreeWriters(texts: string[]): Set<string> {
  const out = new Set<string>();
  for (const text of texts) {
    if (!/\bexport\s+(?:async\s+)?function\b/.test(text)) continue;
    const scan = scanFile(text);
    for (const d of scan.defs) {
      if (d.thisType !== undefined || !scan.writers.has(d.name)) continue;
      if (/\bexport\s+(?:async\s+)?function\s*$/.test(text.slice(Math.max(0, d.nameAt - 40), d.nameAt))) out.add(d.name);
    }
  }
  return out;
}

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

function writeIsChecked(body: string, at: number, inLoop: boolean): boolean {
  let start = statementStart(body, at);
  while (start > 0 && /^\s*else\b/.test(body.slice(start))) start = statementStart(body, start - 1);
  const prior = withoutClosedCatches(body.slice(0, start));
  const awaits = [...prior.matchAll(/\bawait\b/g)];
  const prev = awaits.length > 0 ? awaits[awaits.length - 1].index : -1;
  if (prev < 0 && !inLoop) return true;
  if (prev >= 0 && STOPPING_AWAIT.test(prior.slice(prev))) return true;
  return (prev < 0 ? prior : prior.slice(prev)).includes('throwIfDeadlineExpired(');
}

function withoutClosedCatches(text: string): string {
  let out = text;
  for (const c of text.matchAll(/\bcatch\s*(?:\([^)]*\))?\s*\{/g)) {
    const open = c.index + c[0].length - 1;
    const block = blockText(text, open);
    if (open + block.length > text.length || !block.endsWith('}')) continue;
    out = out.slice(0, open) + block.replace(/[^\n]/g, ' ') + out.slice(open + block.length);
  }
  return out;
}

function keepGoingScopes(
  text: string,
  scan: FileScan,
  calledElsewhere?: (d: Def) => boolean
): Array<[number, number]> {
  const keepGoing = keepGoingRanges(text);
  const callsByName = new Map<string, number[]>();
  for (const c of text.matchAll(/(?<![\w$])(\w+)(?:\.call)?\(/g)) {
    const list = callsByName.get(c[1]);
    if (list === undefined) callsByName.set(c[1], [c.index]);
    else list.push(c.index);
  }
  for (let grew = true; grew; ) {
    grew = false;
    for (const d of scan.defs) {
      if (inRanges(d.start, keepGoing)) continue;
      const exported = /\bexport\s+(?:default\s+)?(?:async\s+)?function\s*\*?\s*$/.test(
        text.slice(Math.max(0, d.nameAt - 40), d.nameAt)
      );
      if ((exported || d.thisType !== undefined) && calledElsewhere?.(d) === true) continue;
      const calls = (callsByName.get(d.name) ?? []).filter((at) => at !== d.nameAt);
      if (calls.length > 0 && calls.every((at) => inRanges(at, keepGoing))) {
        keepGoing.push([d.start, d.start + d.body.length]);
        grew = true;
      }
    }
  }
  return keepGoing;
}

const UNDO_VERBS: Array<[string, string]> = [
  ['Detach', 'Attach'],
  ['Disassociate', 'Associate'],
  ['Disable', 'Enable'],
  ['Deregister', 'Register'],
  ['Remove', 'Add'],
  ['Stop', 'Start'],
  ['Suspend', 'Resume'],
  ['Deactivate', 'Activate'],
];

function restoreHalves(
  text: string,
  external?: Map<string, Set<string>>,
  calledElsewhere?: (d: Def) => boolean,
  freeWriters?: Set<string>
): Array<{ at: number; shape: string; line: string; kept: boolean }> {
  const scan = scanFile(text, external);
  const imported = (name: string): boolean =>
    freeWriters?.has(name) === true && new RegExp(`\\bimport\\s*\\{[^}]*\\b${name}\\b`).test(text);
  const keepGoing = keepGoingScopes(text, scan, calledElsewhere);
  const swaps = swapScopes(text, scan);
  const out = new Map<number, { at: number; shape: string; line: string; kept: boolean }>();
  const note = (at: number, shape: string): void => {
    if (out.has(at)) return;
    const kept = inRanges(at, shape === 'inverse' ? swaps : keepGoing);
    out.set(at, { at, shape, line: text.slice(at, at + 70).split('\n')[0]!.trim(), kept });
  };
  const sitesOf = (d: Def, at: number): number[] => {
    const inner = scan.defs.filter((c) => c !== d && c.start > d.start && at >= c.start && at < c.start + c.body.length);
    if (inner.length === 0) return [at];
    const own = inner.reduce((a, b) => (b.start > a.start ? b : a));
    return [
      at,
      ...[...text.matchAll(new RegExp(`(?<![\\w$])${own.name}\\b`, 'g'))]
        .map((m) => m.index)
        .filter((i) => !scan.defNames.has(i) && !(i >= own.start && i < own.start + own.body.length)),
    ];
  };
  for (const d of scan.defs) {
    const sent = [...d.body.matchAll(COMMAND)].filter((c) => scan.sdkCommands.has(c[1]) && !READ_VERB.test(c[1]));
    for (const c of sent) {
      const undo = UNDO_VERBS.find(([off]) => c[1].startsWith(off));
      if (undo === undefined) continue;
      const restore = undo[1] + c[1].slice(undo[0].length);
      for (const r of sent) {
        if (r.index <= c.index || r[1] !== restore) continue;
        note(d.start + r.index, 'inverse');
        const restores = sitesOf(d, d.start + r.index);
        for (const t of sitesOf(d, d.start + c.index)) {
          if (inRanges(t, swaps)) continue;
          const end = enclosingFunctionEnd(text, scan, t);
          const exclusive = elseBranchesAfter(text, t, end);
          if (restores.some((x) => x > t && x < end && !inRanges(x, exclusive))) {
            out.get(d.start + r.index)!.kept = false;
          }
        }
      }
    }
  }
  for (const d of scan.defs) {
    const body = ownCode(d.body, d.start, scan.defs);
    for (const t of body.matchAll(/\btry\s*\{/g)) {
      const open = t.index + t[0].length - 1;
      const tryBlock = blockText(body, open);
      if (writeOffsets(tryBlock, d.start + open, scan).length === 0) continue;
      let after = open + tryBlock.length;
      for (;;) {
        const next = /^\s*(catch\s*(?:\([^)]*\))?|finally)\s*\{/.exec(body.slice(after));
        if (next === null) break;
        const handler = after + next[0].length - 1;
        const block = blockText(body, handler);
        for (const at of writeOffsets(block, d.start + handler, scan)) note(d.start + handler + at, 'compensation');
        after = handler + block.length;
      }
    }
    for (const w of body.matchAll(RESTORE_NAME)) {
      const at = d.start + w.index;
      if (scan.defNames.has(at + w[0].length - w[1].length - 1)) continue;
      const own = scan.defs.filter((c) => c.name === w[1]);
      const wholeKeepGoing = own.length > 0 && own.every((c) => /^\s*(?:\{\s*(?:return|await)\s+)?continueAfterDeadline\(/.test(c.body));
      if (scan.writers.has(w[1]) || scan.external.has(w[1]) || scan.callbacks.has(w[1]) || imported(w[1]) || wholeKeepGoing) {
        note(at, 'named');
        if (wholeKeepGoing) out.get(at)!.kept = true;
      }
    }
  }
  return [...out.values()].sort((a, b) => a.at - b.at);
}

function enclosingFunctionEnd(text: string, scan: FileScan, at: number): number {
  const around = scan.defs.filter((d) => at >= d.start && at < d.start + d.body.length);
  const def = around.length > 0 ? around.reduce((a, b) => (b.start > a.start ? b : a)) : undefined;
  for (let inner = at; ; ) {
    const open = enclosingBlock(text, inner);
    if (open === 0) break;
    if (def !== undefined && open <= def.start) break;
    if (/=>\s*$/.test(text.slice(Math.max(0, open - 40), open))) return open + blockText(text, open).length;
    inner = open;
  }
  return def !== undefined ? def.start + def.body.length : text.length;
}

function elseBranchesAfter(text: string, at: number, end: number): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  for (let inner = at; ; ) {
    const open = enclosingBlock(text, inner);
    if (open === 0) break;
    let k = open + blockText(text, open).length;
    if (k >= end) break;
    while (/^\s*else\b/.test(text.slice(k))) {
      const brace = text.indexOf('{', k);
      if (brace < 0) break;
      const close = brace + blockText(text, brace).length;
      out.push([k, close]);
      k = close;
    }
    inner = open;
  }
  return out;
}

function enclosingBlock(text: string, at: number): number {
  let depth = 0;
  for (let k = at - 1; k >= 0; k--) {
    if (text[k] === '}') depth++;
    else if (text[k] === '{') {
      if (depth === 0) return k;
      depth--;
    }
  }
  return 0;
}

const RESTORE_NAME =
  /(?<![\w$])(?:[\w$]+\??\.)*((?:re(?:[Aa]ttach|[Aa]ssociate|[Ee]nable|[Rr]egister|[Dd]etach|[Ss]tart)|[Rr]estore|[Pp]utBack)\w*)\(/g;

function swapScopes(text: string, scan: FileScan): Array<[number, number]> {
  const ranges = swapRanges(text);
  if (ranges.length === 0) return ranges;
  const added = new Set<Def>();
  for (let grew = true; grew; ) {
    grew = false;
    for (const d of scan.defs) {
      if (added.has(d) || inRanges(d.start, ranges)) continue;
      const refs = [...text.matchAll(new RegExp(`(?<![\\w$])${d.name}\\b`, 'g'))].filter((m) => m.index !== d.nameAt);
      if (refs.some((m) => inRanges(m.index, ranges))) {
        added.add(d);
        ranges.push([d.start, d.start + d.body.length]);
        grew = true;
      }
    }
  }
  return ranges;
}

function uncheckedWrites(
  text: string,
  seen?: { loops: Record<string, number>; shapes: Record<string, number> },
  external?: Map<string, Set<string>>,
  calledElsewhere?: (d: Def) => boolean
): number[] {
  const scan = scanFile(text, external);
  const keepGoing = keepGoingScopes(text, scan, calledElsewhere);
  const bad = new Set<number>();

  const loopBodies: string[] = [];
  const check = (base: number, raw: string, inLoop: boolean): void => {
    if (inRanges(base, keepGoing)) return;
    const body = ownCode(raw, base, scan.defs);
    const writes = writeOffsets(body, base, scan);
    if (seen && inLoop && writes.length > 0) {
      for (const at of writes) {
        const head = body.slice(at, at + 4);
        const call = /^(?:[\w$]+\.)*?(\w+)(?:\.call)?\(/.exec(body.slice(at))?.[1] ?? '';
        const shape =
          head === 'new '
            ? 'command'
            : scan.idents.has(body.slice(at).match(/^\w+/)?.[0] ?? '')
              ? 'ident'
              : scan.callbacks.has(call) && !scan.writers.has(call)
                ? 'callback'
                : scan.external.has(call) && !scan.writers.has(call)
                  ? 'external'
                  : 'helper';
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

describe('loops under --resource-timeout stop at the deadline (#8837)', { timeout: CONTENDED_CASE_TIMEOUT_MS }, () => {
  it('every raw setTimeout / setInterval is listed with a reason', () => {
    const found = count(/\bset(?:Timeout|Interval)\(/g);
    expect(Object.fromEntries([...found].sort())).toEqual(
      Object.fromEntries(Object.entries(asCounts(RAW_TIMERS)).sort())
    );
  });

  it('every SDK waiter goes through deadlineWaiterConfig', () => {
    const all = count(/\bwaitUntil\w+\(/g);
    const unstopped = count(/\bwaitUntil\w+\(/g, (args) => !/^\(\s*deadlineWaiterConfig\(/.test(args.replace(/\/\/[^\n]*/g, '')));
    expect([...all.values()].reduce((a, b) => a + b, 0)).toBeGreaterThanOrEqual(15);
    expect(Object.fromEntries(unstopped)).toEqual({});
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
    const texts = new Map(sourceFiles().map((file) => [file, stripComments(readFileSync(file, 'utf8'))]));
    const external = externalWriters([...texts.values()]);
    const calls = callIndex(texts);
    for (const [file, text] of texts) {
      const bad = uncheckedWrites(text, seen, external, calledElsewhereOf(file, calls));
      if (process.env['FENCE_DEBUG'])
        for (const at of bad)
          console.error('UNCHECKED', rel(file), text.slice(0, at).split('\n').length, text.slice(at, at + 60).split('\n')[0]);
      if (bad.length > 0) found.set(rel(file), bad.length);
    }
    if (process.env['FENCE_DEBUG']) console.error('SEEN', JSON.stringify(seen));
    // Floors sit about 10% under the measured counts.
    expect(seen.loops['f'] ?? 0).toBeGreaterThanOrEqual(2500);
    expect(seen.loops['f-unbraced'] ?? 0).toBeGreaterThanOrEqual(360);
    expect(seen.loops['w'] ?? 0).toBeGreaterThanOrEqual(98);
    expect(seen.loops['w-unbraced'] ?? 0).toBeGreaterThanOrEqual(3);
    expect(seen.loops['d'] ?? 0).toBeGreaterThanOrEqual(77);
    expect(seen.shapes['command'] ?? 0).toBeGreaterThanOrEqual(165);
    expect(seen.shapes['helper'] ?? 0).toBeGreaterThanOrEqual(45);
    expect(seen.shapes['callback'] ?? 0).toBeGreaterThanOrEqual(18);
    expect(seen.shapes['external'] ?? 0).toBeGreaterThanOrEqual(18);
    expect(Object.fromEntries([...found].sort())).toEqual(
      Object.fromEntries(Object.entries(asCounts(UNCHECKED_WRITES)).sort())
    );
  });

  it('every restore half runs on past the deadline, or is listed', () => {
    const found = new Map<string, number>();
    const shapes: Record<string, number> = {};
    const texts = new Map(sourceFiles().map((file) => [file, stripComments(readFileSync(file, 'utf8'))]));
    const external = externalWriters([...texts.values()]);
    const calls = callIndex(texts);
    const freeWriters = exportedFreeWriters([...texts.values()]);
    for (const [file, text] of texts) {
      const open = restoreHalves(text, external, calledElsewhereOf(file, calls), freeWriters).filter((h) => {
        shapes[h.shape] = (shapes[h.shape] ?? 0) + 1;
        return !h.kept;
      });
      if (process.env['FENCE_DEBUG'])
        for (const h of open) console.error('RESTORE', rel(file), text.slice(0, h.at).split('\n').length, h.shape, h.line);
      if (open.length > 0) found.set(rel(file), open.length);
    }
    if (process.env['FENCE_DEBUG']) console.error('RESTORE-SHAPES', JSON.stringify(shapes));
    expect(shapes['compensation'] ?? 0).toBeGreaterThanOrEqual(28);
    expect(shapes['inverse'] ?? 0).toBeGreaterThanOrEqual(21);
    expect(shapes['named'] ?? 0).toBeGreaterThanOrEqual(13);
    expect(Object.fromEntries([...found].sort())).toEqual(
      Object.fromEntries(Object.entries(asCounts(RESTORE_NOT_KEPT_GOING)).sort())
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
    expect(qualified).toBeGreaterThanOrEqual(1);
    expect(Object.fromEntries([...found].sort())).toEqual(
      Object.fromEntries(Object.entries(asCounts(CATCH_SLEEP_EXCEPTIONS)).sort())
    );
  });

  it('the write scan reads every shape it claims (synthetic)', () => {
    const imports = "import { GetXCommand, PutXCommand } from '@aws-sdk/client-x';\n";
    const one = (code: string): number => uncheckedWrites(imports + code).length;
    const loop = (head: string, body: string): string => `async function f() {\n  ${head}\n  for (const x of xs) ${body}\n}`;
    expect(one(loop('const c = new PutXCommand({});', '{ await x.send(c); }'))).toBe(1);
    expect(one(loop('', 'await c.send(new PutXCommand(x));'))).toBe(1);
    expect(one(`const ops = { put: (x) => c.send(new PutXCommand(x)) };\n${loop('', '{ await ops.put(x); }')}`)).toBe(1);
    expect(one(loop('', '{ await retry(new PutXCommand(x)); }'))).toBe(1);
    expect(
      uncheckedWrites("const { PutXCommand } = await import('@aws-sdk/client-x');\n" + loop('', '{ await c.send(new PutXCommand(x)); }'))
    ).toHaveLength(1);
    expect(one(loop('', '{ throwIfDeadlineExpired(); await c.send(new PutXCommand(x)); }'))).toBe(0);
    expect(one(`const put = () => c.send(new PutXCommand({}));\n${loop('', '{ cache.delete(x); new PasteableAwsCommand(x); }')}`)).toBe(0);
    const cb = (name: string): string =>
      `async function f(opts: { ${name}: () => Promise<void> }) {\n  for (;;) { await opts.${name}(); }\n}`;
    expect(one(cb('send'))).toBe(1);
    expect(one(cb('readStatus'))).toBe(0);
    const method = 'async function put(this: P) {\n  await c.send(new PutXCommand({}));\n}\n';
    const caller = 'async function f(this: P) {\n  for (const x of xs) { await this.put(x); }\n}\n';
    expect(one(method + caller)).toBe(1);
    const external = externalWriters([imports + method, caller]);
    expect(uncheckedWrites(caller, undefined, external)).toHaveLength(1);
    expect(uncheckedWrites(caller.replace(/\bP\b/g, 'Q'), undefined, external)).toHaveLength(0);
    expect(
      one(loop('', '{ try { await w(); } catch (e) { throwIfDeadlineExpired(e); throw e; } await c.send(new PutXCommand(x)); }'))
    ).toBe(1);
    const kept = 'async function put(this: P) {\n  for (const x of xs) { await c.send(new PutXCommand(x)); }\n}\nasync function g(this: P) {\n  await continueAfterDeadline(() => this.put());\n}\n';
    expect(one(kept)).toBe(0);
    expect(uncheckedWrites(imports + kept, undefined, undefined, () => true)).toHaveLength(1);
    for (const handler of ['await x(); throwIfDeadlineExpired(e);', 'await deadlineRetrySleep(100, e);']) {
      expect(one(loop('', `{ try { await w(); } catch (e) { ${handler} } await c.send(new PutXCommand(x)); }`))).toBe(1);
    }
    const exported =
      imports + 'export async function put() {\n  for (const x of xs) { await c.send(new PutXCommand(x)); }\n}\nasync function g() {\n  await continueAfterDeadline(() => put());\n}\n';
    for (const use of [
      "import { put } from './a.js';\nawait put();",
      "import { put as aliased } from './a.js';\nawait aliased();",
      "import { put } from './a.js';\nawait put.call(p);",
    ]) {
      const index = callIndex(new Map([['a', exported], ['b', use]]));
      expect(uncheckedWrites(exported, undefined, undefined, calledElsewhereOf('a', index))).toHaveLength(1);
    }
  });

  it('the restore scan reads every shape it claims (synthetic)', () => {
    const imports =
      "import { AttachXCommand, DetachXCommand, PutXCommand } from '@aws-sdk/client-x';\n";
    const open = (code: string): number => restoreHalves(imports + code).filter((h) => !h.kept).length;
    const compensation = 'async function f() {\n  try { await c.send(new PutXCommand({})); } catch (e) { %; throw e; }\n}';
    expect(open(compensation.replace('%', 'await c.send(new PutXCommand({}))'))).toBe(1);
    expect(open(compensation.replace('%', 'await continueAfterDeadline(() => c.send(new PutXCommand({})))'))).toBe(0);
    const inverse = 'async function f() {\n  await c.send(new DetachXCommand({}));\n  await update();\n  %;\n}';
    expect(open(inverse.replace('%', 'await c.send(new AttachXCommand({}))'))).toBe(1);
    expect(open(inverse.replace('%', 'await continueAfterDeadline(() => c.send(new AttachXCommand({})))'))).toBe(1);
    const swap =
      'async function f() {\n  const detach = () => c.send(new DetachXCommand({}));\n  const attach = async () => { await c.send(new AttachXCommand({})); };\n  await %;\n}';
    expect(open(swap.replace('%', 'runSwap({ what: "x", first: detach, second: attach })'))).toBe(0);
    expect(open(swap.replace('%', 'detach(); await attach()'))).toBe(1);
    expect(
      open(
        'async function f() {\n await c.send(new DetachXCommand({}));\n await runSwap({ what: "x", first: async () => {}, second: async () => { await c.send(new AttachXCommand({})); } });\n}'
      )
    ).toBe(1);
    expect(
      open(
        swap.replace('%', 'other;\n  if (other) { await detach(); await attach(); return; }\n  await runSwap({ what: "x", first: detach, second: attach })')
      )
    ).toBe(1);
    expect(
      open(
        'async function f() {\n  if (old) { await c.send(new DetachXCommand({})); }\n  await update();\n  await c.send(new AttachXCommand({}));\n}'
      )
    ).toBe(1);
    expect(
      open(
        swap.replace('%', 'other;\n  if (other) { await detach(); } else { await runSwap({ what: "x", first: detach, second: attach }); }')
      )
    ).toBe(0);
    expect(
      open(swap.replace('%', 'other;\n  if (other) { await detach(); }\n  await runSwap({ what: "x", first: detach, second: attach })'))
    ).toBe(1);
    expect(
      open(swap.replace('%', 'other;\n  if (other) { await attach(); return; }\n  await runSwap({ what: "x", first: detach, second: attach })'))
    ).toBe(0);
    const named = 'const reattach = () => c.send(new PutXCommand({}));\nasync function f() {\n  await update();\n  %;\n}';
    expect(open(named.replace('%', 'await reattach()'))).toBe(1);
    expect(open(named.replace(/reattach/g, 'reEnableProtection').replace('%', 'await reEnableProtection()'))).toBe(1);
    expect(open(named.replace('%', 'await continueAfterDeadline(() => reattach())'))).toBe(0);
  });

  it('only runSwap defers Ctrl-C (go-to-k/cdkd#8837)', () => {
    const callers = sourceFiles()
      .filter((file) => /\bdeferInterrupts\b/.test(stripComments(readFileSync(file, 'utf8'))))
      .map(rel)
      .sort();
    expect(callers).toEqual([
      'src/deployment/resource-deadline.ts',
      'src/provisioning/interrupt-watch.ts',
    ]);
  });

  it('every caller-finished swap is finished, and only such a swap is (go-to-k/cdkd#8837)', () => {
    const owners = Object.fromEntries(
      sourceFiles()
        .map((file) => [rel(file), [...stripComments(readFileSync(file, 'utf8')).matchAll(/\bcallerFinishes:\s*true\b/g)].length] as const)
        .filter(([, count]) => count > 0)
        .sort(([a], [b]) => a.localeCompare(b))
    );
    expect(owners).toEqual(
      Object.fromEntries(
        Object.entries(CALLER_FINISHES)
          .map(([file, { count }]) => [file, count] as const)
          .sort(([a], [b]) => a.localeCompare(b))
      )
    );
    const finishers = new Set(Object.values(CALLER_FINISHES).map((v) => v.finisher));
    const mentions = new Map<string, number>();
    const aliased: string[] = [];
    for (const file of sourceFiles()) {
      if (rel(file) === 'src/deployment/resource-deadline.ts') continue;
      const text = stripComments(readFileSync(file, 'utf8'));
      if (/\b(?:finishSwap|finishCallerSwap)\s+as\b/.test(text)) aliased.push(rel(file));
      if (/\bfinishCallerSwap\b/.test(text) && !finishers.has(rel(file))) aliased.push(rel(file));
      const calls = [...text.matchAll(/\b(?:finishSwap|finishCallerSwap)\s*(?:<[^>(]*>)?\(/g)].length;
      if (calls > 0) mentions.set(rel(file), calls);
    }
    expect(aliased).toEqual([]);
    expect(Object.fromEntries([...mentions].sort())).toEqual(Object.fromEntries(Object.entries(FINISHES).sort()));
    for (const { finisher } of Object.values(CALLER_FINISHES)) {
      if (finisher !== null) expect(FINISHES[finisher] ?? 0).toBeGreaterThan(0);
    }
  });

  it('every SDK command is imported in a shape the scans read', () => {
    const refused: string[] = [];
    let named = 0;
    for (const file of sourceFiles()) {
      const text = stripComments(readFileSync(file, 'utf8'));
      named += sdkCommandNames(text).size;
      const shapes = [
        /\bimport\s*\*\s*as\s+\w+\s+from\s*['"]@aws-sdk\//g,
        /\b(?:const|let|var)\s+\w+\s*=\s*await\s+import\(\s*['"]@aws-sdk\//g,
        /\bimport\(\s*['"]@aws-sdk\/[^'"]+['"]\s*\)\.\w+Command\b/g,
      ];
      for (const re of shapes) for (const m of text.matchAll(re)) refused.push(`${rel(file)}: ${m[0]}`);
      for (const m of text.matchAll(
        /(?:import\s*(?:type\s*)?\{([^}]*)\}\s*from\s*|\{([^}]*)\}\s*=\s*await\s+import\(\s*)['"]([^'"]+)['"]/g
      )) {
        if (m[3]!.startsWith('@aws-sdk/')) {
          for (const n of (m[1] ?? m[2])!.matchAll(/(?<!\btype\s+)\b(\w+Command)\s*(?:\bas\s+|:\s*)(\w+)\b/g))
            if (!n[2]!.endsWith('Command')) refused.push(`${rel(file)}: ${n[1]} as ${n[2]}`);
          continue;
        }
        for (const n of (m[1] ?? m[2])!.matchAll(/\b([A-Z]\w*Command)\b/g))
          if (n[1] !== 'PasteableAwsCommand') refused.push(`${rel(file)}: ${n[1]} from ${m[3]}`);
      }
    }
    expect(named).toBeGreaterThanOrEqual(1000);
    expect(refused).toEqual([]);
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

  it('every two-half swap is listed with a reason', () => {
    const found = count(/\brunSwap\(/g);
    found.delete('src/deployment/resource-deadline.ts');
    expect(Object.fromEntries([...found].sort())).toEqual(Object.fromEntries(Object.entries(asCounts(SWAPS)).sort()));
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
