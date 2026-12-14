import { readFileSync } from 'node:fs';
import { expect, it, vi } from 'vite-plus/test';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { findAffectedExports } from '../../../src/deployment/export-change-guard.js';
import type { StackState } from '../../../src/types/state.js';

const registry = JSON.parse(
  readFileSync(new URL('../../fixtures/cfn-registry-create-only-paths.json', import.meta.url), 'utf8')
) as { types: Record<string, string[][]> };

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudFormation: {
      send: async ({ input }: { input: { TypeName: string } }) => ({
        Schema: JSON.stringify({
          createOnlyProperties: (registry.types[input.TypeName] ?? []).map((p) => `/properties/${p.join('/')}`),
        }),
      }),
    },
  }),
}));

it.each([
  { pairs: 'computed', maintenance: true, scale: true, promoted: true },
  { pairs: 2, maintenance: true, scale: false, promoted: true },
  { pairs: 1, maintenance: true, scale: false, promoted: false },
  { pairs: 'lookup', maintenance: true, scale: true, promoted: true },
  { pairs: 'lookup', maintenance: false, scale: true, promoted: true },
  { pairs: 'lookup', maintenance: true, scale: false, promoted: false },
  { pairs: 'ssm', maintenance: true, scale: false, promoted: false },
  { pairs: 'ssm', maintenance: true, scale: true, promoted: true },
  { pairs: 'lookup', maintenance: 'lookup', scale: false, promoted: false },
  { pairs: 'lookup', maintenance: 'lookup', scale: true, promoted: true },
  { pairs: 'lookup', maintenance: true, scale: 'force', promoted: true },
  { pairs: 'lookup', maintenance: 'force', scale: false, promoted: false },
  { pairs: 'parameter', maintenance: 'lookup', scale: false, promoted: false },
  { pairs: 'parameter', maintenance: 'lookup', scale: true, promoted: true },
  { pairs: 'parameter', maintenance: 'password', scale: false, promoted: false },
  { pairs: 'selected', maintenance: true, scale: true, promoted: true },
  { pairs: 'selected', maintenance: true, scale: false, promoted: false },
  { pairs: 'unselected', maintenance: true, scale: true, promoted: false },
  { pairs: 'whole-selected', maintenance: false, scale: true, promoted: true },
  { pairs: 'whole-omitted', maintenance: false, scale: true, promoted: false },
])('rechecks ONTAP readers (pairs $pairs, maintenance $maintenance, scale $scale)', async ({ pairs, maintenance, scale, promoted }) => {
  const type = 'AWS::FSx::FileSystem';
  const attr = 'OntapInterclusterIpAddresses';
  const addresses = ['192.0.2.1', '192.0.2.2'];
  const reader = { Type: 'StringList', Value: addresses.join(',') };
  const countType = pairs === 'ssm' ? 'AWS::SSM::Parameter' : 'Custom::Counter';
  const count = (updated: boolean) =>
    pairs === 'ssm'
      ? { Type: 'String', Value: updated && scale ? '2' : '1', Description: updated ? 'new' : 'old' }
      : { ServiceToken: 'example', Seed: updated && scale === true ? 'b' : 'a' };
  const forced = new Set(scale === 'force' ? ['Count'] : maintenance === 'force' ? ['Window'] : []);
  const conditions = { UseCount: pairs === 'selected' || pairs === 'whole-selected' };
  const countRead = { 'Fn::GetAtt': ['Count', pairs === 'ssm' ? 'Value' : 'Pairs'] };
  function pairInput() {
    if (pairs === 'computed') return { 'Fn::GetAtt': ['Count', { Ref: 'Attr' }] };
    if (pairs === 'parameter') return { Ref: 'PairCount' };
    if (pairs === 'selected' || pairs === 'unselected') return { 'Fn::If': ['UseCount', countRead, 1] };
    return typeof pairs === 'string' ? countRead : pairs;
  }
  const filesystem = (HAPairs: unknown, WeeklyMaintenanceStartTime: unknown) => ({
    FileSystemType: 'ONTAP',
    StorageCapacity: 2048,
    SubnetIds: ['subnet-test'],
    OntapConfiguration: {
      DeploymentType: 'SINGLE_AZ_2', ...(HAPairs !== undefined && { HAPairs }), WeeklyMaintenanceStartTime,
      ...(maintenance === 'password' && { FsxAdminPassword: typeof HAPairs === 'number' ? '***' : { Ref: 'Password' } }),
    },
  });
  const state: StackState = {
    version: 1,
    stackName: 'Reader',
    resources: {
      Window: {
        physicalId: 'window',
        resourceType: 'Custom::Window',
        properties: { ServiceToken: 'example', Seed: 'a' },
        attributes: { Time: '1:01:00' },
      },
      Count: {
        physicalId: 'counter',
        resourceType: countType,
        properties: count(false),
        attributes: pairs === 'ssm' ? { Value: '1' } : { Pairs: 1 },
      },
      Fs: {
        physicalId: 'fs-test',
        resourceType: type,
        properties: filesystem(pairs === 'whole-omitted' ? undefined : 1, '1:01:00'),
        attributes: { [attr]: addresses },
      },
      Ips: {
        physicalId: 'ips',
        resourceType: 'AWS::SSM::Parameter',
        properties: reader,
      },
    },
    outputs: {},
    lastModified: 0,
  };
  const changes = await new DiffCalculator().calculateDiff(
    state,
    {
      Parameters: { PairCount: { Type: 'Number' }, Password: { Type: 'String', NoEcho: true } },
      Resources: {
        // Put the reader first. Its verdict cannot depend on traversal order.
        Ips: {
          Type: 'AWS::SSM::Parameter',
          Properties: { ...reader, Value: { 'Fn::Join': [',', { 'Fn::GetAtt': ['Fs', attr] }] } },
        },
        Fs: {
          Type: type,
          Properties: pairs === 'whole-selected' || pairs === 'whole-omitted' ? {
            ...filesystem(undefined, '1:01:00'),
            OntapConfiguration: {
              'Fn::If': [
                'UseCount',
                filesystem(countRead, '1:01:00').OntapConfiguration,
                filesystem(undefined, '1:01:00').OntapConfiguration,
              ],
            },
          } : filesystem(
            pairInput(),
            maintenance === 'force' || maintenance === 'lookup'
              ? { 'Fn::GetAtt': ['Window', 'Time'] }
              : maintenance === true ? '2:02:00' : '1:01:00'
          ),
        },
        Window: {
          Type: 'Custom::Window',
          Properties: { ServiceToken: 'example', Seed: maintenance === 'lookup' ? 'b' : 'a' },
        },
        Count: {
          Type: countType,
          Properties: count(true),
        },
      },
    },
    async (value) =>
      JSON.parse(JSON.stringify(value, (_, input) => {
        const v = input?.['Fn::If'] ? input['Fn::If'][conditions.UseCount ? 1 : 2] : input;
        if (v?.['Fn::Join']) return reader.Value;
        if (v?.Ref === 'Password') return '***';
        if (v?.Ref === 'PairCount') return scale ? 2 : 1;
        if (v?.['Fn::GetAtt']?.[0] === 'Count') return 1;
        if (v?.['Fn::GetAtt']?.[0] === 'Window') return '1:01:00';
        return v;
      })),
    undefined,
    undefined,
    maintenance === 'password' ? new Set(['Password']) : undefined,
    undefined,
    forced,
    undefined, undefined, undefined, undefined, undefined, undefined, undefined,
    { conditions }
  );
  expect(changes.get('Fs')?.changeType).toBe('UPDATE');
  expect(changes.get('Fs')?.propertyChanges?.some((p) => p.requiresReplacement)).toBe(false);
  const change = changes.get('Ips')?.propertyChanges?.find((p) => p.path === 'Value');
  expect(change?.inPlacePropagated === true).toBe(promoted);
  expect(changes.get('Ips')?.changeType === 'UPDATE').toBe(promoted);
  const affected = await findAffectedExports({
    template: {
      Resources: { Fs: { Type: type } },
      Outputs: {
        Out: { Value: { 'Fn::Join': [',', { 'Fn::GetAtt': ['Fs', attr] }] }, Export: { Name: 'Addresses' } },
      },
    },
    conditions,
    changes,
    currentState: { outputs: { Out: reader.Value, Addresses: reader.Value }, exportNames: ['Addresses'] },
    resolve: async () => reader.Value,
    replaces: (id) => forced.has(id),
  });
  expect(affected).toEqual(promoted ? [{ exportName: 'Addresses', reason: 'changed' }] : []);
});
