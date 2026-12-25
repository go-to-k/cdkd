import { describe, expect, it } from 'vite-plus/test';
import { readProvenancePromotions } from '../../../src/analyzer/read-provenance-promotion.js';
import { provenanceTokenRoutes } from '../../../src/deployment/intrinsic-resolver/recorded-reference-routes.js';
import type { ReferenceProvenance, StackState } from '../../../src/types/state.js';

const TOKEN = '{{resolve:secretsmanager:app:SecretString:long::}}';
const V1 = '11111111-2222-3333-4444-555555555555';
const V2 = '22222222-2222-3333-4444-555555555555';
const OLD: ReferenceProvenance = { region: 'us-east-1', versions: [V1] };

/** A reader that was sent one version, from an output recorded at another. */
async function promoted(read: 'nested' | 'other stack', entry: ReferenceProvenance) {
  const value =
    read === 'nested' ? { 'Fn::GetAtt': ['A', 'Outputs.O'] } : { 'Fn::ImportValue': 'exported' };
  const record = (resourceType: string, referenceProvenance: Record<string, unknown>) => ({
    physicalId: 'p',
    resourceType,
    properties: { K: TOKEN },
    referenceProvenance,
  });
  const resources = {
    A: record('AWS::CloudFormation::Stack', read === 'nested' ? { [TOKEN]: entry } : {}),
    F: record('AWS::Lambda::Function', { [TOKEN]: { versions: [V2], readVersions: [V2] } }),
  };
  const rows = await readProvenancePromotions({
    rows: [{ logicalId: 'F', changeType: 'NO_CHANGE' }],
    currentState: { resources } as unknown as StackState,
    desiredTemplate: {
      Resources: {
        A: { Type: 'AWS::CloudFormation::Stack', Properties: {} },
        F: { Type: 'AWS::Lambda::Function', Properties: { K: value } },
      },
    },
    sources: { crossStackOutputs: async () => [{ [TOKEN]: entry }] },
  });
  return rows.map(({ logicalId }) => logicalId);
}

describe.each(['nested', 'other stack'] as const)('a reader of an output, %s', (read) => {
  it('is sent again where the output is pinned to another version', async () => {
    expect(await promoted(read, OLD)).toEqual(['F']);
  });

  it('is left alone where a parameter holds the reference: it reads the current value', async () => {
    expect(await promoted(read, { ...OLD, throughParameter: true })).toEqual([]);
  });
});

it('reads an output of another stack at its recorded version, unless a parameter holds the reference', () => {
  const route = (entry: ReferenceProvenance) =>
    provenanceTokenRoutes(TOKEN, { [TOKEN]: entry })?.get(TOKEN);
  expect(route(OLD)).toEqual({ region: 'us-east-1', pin: V1, versions: [V1] });
  expect(route({ ...OLD, throughParameter: true })).toEqual({ region: 'us-east-1', pin: undefined });
});
