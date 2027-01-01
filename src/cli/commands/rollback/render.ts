import { isCustomResourceType } from '../../../deployment/export-change-guard.js';
import type { RollbackOptions } from './options.js';
import { isIamRoleArn } from '../../../utils/role-arn.js';
import { logicalIdShown, resourceTypeShown } from '../../../provisioning/composite-id.js';
import {
  cdkdRemedy,
  pasteableCommand,
  type PasteableCommand,
  plainOrDescribed,
  withheldTargetClause,
  proseQuoted,
} from '../../../utils/pasteable-command.js';
import { getLogger } from '../../../utils/logger.js';
import { refusesFinalSnapshot } from '../../../provisioning/final-snapshot.js';
import {
  displacedOpClause,
  displacedPhysicalIdShown,
  type DisplacedOp,
} from '../../../deployment/nested-child-journal.js';
import { confirmOrRefuse } from '../confirm-prompt.js';
import {
  isJournaledOrphan,
  isReplacementOrphan,
  replacementNeverSwapped,
  resolveReplacementOldType,
  type FailedOperation,
  type RollbackPlanItem,
  type FailedOpPlanItem,
} from '../../../deployment/rollback-executor.js';
import { type ImportedResourceMark } from '../../../types/rollback-journal.js';
import {
  displayIdent,
  displaySafe,
  isPasteableIdent,
  ROLE_ARN_MAX_CODE_POINTS,
  safeMsg,
  STACK_REF_MAX_CODE_POINTS,
} from '../../../utils/display-safe.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { customResourcesFailedWithoutApp } from '../../../local/custom-resource-runtime-gate.js';
import {
  forgetRevertRefusals,
  nestedRevertsRefusedAsInvalid,
  permanentRevertFailures,
  revertsRefusedAsInvalid,
} from '../../../deployment/rollback-executor/invalid-refusals.js';
import { dropFailedHint } from '../../../deployment/rollback-executor/journaled-orphans.js';
import {
  earlyDeleteWhen,
  earlyDeletedOld,
} from '../../../deployment/rollback-executor/early-deleted-old.js';
import { typeHasHiddenIds } from '../../../deployment/physical-id-classes.js';
import { recreatesDeletedOld } from '../../../deployment/rollback-executor/plan.js';
import { movedIdLeftForCleanup } from '../../../deployment/rollback-executor/plan/classify.js';
import { plannedNewCopy } from '../../../deployment/rollback-executor/plan/new-copy.js';
import {
  createRefusedForTakenName,
  nameTakenCreateNote,
} from '../../../deployment/rollback-executor/plan/name-taken-create.js';

type RunFlags = Pick<RollbackOptions, 'revertFailed' | 'orphan'>;

/**
 * Must repeat the run's flags: without `--revert-failed` a re-run leaves the failed ops this one
 * kept and ends clean, and without `--orphan` it reverts what the user left out.
 */
function rollbackCommand(stackName: string, flags: RunFlags): PasteableCommand {
  return pasteableCommand(
    'cdkd rollback',
    [
      { value: stackName, hole: 'stack', opts: { plainIdent: true } },
      ...(flags.orphan ?? []).map(
        (id) =>
          ({ flag: '--orphan', value: id, hole: 'logical id', opts: { plainIdent: true } }) as const
      ),
    ],
    flags.revertFailed === true ? ['--revert-failed'] : []
  );
}

export function rerunRollback(stackName: string, flags: RunFlags = {}): string {
  const rerun = rollbackCommand(stackName, flags);
  return (
    withheldTargetClause(rerun, 'stack', 'cdkd rollback', "This stack's name") +
    `\nRe-run with: ${rerun.command}`
  );
}

