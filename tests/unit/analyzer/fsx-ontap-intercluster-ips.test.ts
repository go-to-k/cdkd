import { readFileSync } from 'node:fs';
import { expect, it, vi } from 'vite-plus/test';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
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
  { pairs: 2, promoted: true },
  { pairs: 1, promoted: false },
])('rechecks the ONTAP address reader on scale-out (HA pairs $pairs)', async ({ pairs, promoted }) => {
  const type = 'AWS::FSx::FileSystem';
  const attr = 'OntapInterclusterIpAddresses';
  const addresses = ['192.0.2.1', '192.0.2.2'];
  const reader = { Type: 'StringList', Value: addresses.join(',') };
  const filesystem = (HAPairs: number, WeeklyMaintenanceStartTime: string) => ({
    FileSystemType: 'ONTAP',
    StorageCapacity: 2048,
    SubnetIds: ['subnet-test'],
    OntapConfiguration: { DeploymentType: 'SINGLE_AZ_2', HAPairs, WeeklyMaintenanceStartTime },
  });
  const state: StackState = {
    version: 1,
    stackName: 'Reader',
    resources: {
      Fs: {
        physicalId: 'fs-test',
        resourceType: type,
        properties: filesystem(1, '1:01:00'),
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
      Resources: {
        Fs: { Type: type, Properties: filesystem(pairs, '2:02:00') },
        Ips: {
          Type: 'AWS::SSM::Parameter',
          Properties: { ...reader, Value: { 'Fn::Join': [',', { 'Fn::GetAtt': ['Fs', attr] }] } },
        },
      },
    },
    async (value) => JSON.parse(JSON.stringify(value, (_, v) => v?.['Fn::Join'] ? reader.Value : v))
  );
  expect(changes.get('Fs')?.changeType).toBe('UPDATE');
  expect(changes.get('Fs')?.propertyChanges?.some((p) => p.requiresReplacement)).toBe(false);
  const change = changes.get('Ips')?.propertyChanges?.find((p) => p.path === 'Value');
  expect(change?.inPlacePropagated === true).toBe(promoted);
  expect(changes.get('Ips')?.changeType === 'UPDATE').toBe(promoted);
});
