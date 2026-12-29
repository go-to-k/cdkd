import { describe, expect, it, vi } from 'vite-plus/test';

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudFormation: {
      send: () =>
        Promise.reject(Object.assign(new Error('not authorized'), { name: 'AccessDeniedException' })),
    },
  }),
}));

import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { attributeMovedByChangedProperty } from '../../../src/analyzer/diff-calculator/shared.js';
import type { StackState } from '../../../src/types/state.js';

const moved = (type: string, attr: string, prop: string, oldValue: unknown, newValue: unknown) =>
  attributeMovedByChangedProperty(type, attr, new Set([prop]), () => ({ oldValue, newValue }));

const DLM = 'AWS::DLM::LifecyclePolicy';

describe('a DLM copy setting read from a resource the same deploy changes', () => {
  // The interval is read from `Source`; `first` declares the readers before the policy.
  async function readers(edit: { source?: string; region?: string; Description?: string }, first = false) {
    const attr = (member: string) => `PolicyDetails.CrossRegionCopyConfiguration.CopyInterval.${member}`;
    const parameter = (Value: unknown) => ({ Type: 'String', Value });
    const record = (resourceType: string, properties: Record<string, unknown>, attributes = {}) => ({
      physicalId: 'id',
      resourceType,
      properties,
      attributes,
    });
    const settings = (Interval: unknown, TargetRegion: string) => ({
      CrossRegionCopyConfiguration: {
        CopyInterval: { Interval, IntervalUnit: 'HOURS' },
        Destinations: [{ TargetRegion }],
      },
    });
    const state: StackState = {
      version: 1,
      stackName: 'S',
      resources: {
        Source: record('AWS::SSM::Parameter', parameter('4'), { Value: '4' }),
        Up: record(DLM, settings('4', 'eu-west-1'), { [attr('Interval')]: '4', [attr('IntervalUnit')]: 'HOURS' }),
        Interval: record('AWS::SSM::Parameter', parameter('4')),
        Unit: record('AWS::SSM::Parameter', parameter('HOURS')),
      },
      outputs: {},
      lastModified: 0,
    };
    const ssm = (Value: unknown) => ({ Type: 'AWS::SSM::Parameter', Properties: parameter(Value) });
    const resolve = (value: unknown): unknown => {
      if (value === null || typeof value !== 'object') return value;
      if (Array.isArray(value)) return value.map(resolve);
      const getAtt = (value as Record<string, unknown>)['Fn::GetAtt'];
      if (Array.isArray(getAtt)) return state.resources[getAtt[0] as string]!.attributes![getAtt[1] as string];
      return Object.fromEntries(Object.entries(value).map(([key, member]) => [key, resolve(member)]));
    };
    const policy = {
      Type: DLM,
      Properties: {
        ...settings({ 'Fn::GetAtt': ['Source', 'Value'] }, edit.region ?? 'eu-west-1'),
        ...(edit.Description !== undefined && { Description: edit.Description }),
      },
    };
    const read = {
      Interval: ssm({ 'Fn::GetAtt': ['Up', attr('Interval')] }),
      Unit: ssm({ 'Fn::GetAtt': ['Up', attr('IntervalUnit')] }),
    };
    const Source = ssm(edit.source ?? '4');
    const changes = await new DiffCalculator().calculateDiff(
      state,
      { Resources: first ? { ...read, Up: policy, Source } : { Source, Up: policy, ...read } },
      (value) => Promise.resolve(resolve(value))
    );
    expect(changes.get('Up')?.changeType).toBe('UPDATE');
    return [changes.get('Interval')?.changeType, changes.get('Unit')?.changeType];
  }

  it.each([false, true])('reads every setting again after an edit of one (readers first: %s)', async (first) => {
    for (const edit of [{ source: '8' }, { region: 'us-west-2' }, { source: '8', region: 'us-west-2' }]) {
      expect(await readers(edit, first), JSON.stringify(edit)).toEqual(['UPDATE', 'UPDATE']);
    }
  });

  it('leaves the readers alone on an edit of another property', async () => {
    expect(await readers({ Description: 'x' })).toEqual(['NO_CHANGE', 'NO_CHANGE']);
  });
});

describe.each(['AWS::IAM::OIDCProvider', 'AWS::IAM::SAMLProvider'])('%s IdentityStoreArn', (type) => {
  const move = (prop: string, oldValue: unknown, newValue: unknown) =>
    moved(type, 'IdentityStoreArn', prop, oldValue, newValue);

  it('stays for an edited claim mapping', () => {
    expect(move('ContextProvider', { SubjectSourceKey: 'sub' }, { SubjectSourceKey: 'email' })).toBe(false);
  });
  it('moves with a mapping added or removed, and with the instance', () => {
    expect(move('ContextProvider', undefined, { SubjectSourceKey: 'sub' })).toBe(true);
    expect(move('ContextProvider', { SubjectSourceKey: 'sub' }, undefined)).toBe(true);
    expect(move('ContextProvider', { Ref: 'P' }, { SubjectSourceKey: 'sub' })).toBe(true);
    expect(move('IdentityCenterInstanceArn', 'a', 'b')).toBe(true);
  });
});