export function failedRollbackTail(
  stackName: string,
  region: string,
  failedOrphanIds: readonly string[],
  totalFailures: number,
  flags: RunFlags = {}
): string {
  const emulatorFailures = customResourcesFailedWithoutApp();
  const drop = dropFailedHint(stackName, region, failedOrphanIds);
  const refused = revertsRefusedAsInvalid(stackName, region);
  const permanent = permanentRevertFailures(stackName, region);
  const nested = nestedRefusalsProse(nestedRevertsRefusedAsInvalid(stackName, region));
  forgetRevertRefusals(stackName, region);
  if (emulatorFailures.length === 0 && refused.length > 0) {
    const wayOut = refusedRevertsWayOut(stackName, refused, flags);
    return permanent >= totalFailures
      ? '.' + wayOut.prose + nested + drop + wayOut.lines
      : ' — re-run the rollback to retry.' +
          wayOut.prose +
          nested +
          drop +
          wayOut.lines +
          rerunRollback(stackName, flags);
  }
  if (emulatorFailures.length === 0 && permanent > 0 && permanent >= totalFailures) {
    return '.' + nested + drop + refusedRevertsWayOut(stackName, []).deployLine;
  }
  if (emulatorFailures.length === 0) {
    return (
      ' — re-run the rollback to retry.' +
      nested +
      drop +
      (nested === '' ? '' : refusedRevertsWayOut(stackName, []).deployLine) +
      rerunRollback(stackName, flags)
    );
  }
  const forward = deployForwardForEmulatorCustomResources(stackName, emulatorFailures);
  return '.' + forward.prose + drop + forward.line;
}

export function refusedRevertsWayOut(
  stackName: string,
  refused: readonly string[],
  flags: RunFlags = {}
): { prose: string; lines: string; deployLine: string } {
  const stack = { value: stackName, hole: 'stack', opts: { plainIdent: true } } as const;
  const deploy = pasteableCommand('cdkd deploy', [stack]);
  const orphan = rollbackCommand(stackName, {
    ...flags,
    orphan: [...new Set([...(flags.orphan ?? []), ...refused])],
  });
  const one = refused.length === 1;
  const prose =
    ` AWS refused the revert of ${refused.map((id) => plainOrDescribed(id, 'logical id')).join(', ')} ` +
    `as an invalid request, and a re-run sends the same request. Fix forward with a deploy ` +
    `of the version you want to keep, or leave ${one ? 'it' : 'them'} as the failed deploy made ` +
    `${one ? 'it' : 'them'} with --orphan, which keeps any resource the rollback created that ` +
    `${one ? 'it still uses' : 'they still use'}.` +
    withheldTargetClause(deploy, 'stack', 'cdkd deploy', "This stack's name");
  return {
    prose,
    lines: `\nFix forward with: ${deploy.command}\nOr orphan with: ${orphan.command}`,
    deployLine: `\nFix forward with: ${deploy.command}`,
  };
}

function nestedRefusalsProse(
  children: ReadonlyArray<{
    readonly childStackName: string;
    readonly logicalIds: readonly string[];
  }>
): string {
  return children
    .map(
      ({ childStackName, logicalIds }) =>
        ` In nested stack ${plainOrDescribed(childStackName, 'nested stack name')}, AWS refused the revert of ` +
        `${logicalIds.map((id) => plainOrDescribed(id, 'logical id')).join(', ')} as an invalid request, ` +
        `which a re-run sends again: fix forward with a deploy of the top-level stack.`
    )
    .join('');
}

/**
 * Rollback's emulator runtime always fails CDK provider functions (also with
 * --no-local-custom-resources), so advise a deploy forward, not a re-run.
 */
export function deployForwardForEmulatorCustomResources(
  stackName: string,
  logicalIds: readonly string[]
): { prose: string; line: string } {
  const deploy = pasteableCommand('cdkd deploy', [
    { value: stackName, hole: 'stack', opts: { plainIdent: true } },
  ]);
  const named = logicalIds.map((id) => plainOrDescribed(id, 'logical id')).join(', ');
  const prose =
    ` Custom resource(s) ${named} failed in AWS Emulator's own Lambda runtime, which cdkd ` +
    `rollback uses because it never reads the CDK app, so a re-run fails the same way. Deploy ` +
    `forward instead, from the app's directory with the version you want to keep (Docker ` +
    `running), which runs the handlers locally.` +
    withheldTargetClause(deploy, 'stack', 'cdkd deploy', "This stack's name");
  return { prose, line: `\nDeploy forward with: ${deploy.command}` };
}

