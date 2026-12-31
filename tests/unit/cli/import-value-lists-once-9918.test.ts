import { describe, expect, it, vi } from 'vite-plus/test';
import { resolveImportedProperties } from '../../../src/cli/commands/import/resolve-properties.js';
import { buildResolvedParametersPerStack } from '../../../src/cli/commands/export/parameters.js';
import { IntrinsicFunctionResolver } from '../../../src/deployment/intrinsic-function-resolver.js';
import { getLogger } from '../../../src/utils/logger.js';
import type { S3StateBackend } from '../../../src/state/s3-state-backend.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { StackState } from '../../../src/types/state.js';
import type { CdkdStateStackTree } from '../../../src/cli/commands/export/render.js';

const REGION = 'us-east-1';
const NAMES = ['VpcId', 'TableName', 'TopicArn'];

const record = (stackName: string, extra: object): StackState =>
  ({ version: 19, stackName, region: REGION, resources: {}, outputs: {}, lastModified: 0, ...extra }) as unknown as StackState;

function fakeBackend() {
  const producer = record('Platform', {
    outputs: Object.fromEntries(NAMES.map((n) => [n, `${n}-value`])),
    exportNames: NAMES,
  });
  const listStacks = vi.fn(async () => [{ stackName: 'Platform', region: REGION }]);
  const getState = vi.fn(async (name: string) =>
    name === 'Platform' ? { state: producer, etag: 'e' } : null
  );
  return { listStacks, getState, backend: { listStacks, getState } as unknown as S3StateBackend };
}

describe('one bucket listing serves every Fn::ImportValue (go-to-k/cdkd#9918)', () => {
  it('cdkd import: across the resources of a stack', async () => {
    const { backend, listStacks, getState } = fakeBackend();
    const rows = Object.fromEntries(
      NAMES.map((n) => [
        `P${n}`,
        { Type: 'AWS::SSM::Parameter', Properties: { Type: 'String', Value: { 'Fn::ImportValue': n } } },
      ])
    );
    const state = record('Service', {
      resources: Object.fromEntries(
        Object.entries(rows).map(([id, r]) => [
          id,
          { physicalId: id, resourceType: r.Type, properties: structuredClone(r.Properties), attributes: {}, dependencies: [] },
        ])
      ),
    });
    await resolveImportedProperties(
      state,
      { Resources: rows } as unknown as CloudFormationTemplate,
      REGION,
      backend,
      getLogger()
    );
    expect(NAMES.map((n) => state.resources[`P${n}`]!.properties['Value'])).toEqual(
      NAMES.map((n) => `${n}-value`)
    );
    expect(listStacks).toHaveBeenCalledTimes(1);
    expect(getState.mock.calls.filter(([n]) => n === 'Platform')).toHaveLength(1);
  });

  it('cdkd export: across the parameters of sibling nested stacks', async () => {
    const { backend, listStacks } = fakeBackend();
    const node = (stackName: string, children: [string, CdkdStateStackTree][] = []) =>
      ({ stackName, region: REGION, state: {}, nestedChildren: new Map(children) }) as unknown as CdkdStateStackTree;
    const { paramsByCdkdName } = await buildResolvedParametersPerStack({
      rootStackName: 'Root',
      rootParameters: [],
      perStackNodes: [
        {
          cdkdName: 'Root',
          template: {
            Resources: {
              Child: {
                Type: 'AWS::CloudFormation::Stack',
                Properties: {
                  Parameters: Object.fromEntries(NAMES.map((n) => [n, { 'Fn::ImportValue': n }])),
                },
              },
              Other: {
                Type: 'AWS::CloudFormation::Stack',
                Properties: {
                  Parameters: Object.fromEntries(NAMES.map((n) => [n, { 'Fn::ImportValue': n }])),
                },
              },
            },
          },
          state: record('Root', {}),
        },
        {
          cdkdName: 'Root~Child',
          template: { Resources: {} },
          state: record('Root~Child', { parentStack: 'Root', parentLogicalId: 'Child', parentRegion: REGION }),
        },
        {
          cdkdName: 'Root~Other',
          template: { Resources: {} },
          state: record('Root~Other', { parentStack: 'Root', parentLogicalId: 'Other', parentRegion: REGION }),
        },
      ],
      tree: node('Root', [
        ['Child', node('Root~Child')],
        ['Other', node('Root~Other')],
      ]),
      resolver: new IntrinsicFunctionResolver(REGION),
      stateBackend: backend,
    });
    for (const child of ['Root~Child', 'Root~Other']) {
      expect(paramsByCdkdName.get(child)?.map((p) => p.ParameterValue)).toEqual(
        NAMES.map((n) => `${n}-value`)
      );
    }
    expect(listStacks).toHaveBeenCalledTimes(1);
  });
});
