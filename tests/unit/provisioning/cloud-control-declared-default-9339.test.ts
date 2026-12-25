import { beforeEach, expect, it, vi } from 'vite-plus/test';

const cc = vi.fn();
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: { send: cc, config: { region: async () => 'us-east-1' } },
    // DescribeType fails: every lookup answers from cdkd's committed snapshot.
    cloudFormation: { send: vi.fn(async () => Promise.reject(new Error('denied'))) },
  }),
}));

import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';

const TYPE = 'AWS::IAM::ManagedPolicy';
const ARN = 'arn:aws:iam::123456789012:policy/p';

beforeEach(() => {
  cc.mockReset();
  cc.mockImplementation((command: { constructor: { name: string } }) =>
    ['UpdateResourceCommand', 'GetResourceRequestStatusCommand'].includes(command.constructor.name)
      ? Promise.resolve({
          ProgressEvent: { OperationStatus: 'SUCCESS', Identifier: ARN, RequestToken: 't' },
        })
      : Promise.resolve({
          ResourceDescription: { Identifier: ARN, Properties: JSON.stringify({ PolicyArn: ARN }) },
        })
  );
});

const patchedPaths = async (next: object, previous: object): Promise<string[]> => {
  await new CloudControlProvider().update(
    'P',
    ARN,
    TYPE,
    { PolicyDocument: { a: 2 }, ...next },
    { PolicyDocument: { a: 1 }, ...previous }
  );
  const sent = cc.mock.calls
    .map(([command]) => command as { constructor: { name: string }; input: { PatchDocument: string } })
    .filter((command) => command.constructor.name === 'UpdateResourceCommand');
  expect(sent).toHaveLength(1);
  return (JSON.parse(sent[0]!.input.PatchDocument) as { path: string }[]).map((op) => op.path);
};

it.each([
  [{ Path: '/' }, {}],
  [{}, { Path: '/' }],
])('leaves a create-only default out of the patch: %j from %j', async (next, previous) => {
  const paths = await patchedPaths(next, previous);
  expect(paths.length).toBeGreaterThan(0);
  expect(paths.filter((path) => path.startsWith('/Path'))).toEqual([]);
});