/**
 * Backend messages re-spell the stack and region, so withhold the whole text unless both are
 * plain: padding can forge a `Re-run with:` row.
 */
export function backendErrorText(error: unknown, stackName: string, region: string): string {
  if (!isPasteableIdent(stackName) || !isPasteableIdent(region)) {
    return 'its error text names a stack or region that is not a plain identifier, so it is not shown';
  }
  return displaySafe(describeAwsFailure(error).detail);
}

/**
 * safeStack keeps interior spaces, so name only pasteable identifiers here: padding can wrap into
 * a forged `Re-run with:` row.
 */
export function stackRegionShown(stackName: string, region: string): string {
  return `${plainOrDescribed(stackName, 'stack name')} (${plainOrDescribed(region, 'region')})`;
}

export function stackRegionIsPlain(stackName: string, region: string): boolean {
  return isPasteableIdent(stackName) && isPasteableIdent(region);
}

export function nestedNameDescribedNote(): string {
  return (
    "(The nested stack's name is not a plain identifier, so it is described, not named; " +
    `list the records as stored with ${proseQuoted(cdkdRemedy('cdkd state list', '--long'))}.)`
  );
}

export function stackRegionDescribedNote(): string {
  return (
    '  (The stack name or region is not a plain identifier, so it is described, not named; ' +
    `list the records as stored with ${proseQuoted(cdkdRemedy('cdkd state list', '--long'))}.)`
  );
}

export function snapshotNote(
  resourceType: string,
  effectiveProvisionedBy: 'sdk' | 'cc-api' | undefined,
  skipFinalSnapshot: boolean,
  properties?: Record<string, unknown>
): string {
  if (skipFinalSnapshot) {
    return 'DeletionPolicy Snapshot — NO final snapshot (--skip-final-snapshot)';
  }
  if (refusesFinalSnapshot(resourceType, effectiveProvisionedBy, properties)) {
    return (
      'DeletionPolicy Snapshot — cdkd cannot snapshot this resource; the rollback will ' +
      'REFUSE it (re-run with --skip-final-snapshot to delete without one)'
    );
  }
  if (resourceType === 'AWS::RDS::DBInstance') {
    return (
      'DeletionPolicy Snapshot — final snapshot, then delete (none for a read replica ' +
      'or cluster member, as in CloudFormation)'
    );
  }
  return 'DeletionPolicy Snapshot — final snapshot, then delete';
}

/**
 * Display only, never for lookup keys or free-form error text (use displaySafe). Callers add no
 * quotes: a `'` in the value would close them.
 */
export function safe(value: unknown): string {
  return displayIdent(value);
}

/**
 * Nested stack names (`~<logicalId>` per level) legitimately exceed displayIdent's 255 default;
 * cutting one breaks copy-paste commands.
 */
export function safeStack(value: unknown): string {
  return displayIdent(value, { maxCodePoints: STACK_REF_MAX_CODE_POINTS });
}

/** IAM role ARNs reach 613 characters, past displayIdent's 255 default. */
export function safeRoleArn(value: unknown): string {
  return displayIdent(value, { maxCodePoints: ROLE_ARN_MAX_CODE_POINTS });
}

export function roleArnNote(
  roleArn: string | undefined,
  options: Pick<RollbackOptions, 'roleArn'>,
  logger: { info(message: string): void }
): void {
  if (!roleArn || options.roleArn) return;
  const roleArnIsPlain = isIamRoleArn(roleArn) && safeRoleArn(roleArn) === roleArn;
  logger.info(
    (roleArnIsPlain
      ? safeMsg`Note: the failed deploy ran with --role-arn ${safeRoleArn(roleArn)}; `
      : `Note: the failed deploy ran with --role-arn and a role ARN that is not a plain ` +
        `identifier (read it from the rollback journal); `) +
      `this rollback is running with ambient credentials (pass --role-arn to match).`
  );
}

