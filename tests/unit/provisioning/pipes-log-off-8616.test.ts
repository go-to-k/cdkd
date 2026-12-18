import { describe, it, expect } from 'vite-plus/test';
import { canonicalPipeLogOff } from '../../../src/provisioning/providers/pipes/log-off.js';
import { PipesPipeProvider } from '../../../src/provisioning/providers/pipes-provider.js';
import { calculateResourceDrift } from '../../../src/analyzer/drift-calculator.js';

/**
 * go-to-k/cdkd#8616: `UpdatePipe` spells "no logging" as `{ Level: 'OFF' }`,
 * and `drift --revert` sends it for a pipe whose read-back placeholder is
 * `LogConfiguration: {}`. AWS stores it, so drift must read a lone `OFF` as
 * no logging, on both sides, or the pipe drifts forever.
 */
const TYPE = 'AWS::Pipes::Pipe';
const BASE = { Name: 'p', Description: 'd', RoleArn: 'arn:aws:iam::123456789012:role/r' };

function drift(baseline: Record<string, unknown>, aws: Record<string, unknown>): string[] {
  const provider = new PipesPipeProvider();
  return calculateResourceDrift(
    provider.canonicalizeDriftProperties(TYPE, baseline),
    provider.canonicalizeDriftProperties(TYPE, aws),
    { resourceType: TYPE, unionWalkObjects: true }
  ).map((c) => c.path);
}

describe('a pipe log configuration that logs nothing compares as none (go-to-k/cdkd#8616)', () => {
  it('reads a lone Level OFF as the read-back placeholder', () => {
    expect(canonicalPipeLogOff({ ...BASE, LogConfiguration: { Level: 'OFF' } })).toEqual({
      ...BASE,
      LogConfiguration: {},
    });
    expect(
      canonicalPipeLogOff({ LogConfiguration: { Level: 'OFF', IncludeExecutionData: [] } })
    ).toEqual({ LogConfiguration: {} });
  });

  it('keeps a configuration that logs, or names a destination beside OFF', () => {
    for (const config of [
      { Level: 'ERROR' },
      { Level: 'OFF', CloudwatchLogsLogDestination: { LogGroupArn: 'arn:aws:logs:x' } },
      { Level: 'OFF', IncludeExecutionData: ['ALL'] },
    ]) {
      const bag = { ...BASE, LogConfiguration: config };
      expect(canonicalPipeLogOff(bag)).toBe(bag);
    }
  });

  it('returns the bag by identity without a log configuration, and never mutates it', () => {
    const bag = { ...BASE };
    expect(canonicalPipeLogOff(bag)).toBe(bag);
    const off = { ...BASE, LogConfiguration: { Level: 'OFF' } };
    canonicalPipeLogOff(off);
    expect(off.LogConfiguration).toEqual({ Level: 'OFF' });
  });

  it('a pipe the revert left at Level OFF reports no drift against a record without logging', () => {
    // The repro: the record never declared LogConfiguration; AWS now holds OFF.
    expect(drift({ ...BASE, LogConfiguration: {} }, { ...BASE, LogConfiguration: { Level: 'OFF' } })).toEqual([]);
    expect(drift({ ...BASE }, { ...BASE, LogConfiguration: { Level: 'OFF' } })).toEqual([]);
  });

  it('a declared Level OFF matches either read-back', () => {
    const declared = { ...BASE, LogConfiguration: { Level: 'OFF' } };
    expect(drift(declared, { ...BASE, LogConfiguration: {} })).toEqual([]);
    expect(drift(declared, { ...BASE, LogConfiguration: { Level: 'OFF' } })).toEqual([]);
  });

  it('still reports logging turned on outside cdkd', () => {
    expect(drift({ ...BASE, LogConfiguration: {} }, { ...BASE, LogConfiguration: { Level: 'ERROR' } })).toEqual([
      'LogConfiguration.Level',
    ]);
  });
});
