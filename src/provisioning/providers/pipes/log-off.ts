import { asRecord } from './shared.js';

/**
 * UpdatePipe cannot clear logging (only Level OFF), so OFF with no destination reads as {} or
 * drift never clears.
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