/** Use words, not `->`: pasted into a shell, `>` redirects. */
export function replacementTypes(op: RollbackPlanItem['op']): string {
  const routing = resolveReplacementOldType(op);
  return routing.ok && routing.oldType !== op.resourceType
    ? `from ${safe(op.resourceType)} to ${safe(routing.oldType)}`
    : safe(op.resourceType);
}

function earlyDeleteNote(op: RollbackPlanItem['op']): string {
  const routing = resolveReplacementOldType(op);
  const early = routing.ok ? earlyDeletedOld(op, routing.oldType) : undefined;
  return early === undefined
    ? ''
    : ` — the deploy ${earlyDeleteWhen(early)}: what AWS held for it beyond its recorded properties is not restored`;
}

export function actionLabel(
  item: RollbackPlanItem,
  skipFinalSnapshot: boolean,
  /** Inside a nested stack's revert, where only re-deploying the top-level stack helps. */
  nested = false
): string {
  const { op, action, replacement } = item;
  const rep = replacement ? ' [replacement occurred, best-effort revert]' : '';
  if (
    item.keptNewKeyCommand !== undefined &&
    (action === 'reverse-replacement' || action === 'reverse-replacement-readopt')
  ) {
    const stays = item.keyStaysForReaders ?? [];
    if (stays.length > 0) {
      const named = stays.map((id) => logicalIdShown(id)).join(', ');
      return (
        `  - reverse-replace ${logicalIdShown(op.logicalId)} (${replacementTypes(op)}) ` +
        `[KEEP the new key as the stack's key and do not restore the old one: ${named} ` +
        `cannot be rolled back (${stays.length === 1 ? 'it' : 'each'} may hold the new key's ` +
        `secret, and cdkd never stores the old one), so this rollback fails for ` +
        `${stays.length === 1 ? 'it' : 'them'}. Fix forward with ` +
        `${proseQuoted(cdkdRemedy('cdkd deploy'), '`')}, which finishes the rotation, or re-run ` +
        `with ${stays.map((id) => `--orphan ${plainOrDescribed(id, 'logical id')}`).join(' ')} ` +
        `to restore the old key and keep the new one for its readers]`
      );
    }
    return (
      `  - reverse-replace ${logicalIdShown(op.logicalId)} (${replacementTypes(op)}) ` +
      `[restore the old key; KEEP the new key, which a resource this deploy started updating ` +
      `may hold — delete it once nothing uses it: ${item.keptNewKeyCommand}. IAM allows two ` +
      `keys per user, so the next rotation fails until it is deleted]`
    );
  }
  switch (action) {
    case 'delete':
      return `  - delete   ${safe(op.logicalId)} (${safe(op.resourceType)})${rep}`;
    case 'delete-with-final-snapshot':
      return (
        `  - delete   ${logicalIdShown(op.logicalId)} (${resourceTypeShown(op.resourceType)}) ` +
        `[${snapshotNote(op.resourceType, item.effectiveProvisionedBy, skipFinalSnapshot, op.properties)}]`
      );
    case 'orphan-retain':
      return `  - orphan   ${safe(op.logicalId)} (${safe(op.resourceType)}) [DeletionPolicy Retain — left in AWS]`;
    case 'orphan-flag':
      return `  - orphan   ${safe(op.logicalId)} (${safe(op.resourceType)}) [--orphan]`;
    case 'revert':
      if (movedIdLeftForCleanup(op)) {
        return (
          `  - revert   ${safe(op.logicalId)} (${safe(op.resourceType)}) ` +
          `[back to its old physical id, by an Update only if it was already sent its Delete or a later deploy changed it; the new one is deleted by the end of the rollback, ` +
          `unless its policy, a reader or an older failed deploy keeps it]`
        );
      }
      return `  - revert   ${safe(op.logicalId)} (${safe(op.resourceType)})${rep}${movedIdNote(op.resourceType)}`;
    case 'restore-policies':
      return `  - revert   ${safe(op.logicalId)} (${safe(op.resourceType)}) [DeletionPolicy / UpdateReplacePolicy only, in state; no AWS write]`;
    case 'reverse-replacement':
      if (op.oldResourceMaySurvive !== undefined) {
        return (
          `  - reverse-replace ${safe(op.logicalId)} (${replacementTypes(op)}) ` +
          `[the deploy did not confirm deleting the old resource: re-create it if AWS reports it ` +
          `gone, ` +
          (op.oldResourceMaySurvive === 'kept'
            ? `re-adopt it if AWS still has it (its delete was refused or never sent), `
            : op.oldResourceMaySurvive === 'deferred'
              ? `re-adopt it if AWS still has it (its delete waits for the deploy to succeed), `
              : `REFUSED if AWS still has it (its delete may still be running, or only partly ran), `) +
          `REFUSED if cdkd cannot tell; ` +
          (item.retainsNewResource
            ? `new one RETAINED (UpdateReplacePolicy: Retain) and left untracked]`
            : `delete new]`)
        );
      }
      return item.retainsNewResource
        ? `  - reverse-replace ${safe(op.logicalId)} (${replacementTypes(op)}) ` +
            `[re-create old resource; new one RETAINED (UpdateReplacePolicy: Retain) and left ` +
            `untracked — REFUSED instead if the re-create collides with the name the retained ` +
            `resource still holds${earlyDeleteNote(op)}]`
        : `  - reverse-replace ${safe(op.logicalId)} (${replacementTypes(op)}) [re-create old resource, delete new${earlyDeleteNote(op)}]`;
    case 'reverse-replacement-readopt':
      return item.retainsNewResource
        ? `  - reverse-replace ${safe(op.logicalId)} (${replacementTypes(op)}) ` +
            `[re-adopt retained old resource; new one RETAINED (UpdateReplacePolicy: Retain) and left untracked]`
        : `  - reverse-replace ${safe(op.logicalId)} (${replacementTypes(op)}) [delete new, re-adopt retained old resource]`;
    case 'unrecoverable-delete':
      return `  - (cannot restore) ${safe(op.logicalId)} (${safe(op.resourceType)}) — was DELETED, unrecoverable`;
    case 'skip-mismatch':
      return `  - skip     ${safe(op.logicalId)} (${safe(op.resourceType)}) — physical id changed, or only an earlier run re-created it; needs manual attention`;
    case 'skip-absent':
      return `  - skip     ${safe(op.logicalId)} (${safe(op.resourceType)}) — no longer in state`;
    case 'refuse-stale-update':
      return (
        `  - (REFUSED) ${safe(op.logicalId)} (${safe(op.resourceType)}) — its record holds another ` +
        `copy a later attempt left: the rollback stops here and keeps the journal; ` +
        (nested
          ? `re-deploy the top-level stack`
          : `run ${cdkdRemedy('cdkd deploy')}, or pass --orphan for it`)
      );
    case 'refuse-replacement-routing': {
      const routing = resolveReplacementOldType(op);
      return (
        `  - (REFUSED) ${safe(op.logicalId)} (${safe(op.resourceType)}) — cannot reverse the ` +
        `replacement: ${routing.ok ? 'its old type could not be routed' : routing.reason}`
      );
    }
    case 'skip-already-done':
      return `  - skip     ${safe(op.logicalId)} (${safe(op.resourceType)}) — already reverted`;
  }
}

