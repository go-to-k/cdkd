import { describe, it, expect } from 'vite-plus/test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, relative, sep } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..', '..', '..');

function sourceFiles(): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (name.endsWith('.ts') && !name.endsWith('.d.ts')) out.push(path);
    }
  };
  walk(join(repoRoot, 'src'));
  return out.sort();
}

const rel = (path: string): string => relative(repoRoot, path).split(sep).join('/');
const RETAIN_DECISION =
  /=== 'Retain'|case 'Retain':|"Retain"|!== 'Delete'|shouldRetainResource\(|rollbackRetainsNewResource\(|effectiveDeletionPolicy\(|retainOld|retainedOldOnReplacement/g;

// Retain decisions per file: a new arm in a covered file changes its count. Review the arm (keep
// its key through the choke point, or record why it drops no key record), then update the count.
const DECISIONS: Record<string, number> = {
  'src/analyzer/destructive-changes.ts': 2,
  'src/analyzer/undecided-gates.ts': 2,
  'src/cli/commands/destroy-runner/child-records.ts': 1,
  'src/cli/commands/destroy-runner/delete-resource.ts': 2,
  'src/cli/commands/destroy-runner/helpers.ts': 2,
  'src/cli/commands/destroy-runner/ledger-only-creates.ts': 1,
  'src/cli/commands/destroy-runner/run.ts': 2,
  'src/cli/commands/destroy-runner/unsettled-marker.ts': 2,
  'src/cli/commands/import/deployed-only.ts': 3,
  'src/cli/commands/rollback/preview-holds.ts': 1,
  'src/deployment/cc-create-keys.ts': 1,
  'src/deployment/deploy-engine/delete.ts': 2,
  'src/deployment/deploy-engine/deploy-flow/change-summary.ts': 1,
  'src/deployment/deploy-engine/deploy-flow/destroy-unsettled.ts': 1,
  'src/deployment/deploy-engine/deploy-flow/plan-checks.ts': 1,
  'src/deployment/deploy-engine/execute/cleanup-removals.ts': 1,
  'src/deployment/deploy-engine/execute/force-quit-flush.ts': 1,
  'src/deployment/deploy-engine/execute/helpers.ts': 2,
  'src/deployment/deploy-engine/execute/provision-node.ts': 1,
  'src/deployment/deploy-engine/observed-capture.ts': 2,
  'src/deployment/deploy-engine/replacement/cleanup-old-id.ts': 2,
  'src/deployment/deploy-engine/replacement/create-first.ts': 8,
  'src/deployment/deploy-engine/replacement/delete-replaced.ts': 1,
  'src/deployment/deploy-engine/replacement/in-update-repoint.ts': 3,
  'src/deployment/deploy-engine/replacement/run-state.ts': 2,
  'src/deployment/deploy-engine/update-in-place.ts': 7,
  'src/deployment/deploy-engine/update-in-place/repoint-on-copy.ts': 1,
  'src/deployment/deploy-engine/update-in-place/retain-on-replace.ts': 1,
  'src/deployment/deploy-engine/update-in-place/replace-fallback.ts': 13,
  'src/deployment/deploy-engine/update-replace.ts': 5,
  'src/deployment/deploy-engine/update-replace/create-first.ts': 7,
  'src/deployment/deploy-engine/update-replace/recreate.ts': 3,
  'src/deployment/kept-in-history.ts': 1,
  'src/deployment/recreate-target-readers.ts': 1,
  'src/deployment/refused-in-place-updates.ts': 2,
  'src/deployment/replace-resource-targets.ts': 1,
  'src/deployment/rollback-executor/in-update-repoint.ts': 4,
  'src/deployment/rollback-executor/journaled-orphans/success-rule.ts': 1,
  'src/deployment/rollback-executor/left-live-seed.ts': 1,
  'src/deployment/rollback-executor/listed-copy-readers.ts': 1,
  'src/deployment/rollback-executor/messages.ts': 2,
  'src/deployment/rollback-executor/newer-readers-preflight.ts': 1,
  'src/deployment/rollback-executor/orphan-identity.ts': 1,
  'src/deployment/rollback-executor/plan.ts': 1,
  'src/deployment/rollback-executor/plan/classify.ts': 4,
  'src/deployment/rollback-executor/plan/failed-ops.ts': 4,
  'src/deployment/rollback-executor/replay-failed-replaced-deleted.ts': 1,
  'src/deployment/rollback-executor/replay-failed-skips.ts': 1,
  'src/deployment/rollback-executor/replay-failed.ts': 1,
  'src/deployment/rollback-executor/replay-moved-id-cleanup.ts': 1,
  'src/deployment/rollback-executor/replay-moved-id-readopt.ts': 1,
  'src/deployment/rollback-executor/plan/new-copy-readers.ts': 3,
  'src/deployment/rollback-executor/replay-reverse-replacement.ts': 5,
  'src/deployment/rollback-executor/replay-reverse-replacement/failures.ts': 1,
  'src/deployment/rollback-executor/replay-reverse-replacement/finish.ts': 2,
  'src/deployment/rollback-executor/replay-reverse-replacement/recreate.ts': 2,
  'src/deployment/rollback-executor/replay-revert.ts': 5,
  'src/deployment/rollback-executor/retained-copies.ts': 1,
  'src/deployment/stack-records-scope.ts': 5,
  'src/deployment/superseded-resources.ts': 1,
  'src/provisioning/providers/acm-certificate/update.ts': 1,
  'src/provisioning/providers/apigateway-provider.ts': 1,
  'src/provisioning/providers/apigateway/resource-deployment.ts': 2,
  'src/provisioning/providers/ec2/dispatch.ts': 1,
  'src/provisioning/providers/ec2/route.ts': 1,
  'src/provisioning/providers/ec2/sg-ingress-update.ts': 3,
  'src/provisioning/providers/ecs/service-removal-keep.ts': 1,
  'src/provisioning/providers/iam-managed-policy/update.ts': 1,
  'src/provisioning/providers/iam-role/update.ts': 1,
  'src/provisioning/providers/pipes/key-referent-detach.ts': 1,
  'src/provisioning/providers/route53/record-holder.ts': 1,
  'src/provisioning/providers/route53/record-set.ts': 1,
  'src/provisioning/providers/sns-subscription-provider.ts': 2,
  'src/state/kept-access-keys.ts': 1,
  'src/state/recorded-policies.ts': 1,
  'src/types/resource/contexts.ts': 1,
  'src/types/resource/results.ts': 2,
  'src/types/state/helpers.ts': 2,
};
const CHOKE_POINT = /keepRetainedAccessKeys\(|noteRetainedResource\(/;

// Every src file deciding to keep a resource either keeps access keys through the choke point,
// or is reviewed here: it drops or overwrites no AccessKey record on that decision.
const REVIEWED: Record<string, string> = {
  'src/cli/commands/rollback/preview-holds.ts': 'plan text only',
  'src/state/recorded-policies.ts': 'reads a recorded policy; the delete sites act on it',
  'src/analyzer/destructive-changes.ts': 'plan warnings only',
  'src/analyzer/undecided-gates.ts': 'plan warnings only',
  'src/cli/commands/destroy-runner/child-records.ts': 'nested stack rows only',
  'src/cli/commands/destroy-runner/delete-resource.ts':
    'collects the kept record; under-lock.ts keeps its key before the state goes',
  'src/cli/commands/destroy-runner/helpers.ts': 'counts and journal reads only',
  'src/cli/commands/destroy-runner/ledger-only-creates.ts': 'create-token ledger types only',
  'src/cli/commands/destroy-runner/run.ts': 'binds the writer for the destroy scope',
  'src/cli/commands/destroy-runner/unsettled-marker.ts':
    'a kept record is never suspect: it decides the marker, never drops a record',
  'src/cli/commands/import/deployed-only.ts': 'import planning; records nothing it drops',
  'src/deployment/cc-create-keys.ts': 'Cloud Control create index; no record dropped',
  'src/deployment/deploy-engine/deploy-flow/change-summary.ts': 'display only',
  'src/deployment/deploy-engine/deploy-flow/destroy-unsettled.ts':
    'a kept record is never read: only a record AWS reports gone is dropped',
  'src/deployment/deploy-engine/deploy-flow/plan-checks.ts': 'plan refusals only',
  'src/deployment/deploy-engine/execute/cleanup-removals.ts':
    'a kept record is never suspect: it decides the marker, never drops a record',
  'src/deployment/deploy-engine/execute/force-quit-flush.ts':
    'flushes a replacement the Retain arm already kept',
  'src/deployment/deploy-engine/execute/helpers.ts': 'journal classification only',
  'src/deployment/deploy-engine/execute/provision-node.ts': 'journals the Retain verdict',
  'src/deployment/deploy-engine/observed-capture.ts': 'observed baseline only',
  'src/deployment/deploy-engine/replacement/create-first.ts':
    'callers keep the old key before calling it',
  'src/deployment/deploy-engine/replacement/delete-replaced.ts':
    'a handed-over delete, not a Retain decision',
  'src/deployment/deploy-engine/replacement/in-update-repoint.ts':
    'Retain refuses the old delete, or a delete-first order, and picks the marker save; it drops or overwrites no record',
  'src/deployment/deploy-engine/replacement/run-state.ts': 'per-deploy sets',
  'src/deployment/deploy-engine/update-in-place.ts':
    'passes the policy on and refuses a delete-first order before anything is sent; retain-on-replace.ts keeps the old key',
  'src/deployment/deploy-engine/update-in-place/repoint-on-copy.ts':
    'arms the delete refusal; drops or overwrites no record',
  'src/deployment/kept-in-history.ts': 'history license reads',
  'src/deployment/recreate-target-readers.ts': 'reader analysis only',
  'src/deployment/refused-in-place-updates.ts': 'plan refusals only',
  'src/deployment/replace-resource-targets.ts': 'plan targets only',
  'src/deployment/rollback-executor/journaled-orphans/success-rule.ts':
    'gates an EIP / KMS alias warning; the Retain arm goes on to the journaled-orphan keep',
  'src/deployment/rollback-executor/left-live-seed.ts':
    'marks a seeded Retain failed create for the journal to record; keeps or drops nothing',
  'src/deployment/rollback-executor/listed-copy-readers.ts':
    'a Retain-kept new copy is left out of a warning; it keeps or drops no record',
  'src/deployment/rollback-executor/messages.ts': 'predicates and messages',
  'src/deployment/rollback-executor/newer-readers-preflight.ts':
    "a plan's guess at the copies a newer segment's Retain policies keep; keeps or drops nothing",
  'src/deployment/rollback-executor/orphan-identity.ts': 'identity reads',
  'src/deployment/rollback-executor/plan.ts': 'planning only',
  'src/deployment/rollback-executor/plan/classify.ts': 'planning only',
  'src/deployment/rollback-executor/plan/failed-ops.ts': 'planning only',
  'src/deployment/rollback-executor/replay-failed-replaced-deleted.ts':
    'hands the policy to deleteMarkedRecreate, which keeps the made key',
  'src/deployment/rollback-executor/replay-failed-skips.ts':
    'message wording for an EIP / KMS alias record; decides no keep or drop',
  'src/deployment/rollback-executor/replay-moved-id-readopt.ts':
    'reads whether a custom resource copy was kept; the cleanup decides',
  'src/deployment/rollback-executor/plan/new-copy-readers.ts':
    'a pure verdict: a retained new copy is neither held nor listed; the replay acts on it',
  'src/deployment/rollback-executor/replay-reverse-replacement.ts':
    'refuses a Retain-pinned delete; recreate.ts keeps the key',
  'src/deployment/stack-records-scope.ts': 'survivor reads',
  'src/provisioning/providers/acm-certificate/update.ts':
    'skips its old delete; the caller keeps the key',
  'src/provisioning/providers/apigateway-provider.ts': 'a type only',
  'src/provisioning/providers/apigateway/resource-deployment.ts':
    'skips its old delete; the caller keeps the key',
  'src/provisioning/providers/ec2/dispatch.ts': 'passes the flag on to the SecurityGroupIngress update',
  'src/provisioning/providers/ec2/route.ts': 'skips its old delete; the caller keeps the key',
  'src/provisioning/providers/ec2/sg-ingress-update.ts':
    'skips its old revoke or refuses before any write; the caller keeps the key',
  'src/provisioning/providers/ecs/service-removal-keep.ts': 'ECS only',
  'src/provisioning/providers/iam-managed-policy/update.ts':
    'skips its old delete; the caller keeps the key',
  'src/provisioning/providers/iam-role/update.ts': 'skips its old delete; the caller keeps the key',
  'src/provisioning/providers/route53/record-holder.ts': 'who holds a record name only',
  'src/provisioning/providers/route53/record-set.ts':
    'skips its old record DELETE; the caller keeps the key',
  'src/provisioning/providers/sns-subscription-provider.ts':
    'skips its old unsubscribe or refuses before any write; the caller keeps the key',
  'src/types/resource/contexts.ts': 'a type only',
  'src/types/resource/results.ts': 'a type only',
  'src/provisioning/providers/pipes/key-referent-detach.ts': 'Pipes only',
  'src/types/state/helpers.ts': 'record shape helpers',
  'src/state/kept-access-keys.ts':
    "reads a journal's Retain failed create as an access key record; keeps or drops nothing itself",
};

// Choke-point calls per file: a new Retain arm or a removed keep changes a count. Review it.
const CHOKE_CALLS: Record<string, number> = {
  'src/cli/commands/destroy-runner/under-lock.ts': 1,
  'src/deployment/deploy-engine/delete.ts': 1,
  'src/deployment/deploy-engine/replacement/cleanup-old-id.ts': 1,
  'src/deployment/deploy-engine/rollback/adopt-orphans.ts': 1,
  'src/deployment/deploy-engine/update-in-place/replace-fallback.ts': 1,
  'src/deployment/deploy-engine/update-in-place/retain-on-replace.ts': 1,
  'src/deployment/deploy-engine/update-replace.ts': 1,
  'src/deployment/deploy-engine/update-replace/create-first.ts': 2,
  'src/deployment/deploy-engine/update-replace/recreate.ts': 1,
  'src/deployment/retained-readoption.ts': 1,
  'src/deployment/rollback-executor/in-update-repoint.ts': 1,
  'src/deployment/rollback-executor/replay-failed-create-retain.ts': 1,
  'src/deployment/rollback-executor/replay-failed.ts': 1,
  'src/deployment/rollback-executor/replay-moved-id-cleanup.ts': 1,
  'src/deployment/rollback-executor/replay-orphan-delete.ts': 4,
  'src/deployment/rollback-executor/replay-reverse-replacement/failures.ts': 1,
  'src/deployment/rollback-executor/replay-reverse-replacement/finish.ts': 1,
  'src/deployment/rollback-executor/replay-reverse-replacement/recreate.ts': 1,
  'src/deployment/rollback-executor/replay-revert.ts': 1,
  'src/deployment/rollback-executor/retained-copies.ts': 1,
  'src/deployment/stack-access-keys.ts': 1,
  'src/deployment/superseded-resources.ts': 1,
  'src/provisioning/providers/create-token-ledger.ts': 2,
};

// The only removals that skip the kept-key carry-over: a whole-stack `state orphan` (forgets) and
// the journal's own writers after they kept the keys.
const FORGETS: Record<string, number> = {
  'src/cli/commands/state/orphan.ts': 2,
  'src/state/s3-state-backend/rollback-journal.ts': 4,
  'src/state/s3-state-backend/state-record.ts': 1,
};

// The only writers of a stack's `retained.json`.
const RETAINED_WRITERS = new Set([
  'src/state/s3-state-backend.ts',
  'src/state/s3-state-backend/markers.ts',
  'src/deployment/retained-readoption.ts',
  // `cdkd state orphan` lets the whole stack go, its kept list included.
  'src/cli/commands/state/orphan.ts',
]);

describe('kept access key sites (#8841)', () => {
  const files = sourceFiles().map((path) => ({ path: rel(path), text: readFileSync(path, 'utf8') }));

  it('pins the count of Retain decisions in every deciding file', () => {
    const counted = Object.fromEntries(
      files
        .map((f) => [f.path, f.text.match(RETAIN_DECISION)?.length ?? 0] as const)
        .filter(([, n]) => n > 0)
    );
    expect(counted).toEqual(DECISIONS);
  });

  it('every Retain decision keeps keys through the choke point or is reviewed', () => {
    const decides = (text: string): boolean => (text.match(RETAIN_DECISION)?.length ?? 0) > 0;
    const deciding = files.filter((f) => decides(f.text));
    expect(deciding.length).toBeGreaterThan(40);
    const unreviewed = deciding
      .filter((f) => !CHOKE_POINT.test(f.text) && REVIEWED[f.path] === undefined)
      .map((f) => f.path);
    expect(unreviewed).toEqual([]);
    const stale = Object.keys(REVIEWED).filter((path) => {
      const f = files.find((x) => x.path === path);
      return f === undefined || !decides(f.text) || CHOKE_POINT.test(f.text);
    });
    expect(stale).toEqual([]);
  });

  it('pins the choke-point calls and the kept-key forgets per file', () => {
    const count = (re: RegExp) =>
      Object.fromEntries(
        files.map((f) => [f.path, f.text.match(re)?.length ?? 0] as const).filter(([, n]) => n > 0)
      );
    expect(count(/keepRetainedAccessKeys\(|noteRetainedResource\(/g)).toEqual(CHOKE_CALLS);
    expect(count(/forgetKeptKeys: true|keysKept: (?:true|journal !== null)/g)).toEqual(FORGETS);
  });

  it('only the reviewed modules write retained.json', () => {
    const writers = files.filter((f) => /saveRetainedResources\(/.test(f.text)).map((f) => f.path);
    expect(writers.length).toBeGreaterThan(0);
    expect(writers.filter((path) => !RETAINED_WRITERS.has(path))).toEqual([]);
  });

  it('the in-memory note and the raw write are reachable only through the choke point', () => {
    const scope = files.find((f) => f.path === 'src/deployment/stack-access-keys.ts')!.text;
    expect(scope).toContain('export async function keepRetainedAccessKeys(');
    expect(scope).not.toMatch(/export (async )?function (persistRetainedAccessKey|noteRetainedAccessKey)/);
    const others = files.filter(
      (f) => f.path !== 'src/deployment/stack-access-keys.ts' && /\.retained\.add\(|\.kept\.add\(/.test(f.text)
    );
    expect(others.map((f) => f.path)).toEqual([]);
  });
});
