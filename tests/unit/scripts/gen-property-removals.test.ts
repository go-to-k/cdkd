import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vite-plus/test';
import { buildReference, type RemovalType } from '../../../scripts/gen-property-removals.js';
import { CC_TOP_LEVEL_REMOVALS } from '../../../src/provisioning/cc-top-level-removals.js';
import { filterRemovals, removalRows } from '../../../docs/_site/removals.js';

const reference = JSON.parse(
  readFileSync(new URL('../../../docs/_generated/property-removals.json', import.meta.url), 'utf8')
) as RemovalType[];
const rows = removalRows(reference);

describe('property removal reference', () => {
  it('publishes every measurement with its original evidence, route and conditions', () => {
    const measured = rows.filter((row) => row.measurement);
    const expected = Array.from(CC_TOP_LEVEL_REMOVALS, ([type, properties]) =>
      Object.entries(properties).map(([key, value]) => [`${type}.${key}`, value] as const)
    ).flat();
    expect(expected.length).toBeGreaterThan(0);
    expect(measured).toHaveLength(expected.length);
    expect(new Map(measured.map((row) => [row.key, row.measurement]))).toEqual(new Map(expected));
  });

  it('includes the unmeasured baseline without classifying extra properties as unknown', () => {
    const expected = readFileSync(
      new URL('../../../scripts/cc-top-level-removal-unmeasured-baseline.txt', import.meta.url),
      'utf8'
    )
      .split(/\r?\n/)
      .filter((line) => line.startsWith('AWS::'))
      .flatMap((line) => {
        const [type, ...keys] = line.split(' ');
        return keys.map((key) => `${type}.${key}`);
      });
    expect(expected.length).toBeGreaterThan(0);
    expect(
      filterRemovals(rows, '', 'Unmeasured')
        .map((row) => row.key)
        .sort()
    ).toEqual(expected.sort());
  });

  it('distinguishes an unmeasured property from a missing one on mixed and unmeasured-only types', () => {
    const reference = buildReference(
      new Map([
        ['AWS::Demo::B', { Items: { verdict: 'reset', measuredOn: '2026-01-01', evidence: '#1' } }],
      ]),
      '# baseline\nAWS::Demo::B Value\nAWS::Demo::A Name\n',
      new Set(['AWS::Demo::B'])
    );
    const rows = removalRows(reference);
    expect(rows.map((r) => [r.key, r.sdk, r.outcome])).toEqual([
      ['AWS::Demo::A.Name', false, 'Unmeasured'],
      ['AWS::Demo::B.Items', true, 'Reset'],
      ['AWS::Demo::B.Value', true, 'Unmeasured'],
    ]);
    expect(filterRemovals(rows, 'B.Value', 'Unmeasured')[0]?.measurement).toBeNull();
    expect(filterRemovals(rows, 'A.Items', '')).toEqual([]);
  });

  it('does not overwrite a measured outcome with an unknown one', () => {
    expect(() =>
      buildReference(CC_TOP_LEVEL_REMOVALS, 'AWS::Events::Archive Description', new Set())
    ).toThrow(/duplicate/i);
  });

  it('rejects a baseline line that names a type without a property', () => {
    expect(() => buildReference(new Map(), 'AWS::Demo::A', new Set())).toThrow(/baseline/i);
  });

  it('matches type and property together and keeps both refusal cases distinct', () => {
    const archive = filterRemovals(rows, '  archive  EVENTS::  description ', 'Refuse');
    expect(archive).toContainEqual(
      expect.objectContaining({
        key: 'AWS::Events::Archive.Description',
        sdk: true,
        conditional: true,
        measurement: expect.objectContaining({
          verdict: 'refuse-cfn-fails',
          onlyViaCloudControl: true,
          onlyWhileUndeclared: expect.arrayContaining(['RetentionDays', 'EventPattern']),
        }),
      })
    );
    expect(
      filterRemovals(rows, 'AWS::CodeBuild::Fleet.Tags', 'Refuse')[0]?.measurement
    ).toMatchObject({
      verdict: 'refuse-cc-cannot',
      refusedWhenEmptied: true,
    });
    expect(filterRemovals(rows, 'RestApi Description', 'Keep').map((r) => r.key)).toContain(
      'AWS::ApiGateway::RestApi.Description'
    );
    expect(filterRemovals(rows, 'AWS::ApiGateway::RestApi.Description', 'Reset')).toEqual([]);
    expect(filterRemovals(rows, '   ', '')).toHaveLength(rows.length);
  });
});