export function importedOpLabel(op: { logicalId: string; resourceType: string }): string {
  return (
    `  - skip     ${logicalIdShown(op.logicalId)} (${resourceTypeShown(op.resourceType)}) ` +
    `— adopted by cdkd import after this deploy, left as it is`
  );
}

export function displacedOpLabel(
  op: DisplacedOp,
  segment: { importedResources?: readonly ImportedResourceMark[] }
): string {
  return (
    `  - skip     ${logicalIdShown(op.logicalId)} (${resourceTypeShown(op.resourceType)}) ` +
    `— ${displacedOpClause(op, segment.importedResources ?? [], getLogger())}; ` +
    `not reverted, check that resource by hand`
  );
}

/**
 * Popping a proven failed-CREATE orphan or a delete-first replacement unreplayed loses the only
 * way to delete or re-create it.
 */
export function failedOpsToReplay(
  ops: FailedOperation[],
  revertFailed: boolean,
  orphanLogicalIds: ReadonlySet<string> = new Set()
): FailedOperation[] {
  return ops.filter(
    (op) =>
      (revertFailed && !orphanLogicalIds.has(op.logicalId)) ||
      isJournaledOrphan(op) ||
      (op.changeType === 'UPDATE' && replacementNeverSwapped(op, ops)) ||
      recreatesDeletedOld(op)
  );
}

