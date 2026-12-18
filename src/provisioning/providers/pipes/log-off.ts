import { asRecord } from './shared.js';

/**
 * go-to-k/cdkd#8616: `bag` with a `LogConfiguration` that logs nothing
 * (`Level: 'OFF'` and no other member, or only empty ones) rendered as the
 * read-back's `{}` placeholder, for both drift sides and the unsettled proof.
 *
 * `UpdatePipe` has no way to clear a pipe's log configuration: "no logging"
 * is sent as `{ Level: 'OFF' }` (`logConfigurationOf`), which AWS stores and
 * `DescribePipe` reports from then on. A pipe that never declared one reads
 * back with none, so without this the first `drift --revert` (which sends the
 * placeholder back) leaves `LogConfiguration.Level: OFF` drift that no later
 * revert can clear. A destination beside `OFF` is a real configuration and is
 * kept. Returns `bag` by identity when nothing changes; never mutates it.
 */
export function canonicalPipeLogOff(bag: Record<string, unknown>): Record<string, unknown> {
  const config = asRecord(bag['LogConfiguration']);
  if (config === undefined || config['Level'] !== 'OFF') return bag;
  const others = Object.entries(config).filter(([key]) => key !== 'Level');
  if (others.some(([, value]) => !isEmptyMember(value))) return bag;
  return { ...bag, LogConfiguration: {} };
}

function isEmptyMember(value: unknown): boolean {
  if (value === undefined || value === null || value === '') return true;
  if (Array.isArray(value)) return value.length === 0;
  const record = asRecord(value);
  return record !== undefined && Object.keys(record).length === 0;
}
