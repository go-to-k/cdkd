/**
 * #9170 class closure: for every stack of a generated CloudFormation nested-stack tree, the record
 * name the CFn fallback derives is the name `cdkd import --migrate-from-cloudformation` gives that
 * stack's record, both sides driven over one fake CloudFormation.
 */
import { describe, expect, it } from 'vite-plus/test';
import {
  type CloudFormationClient,
  DescribeStackResourcesCommand,
  DescribeStacksCommand,
} from '@aws-sdk/client-cloudformation';
import {
  cdkdRecordNameOfCfnStack,
  describeStacksPlacementReader,
} from '../../../src/deployment/intrinsic-resolver/cfn-record-name.js';
import { getCloudFormationResourceTree } from '../../../src/cli/commands/retire-cfn-stack/resource-tree.js';
import {
  clearMigratedStackIds,
  migratedStackIdFor,
  registerMigratedStackIds,
} from '../../../src/cli/commands/import/migrated-stack-ids.js';

interface FakeStack {
  arn: string;
  parentArn?: string;
  children: Array<{ logicalId: string; arn: string }>;
}

/** mulberry32: a seeded PRNG, so a failing seed reproduces. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const ALNUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

function token(next: () => number, length: number, alphabet = ALNUM): string {
  let out = '';
  for (let i = 0; i < length; i++) out += alphabet[Math.floor(next() * alphabet.length)];
  return out;
}

function arnOf(name: string, next: () => number): string {
  return `arn:aws:cloudformation:us-east-1:123456789012:stack/${name}/${token(next, 8)}`;
}

function generateTree(seed: number): { rootName: string; stacks: Map<string, FakeStack> } {
  const next = rng(seed);
  const stacks = new Map<string, FakeStack>();
  // Root names with hyphens: a CFn nested child's own name starts with its parent's name.
  const rootName = `${token(next, 3)}-${token(next, 4)}`;
  const grow = (name: string, parentArn: string | undefined, depth: number): string => {
    const arn = arnOf(name, next);
    const stack: FakeStack = { arn, ...(parentArn && { parentArn }), children: [] };
    stacks.set(arn, stack);
    const count = depth >= 3 ? 0 : Math.floor(next() * 3);
    for (let i = 0; i < count; i++) {
      const logicalId = `${token(next, 6)}NestedStackResource${token(next, 8, '0123456789ABCDEF')}`;
      const childArn = grow(`${name}-${logicalId}-${token(next, 12)}`, arn, depth + 1);
      stack.children.push({ logicalId, arn: childArn });
    }
    return arn;
  };
  grow(rootName, undefined, 0);
  return { rootName, stacks };
}

function fakeCfn(stacks: Map<string, FakeStack>, rootName: string): CloudFormationClient {
  const find = (id: string | undefined): FakeStack => {
    const byArn = id === undefined ? undefined : stacks.get(id);
    if (byArn) return byArn;
    const root = [...stacks.values()].find((s) => s.parentArn === undefined);
    if (id === rootName && root) return root;
    throw Object.assign(new Error(`Stack with id ${id} does not exist`), {
      name: 'ValidationError',
    });
  };
  return {
    send: async (cmd: unknown) => {
      if (cmd instanceof DescribeStacksCommand) {
        const s = find(cmd.input.StackName);
        return { Stacks: [{ StackId: s.arn, ParentId: s.parentArn }] };
      }
      if (cmd instanceof DescribeStackResourcesCommand) {
        const s = find(cmd.input.StackName);
        return {
          StackResources: [
            {
              StackId: s.arn,
              LogicalResourceId: 'Probe',
              PhysicalResourceId: `probe-${s.arn}`,
              ResourceType: 'AWS::SQS::Queue',
            },
            ...s.children.map((c) => ({
              StackId: s.arn,
              LogicalResourceId: c.logicalId,
              PhysicalResourceId: c.arn,
              ResourceType: 'AWS::CloudFormation::Stack',
            })),
          ],
        };
      }
      throw new Error('unexpected CloudFormation command');
    },
  } as unknown as CloudFormationClient;
}

describe('the fallback record name of a CloudFormation stack is its migrated record name (#9170)', () => {
  it('holds for every stack of generated nested-stack trees', async () => {
    let nestedChecked = 0;
    for (let seed = 1; seed <= 60; seed++) {
      const { rootName, stacks } = generateTree(seed);
      const client = fakeCfn(stacks, rootName);
      clearMigratedStackIds();
      registerMigratedStackIds(
        rootName,
        'us-east-1',
        await getCloudFormationResourceTree(rootName, client)
      );
      const readPlacement = describeStacksPlacementReader(client);
      for (const stack of stacks.values()) {
        const name = await cdkdRecordNameOfCfnStack(
          await readPlacement(stack.arn),
          client,
          readPlacement
        );
        expect(
          migratedStackIdFor(name, 'us-east-1', 'Probe', `probe-${stack.arn}`),
          `seed ${seed}: ${name}`
        ).toBe(stack.arn);
        if (stack.parentArn !== undefined) nestedChecked += 1;
      }
    }
    clearMigratedStackIds();
    // A generator that stopped nesting would pass on root stacks alone.
    expect(nestedChecked).toBeGreaterThan(60);
  });
});
