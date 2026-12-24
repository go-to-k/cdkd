/**
 * go-to-k/cdkd#8666: `cdkd diff` of a producer alone shows an old copy held
 * for consumers (go-to-k/cdkd#7017) that a stack outside the selection still
 * names as kept, naming that stack, not as destructive, as the deploy of the
 * same selection keeps it. With the consumer in the selection it is a delete.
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

import { buildDiffTree, treeHasChanges } from '../../../src/cli/commands/diff-recursive.js';
import { treeDestructiveChanges, treeIsWorthRendering } from '../../../src/cli/commands/diff-recursive/tree.js';
import { renderDiffTree } from '../../../src/cli/commands/diff-recursive/render.js';
import { diffTreeToJson } from '../../../src/cli/commands/diff-recursive/json.js';
import { keptOldCopiesReaders } from '../../../src/cli/commands/diff-recursive/kept-old-copies.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';
import type { S3StateBackend } from '../../../src/state/s3-state-backend.js';

const ROLE = 'AWS::IAM::Role';
const roleProps = { AssumeRolePolicyDocument: { Version: '2012-10-17', Statement: [] } };
const OLD_ARN = 'arn:aws:iam::123456789012:role/app-role-old';
const role = (physicalId: string): ResourceState => ({
  physicalId,
  resourceType: ROLE,
  properties: roleProps,
  attributes: { Arn: physicalId === 'role-old' ? OLD_ARN : `arn:aws:iam::123456789012:role/${physicalId}` },
  dependencies: [],
});

function states(held: boolean): Record<string, StackState> {
  return {
    Prod: {
      stackName: 'Prod',
      region: 'us-east-1',
      version: 18,
      lastModified: 0,
      outputs: {},
      resources: { R: role('role-new') },
      supersededResources: [
        { logicalId: 'R', supersededAt: 1, state: role('role-old'), ...(held && { heldForConsumers: true as const }) },
      ],
    } as StackState,
    Cons: {
      stackName: 'Cons',
      region: 'us-east-1',
      version: 18,
      lastModified: 0,
      outputs: {},
      resources: {
        Fn: {
          physicalId: 'fn',
          resourceType: 'AWS::Lambda::Function',
          properties: { Role: OLD_ARN },
          attributes: {},
          dependencies: [],
        },
      },
      imports: [{ sourceStack: 'Prod', sourceRegion: 'us-east-1', exportName: 'Prod:RoleArn' }],
    } as unknown as StackState,
  };
}

const appStack = (stackName: string, dependencyNames: string[] = []) => ({
  stackName,
  template: { Resources: {} },
  dependencyNames,
});
/** `Dep` depends on `Cons`: `cdkd deploy Prod Dep` runs `Cons` too. */
const app: Record<string, ReturnType<typeof appStack>> = {
  Prod: appStack('Prod'),
  Cons: appStack('Cons'),
  Dep: appStack('Dep', ['Cons']),
};

async function diffProducer(opts: { held: boolean; selection: string[] }) {
  const records = states(opts.held);
  const listStacks = vi.fn(async () =>
    Object.keys(records).map((stackName) => ({ stackName, region: 'us-east-1' }))
  );
  const backend = {
    getState: async (name: string) => (records[name] ? { state: structuredClone(records[name]), etag: 'e' } : null),
    listStacks,
  } as unknown as S3StateBackend;
  const keptFor = keptOldCopiesReaders(
    backend,
    opts.selection.map((name) => app[name]!),
    Object.values(app),
    async () => 'us-east-1',
    { cfnFallback: false, profile: undefined }
  );
  const tree = await buildDiffTree({
    stackName: 'Prod',
    displayName: 'Prod',
    region: 'us-east-1',
    template: { Resources: { R: { Type: ROLE, Properties: roleProps } } } as unknown as CloudFormationTemplate,
    nestedTemplates: {},
    recursive: false,
    stateBackend: backend,
    diffCalculator: new DiffCalculator(),
    isNestedChild: false,
    keptOldCopiesFor: keptFor('Prod', 'us-east-1'),
  });
  const lines: string[] = [];
  renderDiffTree(tree, true, (line) => lines.push(line));
  return { tree, lines, listStacks };
}

const oldCopies = (tree: Parameters<typeof treeDestructiveChanges>[0]) =>
  treeDestructiveChanges(tree).filter((c) => c.oldCopy === true).map((c) => c.logicalId);

describe('cdkd diff: an old copy a consumer outside the selection uses (#8666)', () => {
  it('of the producer alone: kept, naming the consumer, not destructive', async () => {
    const { tree, lines } = await diffProducer({ held: true, selection: ['Prod'] });
    expect(oldCopies(tree)).toEqual([]);
    expect(treeHasChanges(tree)).toBe(false);
    expect(treeIsWorthRendering(tree)).toBe(true);
    expect(tree.keptOldCopies).toEqual([
      { stackName: 'Prod', logicalId: 'R', resourceType: ROLE, heldBy: ['Cons'] },
    ]);
    expect(lines.join('\n')).toContain(
      '1 old resource(s) an earlier deploy replaced, kept, not deleted: R (AWS::IAM::Role), still used by Cons'
    );
    expect(lines.join('\n')).not.toContain('to delete');
    expect(diffTreeToJson(tree).keptOldCopies).toEqual([
      { logicalId: 'R', resourceType: ROLE, heldBy: ['Cons'] },
    ]);
  });

  it('of the producer and its consumer: the deploy deletes it, so it is destructive', async () => {
    const { tree, lines } = await diffProducer({ held: true, selection: ['Prod', 'Cons'] });
    expect(oldCopies(tree)).toEqual(['R']);
    expect(tree.keptOldCopies).toEqual([]);
    expect(diffTreeToJson(tree).keptOldCopies).toBeUndefined();
    expect(lines.join('\n')).toContain('1 old resource(s) an earlier deploy replaced, to delete: R');
  });

  it('of the producer and a stack depending on the consumer: the deploy runs the consumer too', async () => {
    const { tree } = await diffProducer({ held: true, selection: ['Prod', 'Dep'] });
    expect(oldCopies(tree)).toEqual(['R']);
    expect(tree.keptOldCopies).toEqual([]);
  });

  it('an entry not held for consumers is destructive, and nothing else is read', async () => {
    const { tree, listStacks } = await diffProducer({ held: false, selection: ['Prod'] });
    expect(oldCopies(tree)).toEqual(['R']);
    expect(listStacks).not.toHaveBeenCalled();
  });
});
