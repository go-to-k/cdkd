/**
 * go-to-k/cdkd#8751: `cdkd diff` warns when a replacement asks for the name an
 * old copy in `supersededResources` holds (a failed `--no-rollback` rename,
 * then the rename reverted in the template), pointing to `cdkd rollback`.
 */

import { describe, expect, it, vi } from 'vite-plus/test';

vi.mock('../../../src/utils/logger.js', () => {
  const fns = {
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => fns,
  };
  return { getLogger: () => fns };
});

vi.mock('@aws-sdk/client-cloudformation', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-cloudformation')>();
  return {
    ...actual,
    CloudFormationClient: vi.fn(() => ({
      send: async () => {
        throw Object.assign(new Error('not in this test'), { name: 'TypeNotFoundException' });
      },
    })),
  };
});

vi.mock('@aws-sdk/client-sts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-sts')>();
  return {
    ...actual,
    STSClient: vi.fn(() => ({
      send: vi.fn().mockResolvedValue({
        Account: '123456789012',
        Arn: 'arn:aws:iam::123456789012:user/test',
      }),
      destroy: vi.fn(),
    })),
  };
});

import { buildDiffTree } from '../../../src/cli/commands/diff-recursive.js';
import { renderDiffTree } from '../../../src/cli/commands/diff-recursive/render.js';
import { diffTreeToJson } from '../../../src/cli/commands/diff-recursive/json.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';
import type { S3StateBackend } from '../../../src/state/s3-state-backend.js';

const QUEUE = 'AWS::SQS::Queue';
const url = (name: string): string => `https://sqs.us-east-1.amazonaws.com/123456789012/${name}`;
const queue = (name: string): ResourceState => ({
  physicalId: url(name),
  resourceType: QUEUE,
  properties: { QueueName: name },
  attributes: {},
  dependencies: [],
});

async function diffWith(opts: { superseded: string | undefined; desired: string }) {
  const record = {
    stackName: 'App',
    region: 'us-east-1',
    version: 18,
    lastModified: 0,
    outputs: {},
    resources: { Q: queue('app-qb') },
    ...(opts.superseded !== undefined && {
      supersededResources: [{ logicalId: 'Q', supersededAt: 1, state: queue(opts.superseded) }],
    }),
  } as StackState;
  const backend = {
    getState: async () => ({ state: structuredClone(record), etag: 'e' }),
    listStacks: async () => [{ stackName: 'App', region: 'us-east-1' }],
  } as unknown as S3StateBackend;
  const tree = await buildDiffTree({
    stackName: 'App',
    displayName: 'App',
    region: 'us-east-1',
    template: {
      Resources: { Q: { Type: QUEUE, Properties: { QueueName: opts.desired } } },
    } as unknown as CloudFormationTemplate,
    nestedTemplates: {},
    recursive: false,
    stateBackend: backend,
    diffCalculator: new DiffCalculator(),
    isNestedChild: false,
  });
  const lines: string[] = [];
  renderDiffTree(tree, true, (line: string) => lines.push(line));
  return { tree, lines };
}

describe('cdkd diff: a replacement onto a superseded old copy name (#8751)', () => {
  it('warns, names cdkd rollback, and carries the warning in --json', async () => {
    const { tree, lines } = await diffWith({ superseded: 'app-qa', desired: 'app-qa' });

    const warnings = lines.filter((line) => line.includes('Warning:'));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('Q (AWS::SQS::Queue) is replaced under a name a resource of this stack');
    expect(warnings[0]).toContain('cdkd rollback App');
    // A warning, not a blocking reason: the copy may already be gone.
    expect(tree.blocking).toEqual([]);
    expect(diffTreeToJson(tree).ownNameHolders).toEqual(tree.ownNameHolders);
    expect(tree.ownNameHolders).toHaveLength(1);
  });

  it.each([
    ['the replacement asks for another name', { superseded: 'app-qa', desired: 'app-qz' }],
    ['no old copy is kept', { superseded: undefined, desired: 'app-qa' }],
  ])('stays quiet when %s', async (_n, opts) => {
    const { tree, lines } = await diffWith(opts);
    expect(lines.filter((line) => line.includes('Warning:'))).toEqual([]);
    expect(tree.ownNameHolders).toBeUndefined();
    expect(diffTreeToJson(tree).ownNameHolders).toBeUndefined();
  });
});
