import type { ResourceState } from '../../../types/state.js';
import { displayPhysicalId } from '../../../provisioning/secret-physical-id.js';
import { asIsMessage, displayIdent, safeMsg } from '../../../utils/display-safe.js';
import { pasteableCommand, type CommandArg } from '../../../utils/pasteable-command.js';
import { maskForResource } from '../masking.js';
import { resourceKeyOf } from './force-quit-flush.js';
import type { DeployRun } from './run.js';

interface Unrecorded {
  logicalId: string;
  resourceType: string;
  physicalId?: string | undefined;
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
      'Creates recorded in the rollback journal before that are picked up by the next deploy.'
    );
  }
  const importable = unrecorded.filter((r) => r.physicalId !== undefined);
  const unnamed = unrecorded.filter((r) => r.physicalId === undefined);
  if (unrecorded.length > 0) {
    lines.push('AWS accepted these creates, and the next deploy cannot pick them up by itself:');
    for (const r of unrecorded) {
      const id = shownId(run, r);
      lines.push(
        safeMsg`  ${displayIdent(r.logicalId)} (${displayIdent(r.resourceType)})${id === undefined ? '' : safeMsg`: ${displayIdent(id)}`}`
      );
    }
  }
  lines.push('Sign in to AWS again, then run:');
  const nested = engine.options.parentStackInfo !== undefined;
  const root = (engine.options.parentStackInfo?.parentStack ?? stackName).split('~')[0]!;
  if (importable.length > 0 && !nested) {
    const args: CommandArg[] = [{ value: stackName, hole: 'stack' }];
    for (const r of importable) {
      const id = shownId(run, r);
      // A masked id is a secret: print a hole, never the value.
      args.push(
        id === r.physicalId
          ? { flag: '--resource', value: `${r.logicalId}=${id}`, hole: `${r.logicalId}=id` }
          : { flag: '--resource', hole: `${r.logicalId}=id` }
      );
    }
    lines.push(`  ${pasteableCommand('cdkd import', args).command}`);
  }
  lines.push(
    `  ${pasteableCommand('cdkd deploy', [{ value: root, hole: 'stack', opts: { patternMatched: true } }]).command}`
  );
  if (unnamed.length > 0 || (nested && importable.length > 0)) {
    lines.push(
      'If that deploy fails because a resource listed above already exists, delete that resource in AWS and run it again.'
    );
  }
  engine.logger.error(safeMsg`${asIsMessage(lines.join('\n'))}`);
}

function shownId(run: DeployRun, r: Unrecorded): string | undefined {
  if (r.physicalId === undefined) return undefined;
  const id = displayPhysicalId(r.resourceType, r.physicalId);
  return maskForResource(run.engine.secretsRun, r.logicalId, id);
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
    found.set(op.logicalId, op);
  }
  for (const op of run.completedOperations) {
    if (op.changeType !== 'CREATE' || op.physicalId === undefined) continue;
    if (saved[op.logicalId]?.physicalId === op.physicalId) continue;
    if (resourceKeyOf(op).some((key) => known.has(key))) continue;
    found.set(op.logicalId, op);
  }
  return [...found.values()];
}
