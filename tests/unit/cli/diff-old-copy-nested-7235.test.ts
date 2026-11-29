/**
 * go-to-k/cdkd#7235: `cdkd diff` lists a stack's old copies (its
 * `supersededResources`) where the deploy deletes them: the root, a nested
 * child whose row the deploy runs, and a removed child (its destroy deletes
 * them). Not under an unchanged row: the deploy runs no engine there, so it
 * deletes nothing, and `--fail` would stay red over a deploy that does nothing.
 * Under a row holding a pending count it does (go-to-k/cdkd#7243).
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

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildDiffTree, treeHasChanges } from '../../../src/cli/commands/diff-recursive.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';
import type { S3StateBackend } from '../../../src/state/s3-state-backend.js';
import { PENDING_CHILD_DELETES_KEY } from '../../../src/provisioning/providers/nested-stack/shared.js';

const ROLE = 'AWS::IAM::Role';
const roleProps = { AssumeRolePolicyDocument: { Version: '2012-10-17', Statement: [] } };
const role = (physicalId: string): ResourceState => ({
  physicalId,
  resourceType: ROLE,
  properties: roleProps,
  attributes: {},
  dependencies: [],
});
const record = (
  stackName: string,
  resources: Record<string, ResourceState>,
  oldRole?: string
): StackState => ({
  stackName,
  region: 'us-east-1',
  version: 16,
  lastModified: 0,
  outputs: {},
  resources,
  ...(oldRole !== undefined && {
    supersededResources: [{ logicalId: 'R', supersededAt: 1, state: role(oldRole) }],
  }),
});
const childRow = (input: string, pending?: number): ResourceState => ({
  physicalId: 'arn:aws:cloudformation:us-east-1:123456789012:stack/x/1',
  resourceType: 'AWS::CloudFormation::Stack',
  properties: {
    Parameters: { In: input },
    ...(pending !== undefined && { [PENDING_CHILD_DELETES_KEY]: pending }),
  },
  attributes: {},
  dependencies: [],
});

async function diffTree(opts: {
  childInput?: string;
  templateHasChild: boolean;
  pending?: number;
}) {
  const dir = mkdtempSync(join(tmpdir(), 'cdkd-7235-nested-'));
  try {
    writeFileSync(
      join(dir, 'child.json'),
      JSON.stringify({
        Parameters: { In: { Type: 'String' } },
        Resources: { R: { Type: ROLE, Properties: roleProps } },
      })
    );
    const template = {
      Resources: {
        R: { Type: ROLE, Properties: roleProps },
        ...(opts.templateHasChild && {
          Child: {
            Type: 'AWS::CloudFormation::Stack',
            Metadata: { 'aws:asset:path': 'child.json' },
            Properties: { Parameters: { In: opts.childInput } },
          },
        }),
      },
    } as unknown as CloudFormationTemplate;
    const states: Record<string, StackState> = {
      S: record('S', { R: role('root-new'), Child: childRow('a', opts.pending) }, 'root-old'),
      'S~Child': record('S~Child', { R: role('child-new') }, 'child-old'),
    };
    return await buildDiffTree({
      stackName: 'S',
      displayName: 'S',
      region: 'us-east-1',
      template,
      nestedTemplates: { Child: join(dir, 'child.json') },
      recursive: true,
      stateBackend: {
        getState: async (name: string) => (states[name] ? { state: states[name], etag: 'e' } : null),
      } as unknown as S3StateBackend,
      diffCalculator: new DiffCalculator(),
      isNestedChild: false,
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const oldCopyIds = (destructive: { logicalId: string; oldCopy?: true }[] | undefined) =>
  (destructive ?? []).filter((c) => c.oldCopy === true).map((c) => c.logicalId);

describe('cdkd diff: the old copies of nested stacks (#7235)', () => {
  it('lists the root and a child whose row the deploy runs', async () => {
    const tree = await diffTree({ childInput: 'b', templateHasChild: true });
    expect(tree.changes.get('Child')?.changeType).toBe('UPDATE');
    expect(oldCopyIds(tree.destructiveChanges)).toEqual(['R']);
    const child = tree.children.find((c) => c.stackName === 'S~Child');
    expect(oldCopyIds(child?.destructiveChanges)).toEqual(['R']);
  });

  it('leaves out a child under an unchanged row, which no deploy deletes there', async () => {
    const tree = await diffTree({ childInput: 'a', templateHasChild: true });
    expect(tree.changes.get('Child')?.changeType).toBe('NO_CHANGE');
    const child = tree.children.find((c) => c.stackName === 'S~Child');
    expect(child).toBeDefined();
    expect(oldCopyIds(child?.destructiveChanges)).toEqual([]);
    // The root's own old copy still counts.
    expect(oldCopyIds(tree.destructiveChanges)).toEqual(['R']);
    expect(treeHasChanges(tree)).toBe(true);
  });

  // go-to-k/cdkd#7243: an old copy the child still owes is pending on the
  // row, so the row changes and the deploy runs the child, which retries it.
  it('lists a child under a row whose record holds it pending', async () => {
    const tree = await diffTree({ childInput: 'a', templateHasChild: true, pending: 1 });
    expect(tree.changes.get('Child')?.changeType).toBe('UPDATE');
    const child = tree.children.find((c) => c.stackName === 'S~Child');
    expect(oldCopyIds(child?.destructiveChanges)).toEqual(['R']);
  });

  it("lists a removed child's, which its destroy deletes", async () => {
    const tree = await diffTree({ templateHasChild: false });
    expect(tree.changes.get('Child')?.changeType).toBe('DELETE');
    const child = tree.children.find((c) => c.stackName === 'S~Child');
    expect(oldCopyIds(child?.destructiveChanges)).toEqual(['R']);
  });
});
