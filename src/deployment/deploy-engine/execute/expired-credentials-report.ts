import type { ResourceState } from '../../../types/state.js';
import { displayPhysicalId } from '../../../provisioning/secret-physical-id.js';
import { asIsMessage, displayIdent, safeMsg } from '../../../utils/display-safe.js';
import { cdkdRemedy, pasteableCommand, type CommandArg } from '../../../utils/pasteable-command.js';
import { maskForResource } from '../masking.js';
import { resourceKeyOf } from './force-quit-flush.js';
import type { DeployRun } from './run.js';

interface Unrecorded {
  logicalId: string;
  resourceType: string;
  physicalId?: string | undefined;
  /** State still holds the copy this one was to replace, so it cannot be imported. */
  replacement?: boolean;
}

/** Neither a state save nor a rollback can run any more, so say what the next deploy knows. */
export function reportExpiredCredentials(
  run: DeployRun,
  saved: Readonly<Record<string, ResourceState>>
): void {
  const { engine, stackName } = run;
  const unrecorded = unrecordedCreates(run, saved);
  const recorded = engine.journalCheckpoint.recorded.size > 0;
  const lines = [
    'The AWS credentials expired during this deploy, so it could not save its last state or roll back.',
  ];
  if (recorded) {
    lines.push(
      'The rollback journal recorded creates before that. The next deploy picks them up, or says what to do about one it cannot.'
    );
  }
  const importable = unrecorded.filter((r) => r.physicalId !== undefined && !r.replacement);
  const copies = unrecorded.filter((r) => r.replacement);
  const unnamed = unrecorded.filter((r) => r.physicalId === undefined && !r.replacement);
  if (unrecorded.length > 0) {
    lines.push('AWS accepted these creates, and the next deploy cannot pick them up by itself:');
    for (const r of unrecorded) {
      const id = shownId(run, r);
      lines.push(
        safeMsg`  ${displayIdent(r.logicalId)} (${displayIdent(r.resourceType)})${id === undefined ? '' : safeMsg`: ${displayIdent(id)}`}${r.replacement ? ', the new copy of a replacement' : ''}`
      );
    }
  }
  lines.push('Sign in to AWS again, then run:');
  const nested = engine.options.parentStackInfo !== undefined;
  const root = (engine.options.parentStackInfo?.parentStack ?? stackName).split('~')[0]!;
  // Each level of a nested tree holds its own lock, and the run could release none of them.
  const levels = nested ? stackName.split('~') : [stackName];
  const locked = levels.map((_, i) => ({ value: levels.slice(0, i + 1).join('~'), hole: 'stack' }));
  lines.push(`  ${pasteableCommand('cdkd force-unlock', locked).command}`);
  if (importable.length > 0 && !nested) {
    const args: CommandArg[] = [{ value: stackName, hole: 'stack' }];
    for (const r of importable) {
      const id = shownId(run, r);
      // A masked id is a secret: print a hole, never the value.
      args.push(
        id === r.physicalId
          ? { flag: '--resource', value: `${r.logicalId}=${id}`, hole: 'logical-id=physical-id' }
          : { flag: '--resource', hole: 'logical-id=physical-id' }
      );
    }
    lines.push(`  ${pasteableCommand('cdkd import', args).command}`);
  }
  lines.push(
    `  ${pasteableCommand('cdkd deploy', [{ value: root, hole: 'stack', opts: { patternMatched: true } }]).command}`
  );
  if (unnamed.length > 0 || (nested && importable.length > 0)) {
    lines.push(
      nested
        ? 'If that deploy fails because a resource listed above already exists, delete that resource in AWS and run it again.'
        : `If that deploy fails because a resource listed above already exists, import it with ${cdkdRemedy('cdkd import')} or delete it in AWS, and run it again.`
    );
  }
  if (copies.length > 0) {
    lines.push(
      'That deploy replaces again what a new copy listed above was to replace. Delete the listed copy in AWS.'
    );
  }
  engine.logger.error(safeMsg`${asIsMessage(lines.join('\n'))}`);
}

function shownId(run: DeployRun, r: Unrecorded): string | undefined {
  if (r.physicalId === undefined) return undefined;
  const id = displayPhysicalId(r.resourceType, r.physicalId);
  return maskForResource(run.engine.secretsRun, r.logicalId, id);
}

function isSaved(saved: Readonly<Record<string, ResourceState>>, op: Unrecorded): boolean {
  return (
    op.physicalId !== undefined &&
    Object.hasOwn(saved, op.logicalId) &&
    saved[op.logicalId]?.physicalId === op.physicalId
  );
}

function unrecordedCreates(
  run: DeployRun,
  saved: Readonly<Record<string, ResourceState>>
): Unrecorded[] {
  const known = run.engine.journalCheckpoint.recorded;
  const found = new Map<string, Unrecorded>();
  for (const op of run.failedOperations) {
    if (op.changeType !== 'CREATE') continue;
    const keys = resourceKeyOf(op);
    if (keys.length === 0 || keys.some((key) => known.has(key))) continue;
    if (isSaved(saved, op)) continue;
    found.set(op.logicalId, { ...op, replacement: Object.hasOwn(saved, op.logicalId) });
  }
  for (const op of run.completedOperations) {
    const made =
      op.changeType === 'CREATE' ||
      (op.changeType === 'UPDATE' &&
        // `false`: the same resource under another spelling of its id.
        op.wasReplaced !== false &&
        op.physicalId !== op.previousState?.physicalId);
    if (!made || op.physicalId === undefined) continue;
    if (isSaved(saved, op)) continue;
    if (resourceKeyOf(op).some((key) => known.has(key))) continue;
    found.set(op.logicalId, { ...op, replacement: Object.hasOwn(saved, op.logicalId) });
  }
  return [...found.values()];
}