/**
 * A reader the run re-points onto a copy its rollback re-creates (replay-completed.ts
 * `sweepReaders`), or whose revert sends the moved value: only a new physical id moves it.
 */
export function repointLabel(
  reader: { logicalId: string; resourceType: string; replacement?: true; custom?: true },
  upstreams: readonly string[]
): string {
  const named =
    upstreams.length === 0 ? 'what it reads' : upstreams.map((id) => logicalIdShown(id)).join(', ');
  const head = `  - (decided at run time) ${logicalIdShown(reader.logicalId)} (${resourceTypeShown(reader.resourceType)}) — `;
  const note = movedIdNote(reader.custom === true ? 'Custom::' : reader.resourceType);
  // A moved replacement no longer matches what its record holds, so the run may reverse it.
  if (reader.replacement === true) {
    return (
      `${head}if what the rollback restores for ${named} comes back under a new physical id or ` +
      `revision, the rollback may update it, or re-create or re-adopt its old resource and ` +
      `delete the new one${note}`
    );
  }
  return (
    `${head}may be updated to read what the rollback restores for ${named}, if that comes back ` +
    `under a new physical id or revision${note}`
  );
}

/** replay-moved-id-cleanup.ts: a custom resource's revert may answer another id; the old is deleted. */
function movedIdNote(resourceType: string): string {
  return isCustomResourceType(resourceType)
    ? ' [if the revert answers another physical id, the one it moves off is deleted]'
    : '';
}

