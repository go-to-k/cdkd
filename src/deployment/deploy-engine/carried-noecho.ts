import { noEchoLeavesFor, noEchoPositionSources } from './noecho.js';
import { maskWholeValue, valueAtCoordinate } from '../secret-redaction.js';
import type { DeployEngine } from '../deploy-engine.js';
import type { StackState, SupersededResourceRecord } from '../../types/state.js';

export function carriedRecordsHoldNoEchoPlaintext(
  engine: Pick<DeployEngine, 'noEchoRun' | 'noEchoDeps'>,
  resources: StackState['resources'],
  orphans: StackState['orphans'] | undefined,
  superseded: readonly SupersededResourceRecord[]
): boolean {
  const rows = [...(Array.isArray(orphans) ? orphans : []), ...superseded];
  if (rows.length === 0) return false;
  const sources = noEchoPositionSources(engine.noEchoRun, resources);
  if (sources === undefined) return false;
  const deps = engine.noEchoDeps();
  return rows.some((row) => {
    const record = row?.state;
    if (record === null || typeof record !== 'object') return false;
    const leaves = noEchoLeavesFor(
      engine.noEchoRun,
      deps,
      row.logicalId,
      record,
      undefined,
      sources
    );
    // Pending only if masking would change the value, else every unchanged deploy saves.
    return (leaves ?? []).some((coordinate) => {
      const value = valueAtCoordinate(record.properties, coordinate);
      return JSON.stringify(maskWholeValue(value)) !== JSON.stringify(value);
    });
  });
}
