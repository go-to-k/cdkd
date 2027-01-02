import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  type CloudFormationClient,
  DescribeStackResourcesCommand,
  DescribeStacksCommand,
  ListStackResourcesCommand,
} from '@aws-sdk/client-cloudformation';
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const warn = vi.hoisted(() => vi.fn<(line: string) => void>());
vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn, error: vi.fn() }),
}));

import {
  getCloudFormationResourceTree,
  tryGetCloudFormationResourceMap,
} from '../../../src/cli/commands/retire-cfn-stack/resource-tree.js';
import {
  cdkdRecordNameOfCfnStack,
  describeStacksPlacementReader,
} from '../../../src/deployment/intrinsic-resolver/cfn-record-name.js';

const NESTED = 'AWS::CloudFormation::Stack';
const arnOf = (name: string): string =>
  `arn:aws:cloudformation:us-east-1:123456789012:stack/${name}/uuid`;

/** Root with `rootSize` rows, the last one a nested stack with `childSize` rows. */
function cloudFormation(
  rootSize: number,
  childSize: number | undefined,
  options: { pageSize?: number; listFails?: boolean } = {}
) {
  const rowsOf = (stack: string, size: number, nested: boolean) =>
    Array.from({ length: size }, (_, i) =>
      nested && i === size - 1
        ? { LogicalResourceId: 'Child', PhysicalResourceId: arnOf('Root-Child'), ResourceType: NESTED }
        : {
            LogicalResourceId: `${stack}R${i}`,
            PhysicalResourceId: `${stack}-p${i}`,
            ResourceType: 'AWS::SQS::Queue',
          }
    );
  const stacks = new Map([
    ['Root', rowsOf('Root', rootSize, childSize !== undefined)],
    ['Root-Child', rowsOf('Child', childSize ?? 0, false)],
  ]);
  const calls: string[] = [];
  const nameOf = (stack: string | undefined): string => /stack\/([^/]+)/.exec(stack!)?.[1] ?? stack!;
  const send = async (command: unknown): Promise<unknown> => {
    if (command instanceof DescribeStackResourcesCommand) {
      calls.push('describe');
      const name = nameOf(command.input.StackName);
      return {
        StackResources: stacks
          .get(name)!
          .slice(0, 100)
          .map((row) => ({ ...row, StackId: arnOf(name) })),
      };
    }
    if (command instanceof ListStackResourcesCommand) {
      calls.push('list');
      if (options.listFails === true) {
        throw Object.assign(new Error('not authorized to perform: cloudformation:ListStackResources'), {
          name: 'AccessDenied',
        });
      }
      const rows = stacks.get(nameOf(command.input.StackName))!;
      const from = Number(command.input.NextToken ?? 0);
      const to = from + (options.pageSize ?? 100);
      return {
        StackResourceSummaries: rows.slice(from, to),
        ...(to < rows.length && { NextToken: String(to) }),
      };
    }
    if (command instanceof DescribeStacksCommand) {
      const name = nameOf(command.input.StackName);
      return {
        Stacks: [
          { StackId: arnOf(name), ...(name === 'Root-Child' && { ParentId: arnOf('Root') }) },
        ],
      };
    }
    throw new Error('unexpected call');
  };
  return { client: { send } as unknown as CloudFormationClient, calls };
}

const recordNameOfChild = (client: CloudFormationClient): Promise<string> =>
  cdkdRecordNameOfCfnStack(
    { stackId: arnOf('Root-Child'), parentId: arnOf('Root') },
    client,
    describeStacksPlacementReader(client)
  );

beforeEach(() => warn.mockClear());

describe("a CloudFormation stack's resources are read whole (#10025)", () => {
  it.each([1, 2, 99, 100, 101, 199, 200, 201, 350, 500])(
    'every reader sees all rows of a root and a nested stack of %i',
    async (size) => {
      for (const pageSize of [30, 100]) {
        const { client } = cloudFormation(size, size, { pageSize });
        const tree = await getCloudFormationResourceTree('Root', client);
        expect(tree.resources.size).toBe(size);
        expect(tree.stackId).toBe(arnOf('Root'));
        expect(tree.nested.get('Child')!.resources.size).toBe(size);
        expect(tree.nested.get('Child')!.stackId).toBe(arnOf('Root-Child'));
        const map = await tryGetCloudFormationResourceMap('Root', client);
        expect(map!.resources).toEqual(tree.resources);
        expect(map!.stackId).toBe(arnOf('Root'));
        expect(await recordNameOfChild(client)).toBe('Root~Child');
      }
      expect(warn).not.toHaveBeenCalled();
    }
  );

  it('reads a stack of fewer than 100 resources with the one call it needed before', async () => {
    const { client, calls } = cloudFormation(99, undefined);
    await getCloudFormationResourceTree('Root', client);
    expect(calls).toEqual(['describe']);
  });

  it('stops a migration whose full list is refused, and only such a one', async () => {
    const big = cloudFormation(101, undefined, { listFails: true });
    await expect(getCloudFormationResourceTree('Root', big.client)).rejects.toThrow(
      /cloudformation:ListStackResources/
    );
    const bigChild = cloudFormation(2, 101, { listFails: true });
    await expect(getCloudFormationResourceTree('Root', bigChild.client)).rejects.toThrow(
      /cloudformation:ListStackResources/
    );
    const small = cloudFormation(99, 99, { listFails: true });
    expect((await getCloudFormationResourceTree('Root', small.client)).resources.size).toBe(99);
  });

  it('keeps the first 100 for a plain import whose full list is refused, and says so', async () => {
    const { client } = cloudFormation(150, undefined, { listFails: true });
    const map = await tryGetCloudFormationResourceMap('Root', client);
    expect(map!.resources.size).toBe(100);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![0]).toContain('Grant cloudformation:ListStackResources');
  });

  it('needs no list for a record name when the first 100 rows hold the nested stack', async () => {
    const { client, calls } = cloudFormation(100, 1, { listFails: true });
    expect(await recordNameOfChild(client)).toBe('Root~Child');
    expect(calls).toEqual(['describe']);
  });

  it('names the refused list, not a missing row, when a record name needs it', async () => {
    const past = cloudFormation(150, 1, { listFails: true });
    await expect(recordNameOfChild(past.client)).rejects.toThrow(
      /cloudformation:ListStackResources/
    );
  });

  it('no other source file reads a named stack with DescribeStackResources', () => {
    const src = join(import.meta.dirname, '../../../src');
    const readers = readdirSync(src, { recursive: true, encoding: 'utf8' })
      .filter((file) => file.endsWith('.ts'))
      .filter((file) =>
        /new DescribeStackResourcesCommand\(\s*\{(?!\s*PhysicalResourceId\b)/.test(
          readFileSync(join(src, file), 'utf8')
        )
      );
    expect(readers).toEqual([join('utils', 'cfn-stack-resources.ts')]);
  });
});