export function failedActionLabel(
  item: FailedOpPlanItem,
  skipFinalSnapshot: boolean,
  plan: readonly FailedOpPlanItem[]
): string {
  const { op, action } = item;
  switch (action) {
    case 'revert-failed-update':
      // deleted-outside-cdkd.ts: a replacement's sent old delete is refused unless proven harmless.
      return `  - revert   ${safe(op.logicalId)} (${safe(op.resourceType)}) [FAILED update — remote state unknown, force-applying previous properties${op.replacementAttempt === 'old-delete-sent' ? '; REFUSED if cdkd cannot prove the delete it sent changed nothing' : ''}]${movedIdNote(op.resourceType)}`;
    case 'delete-failed-create':
      return op.physicalIdRecoveredFromError === true
        ? `  - delete   ${logicalIdShown(op.logicalId)} (${resourceTypeShown(op.resourceType)}) [FAILED ` +
            (isReplacementOrphan(op) ? "replacement's new resource" : 'create') +
            `, never recorded in state: ` +
            `${displacedPhysicalIdShown(op, getLogger()) ?? 'a physical id'}]`
        : `  - delete   ${safe(op.logicalId)} (${safe(op.resourceType)}) [FAILED create]`;
    case 'delete-failed-create-with-final-snapshot':
      return (
        `  - delete   ${logicalIdShown(op.logicalId)} (${resourceTypeShown(op.resourceType)}) [FAILED create, ` +
        `${snapshotNote(op.resourceType, item.effectiveProvisionedBy, skipFinalSnapshot, op.attemptedProperties)}]`
      );
    case 'orphan-failed-create-retain':
      return `  - orphan   ${safe(op.logicalId)} (${safe(op.resourceType)}) [FAILED create, DeletionPolicy Retain — left in AWS]`;
    case 'skip-failed-unknown':
      return createRefusedForTakenName(op)
        ? `  - skip     ${logicalIdShown(op.logicalId)} (${resourceTypeShown(op.resourceType)}) — failed CREATE: ${nameTakenCreateNote(op)}`
        : `  - skip     ${safe(op.logicalId)} (${safe(op.resourceType)}) — failed CREATE recorded no physical id`;
    case 'skip-failed-noop':
      return `  - skip     ${safe(op.logicalId)} (${safe(op.resourceType)}) — failed ${safe(op.changeType)} left nothing to revert`;
    case 'skip-failed-replaced-deleted':
      return (
        `  - skip     ${logicalIdShown(op.logicalId)} (${resourceTypeShown(op.resourceType)}) ` +
        `— failed replacement deleted the old resource ${deletedOldShown(op)} ` +
        `before its create failed; nothing to revert, state still records it`
      );
    case 'recreate-failed-replaced-deleted':
      switch (plannedNewCopy(item, plan, skipFinalSnapshot)) {
        case 'left':
          return (
            `  - skip     ${logicalIdShown(op.logicalId)} (${resourceTypeShown(op.resourceType)}) ` +
            `— failed replacement deleted the old resource ${deletedOldShown(op)} ` +
            `before its create failed; not re-created: the new copy its replacement left is kept, ` +
            `and may hold its name; state still records it`
          );
        case 'pending':
          return (
            `  - skip     ${logicalIdShown(op.logicalId)} (${resourceTypeShown(op.resourceType)}) ` +
            `— failed replacement deleted the old resource ${deletedOldShown(op)} ` +
            `before its create failed; not re-created yet: the new copy its replacement left is ` +
            `not deleted first, and may hold its name; kept for a re-run, which retries both`
          );
        case 'none':
          return (
            `  - recreate ${logicalIdShown(op.logicalId)} (${resourceTypeShown(op.previousState?.resourceType ?? op.resourceType)}) ` +
            `[FAILED replacement deleted the old resource ${deletedOldShown(op)} before its create failed; re-created from its recorded properties]`
          );
      }
    case 'skip-failed-superseded':
      return (
        `  - skip     ${logicalIdShown(op.logicalId)} (${resourceTypeShown(op.resourceType)}) ` +
        `— failed CREATE created ${displacedPhysicalIdShown(op, getLogger()) ?? 'a physical id'} before failing; ` +
        `a later deploy or rollback may own it now; not deleted, needs manual attention`
      );
    case 'skip-failed-mismatch':
      return (
        `  - skip     ${logicalIdShown(op.logicalId)} (${resourceTypeShown(op.resourceType)}) ` +
        `— failed ${safe(op.changeType)} recorded ${displacedPhysicalIdShown(op, getLogger()) ?? 'a physical id'}, ` +
        (op.changeType === 'CREATE' && typeHasHiddenIds(op.resourceType)
          ? `which is not the resource state tracks under this id, or state names one of this type by an alias or address`
          : `which is not the resource state tracks under this id`) +
        `; not reverted, needs manual attention`
      );
    case 'skip-failed-absent':
      return `  - skip     ${safe(op.logicalId)} (${safe(op.resourceType)}) — no previous state available`;
    case 'skip-failed-type-change':
      return (
        `  - skip     ${safe(op.logicalId)} (from ${safe(op.previousState?.resourceType)} to ` +
        `${safe(op.resourceType)}) — failed Type change is a replacement, no in-place revert exists`
      );
  }
}

function deletedOldShown(op: FailedOperation): string {
  return (
    displacedPhysicalIdShown(
      op,
      getLogger(),
      undefined,
      op.previousState?.resourceType ?? op.resourceType
    ) ?? 'a physical id'
  );
}

export async function confirm(question: string): Promise<boolean> {
  return confirmOrRefuse(question, {
    suffix: ' (y/N): ',
    refusal:
      'The cdkd rollback confirmation prompt cannot run in a non-interactive ' +
      'environment. Pass --force (or -y / --yes) to confirm the rollback, or run ' +
      'the command from a real terminal.',
  });
}
