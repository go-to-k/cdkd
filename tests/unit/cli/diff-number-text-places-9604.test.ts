/** go-to-k/cdkd#9604: `cdkd diff` compares with the text a deploy writes for a Number parameter. */
import { describe, expect, it, vi } from 'vite-plus/test';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { computeStackDiff } from '../../../src/cli/commands/diff-recursive.js';
import type { S3StateBackend } from '../../../src/state/s3-state-backend.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import { STATE_SCHEMA_VERSION_CURRENT, type StackState } from '../../../src/types/state.js';

vi.mock('../../../src/utils/logger.js', () => {
  const fns = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), setLevel: vi.fn() };
  return { getLogger: () => ({ ...fns, child: () => fns }) };
});
vi.mock('../../../src/utils/aws-clients.js', async (importOriginal) =>
  (await import('../deployment/_inert-cloudformation-client.js')).withInertCloudFormationClient(importOriginal)
);

const TOKEN = 'arn:aws:lambda:us-east-1:123456789012:function:h';
const PLACES: ReadonlyArray<readonly [type: string, properties: (value: unknown) => object]> = [
  ['Custom::Thing', (A) => ({ ServiceToken: TOKEN, A, B: [{ C: A }] })],
  [
    'AWS::StepFunctions::StateMachine',
    (a) => ({ DefinitionString: '"${a}"', DefinitionSubstitutions: { a } }),
  ],
  ['AWS::RDS::DBParameterGroup', (v) => ({ Family: 'mysql8.0', Parameters: { max_connections: v } })],
];

async function changeOf(type: string, recorded: object, declared: object, given: string): Promise<string | undefined> {
  const state = {
    version: STATE_SCHEMA_VERSION_CURRENT,
    region: 'us-east-1',
    stackName: 'S',
    resources: {
      R: { physicalId: 'r', resourceType: type, properties: recorded, attributes: {}, dependencies: [] },
    },
    outputs: {},
    lastModified: 0,
  } as unknown as StackState;
  const template = {
    Parameters: { N: { Type: 'Number', Default: given } },
    Resources: { R: { Type: type, Properties: declared } },
  } as unknown as CloudFormationTemplate;
  const backend = { getState: async () => ({ state, etag: 'e' }) } as unknown as S3StateBackend;
  const { changes } = await computeStackDiff(
    structuredClone(state),
    template,
    'us-east-1',
    'S',
    backend,
    new DiffCalculator(),
    {}
  );
  return changes.get('R')?.changeType;
}

describe('cdkd diff over a place that takes a Number as text', () => {
  it.each(PLACES.flatMap(([type, properties]) => ['1.50', '0120'].map((t) => [type, t, properties] as const)))(
    '%s given %s: the text is no change, an older record of the number is one update',
    async (type, text, properties) => {
      const declared = properties({ Ref: 'N' });
      expect(await changeOf(type, properties(text), declared, text)).toBe('NO_CHANGE');
      expect(await changeOf(type, properties(Number(text)), declared, text)).toBe('UPDATE');
    }
  );

  it.each(PLACES)('%s: a number whose text is its own digits is no change over an older record', async (type, properties) => {
    expect(await changeOf(type, properties(5), properties({ Ref: 'N' }), '5')).toBe('NO_CHANGE');
  });
});
