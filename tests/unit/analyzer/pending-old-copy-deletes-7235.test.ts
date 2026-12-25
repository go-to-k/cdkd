/**
 * go-to-k/cdkd#7235: the old copy of a replaced resource an earlier deploy
 * could not delete stays in `supersededResources`, and the next deploy deletes
 * it. `cdkd diff`, `--fail-on destructive`, `--require-approval` and the
 * deploy's plan line must count it, though no template change carries it.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import {
  formatDestructiveChange,
  pendingOldCopyDeletes,
  type DestructiveChange,
} from '../../../src/analyzer/destructive-changes.js';
import { withMovedTo } from '../../../src/analyzer/refactor-hints.js';
import {
  diffTreeToJson,
  nodeHasChanges,
  renderDiffTree,
  treeDestructiveChanges,
  type DiffTreeNode,
} from '../../../src/cli/commands/diff-recursive.js';
import {
  requireDeploymentApproval,
  requireOldCopiesApproval,
} from '../../../src/deployment/deployment-approval.js';
import type { DeploymentApprovalRequest } from '../../../src/deployment/deploy-engine/options.js';
import {
  plannedChangeCounts,
  plannedChangesLine,
} from '../../../src/deployment/deploy-engine/deploy-flow/change-summary.js';
import type {
  ResourceChange,
  ResourceState,
  SupersededResourceRecord,
} from '../../../src/types/state.js';

const PROJ = 'AWS::CodeBuild::Project';
const record = (physicalId: string, resourceType = PROJ): ResourceState => ({
  physicalId,
  resourceType,
  properties: {},
});
const entry = (logicalId: string, state: ResourceState): SupersededResourceRecord => ({
  logicalId,
  supersededAt: 1,
  state,
});

const OLD_COPY: DestructiveChange = {
  stackName: 'S',
  logicalId: 'Proj',
  resourceType: PROJ,
  impact: 'WILL_DESTROY',
  oldCopy: true,
};

describe('pendingOldCopyDeletes', () => {
  it('lists an old copy no record holds, with its recorded construct path', () => {
    const oldRecord = { ...record('proj-v1'), constructPath: 'S/Proj/Resource' };
    expect(
      pendingOldCopyDeletes('S', {
        resources: { Proj: record('proj-v2') },
        supersededResources: [entry('Proj', oldRecord)],
      })
    ).toEqual([{ ...OLD_COPY, constructPath: 'S/Proj/Resource' }]);
  });

  it('leaves out a rotated key kept for its readers, which no deploy deletes (#8841)', () => {
    expect(
      pendingOldCopyDeletes('S', {
        resources: { Key: record('AKIANEWEXAMPLE', 'AWS::IAM::AccessKey') },
        supersededResources: [
          {
            ...entry('Key', record('AKIAHELDEXAMPLE', 'AWS::IAM::AccessKey')),
            heldForCredentialReaders: { holders: [{ logicalId: 'Param' }] },
          },
        ],
      })
    ).toEqual([]);
  });

  it('leaves out an old IAM user owning a kept rotated key, never deleted with it (#8841)', () => {
    const user = record('u-old', 'AWS::IAM::User');
    const key = { ...record('AKIAHELDEXAMPLE', 'AWS::IAM::AccessKey'), properties: { UserName: 'u-old' } };
    const other = record('u-other', 'AWS::IAM::User');
    expect(
      pendingOldCopyDeletes('S', {
        resources: { User: record('u-new', 'AWS::IAM::User') },
        supersededResources: [
          entry('User', user),
          entry('Other', other),
          { ...entry('Key', key), heldForCredentialReaders: { holders: [{ logicalId: 'Param' }] } },
        ],
      }).map((c) => c.logicalId)
    ).toEqual(['Other']);
  });

  it('leaves out an old copy a record holds again, which the deploy drops without deleting', () => {
    expect(
      pendingOldCopyDeletes('S', {
        resources: { Proj: record('proj-v1') },
        supersededResources: [entry('Proj', record('proj-v1'))],
      })
    ).toEqual([]);
  });

  // go-to-k/cdkd#9244: a bucket's policy is recorded under the bucket's name and moves with it.
  it('lists an old copy whose id only a record of another type holds, which the deploy may delete', () => {
    expect(
      pendingOldCopyDeletes('S', {
        resources: { Proj: record('proj-v2'), Policy: record('proj-v1', 'AWS::S3::BucketPolicy') },
        supersededResources: [entry('Proj', record('proj-v1'))],
      })
    ).toEqual([OLD_COPY]);
  });

  it('answers nothing for a record without the field, and skips a malformed entry', () => {
    expect(pendingOldCopyDeletes('S', { resources: {} })).toEqual([]);
    expect(pendingOldCopyDeletes('S', undefined)).toEqual([]);
    expect(
      pendingOldCopyDeletes('S', {
        resources: {},
        supersededResources: [{ logicalId: 'X' } as never, entry('Proj', record('proj-v1'))],
      })
    ).toEqual([OLD_COPY]);
  });

  it('lists one held for its consumers, whose deploy may keep it, and skips CDK metadata', () => {
    expect(
      pendingOldCopyDeletes('S', {
        resources: {},
        supersededResources: [
          { ...entry('Proj', record('proj-v1')), heldForConsumers: true },
          entry('CDKMetadata', record('m', 'AWS::CDK::Metadata')),
        ],
      })
    ).toEqual([OLD_COPY]);
  });

  it('names the old copy in the approval line', () => {
    expect(formatDestructiveChange(OLD_COPY)).toBe(
      `S: ${PROJ} Proj (the old copy an earlier deploy replaced) will be destroyed`
    );
  });

  it('gets no refactor hint: the live record under its id is the new copy', () => {
    const hints = new Map([['Proj', { stackName: 'S', logicalId: 'Other' }]]);
    expect(withMovedTo([OLD_COPY], hints as never)).toEqual([OLD_COPY]);
  });
});

function node(destructiveChanges: DestructiveChange[]): DiffTreeNode {
  return {
    stackName: 'S',
    displayName: 'S',
    region: 'us-east-1',
    changes: new Map(),
    ccApiRoutes: new Map(),
    outputChanges: [],
    adoptedOrphans: [],
    unreadable: [],
    unreadableContainers: [],
    unreadableOrphans: [],
    destructiveChanges,
    blocking: [],
    children: [],
  };
}

describe('cdkd diff over an old copy', () => {
  it('is a change (--fail), a destructive one (--fail-on destructive), and is printed', () => {
    const n = node([OLD_COPY]);
    expect(nodeHasChanges(n)).toBe(true);
    expect(nodeHasChanges(node([]))).toBe(false);
    expect(treeDestructiveChanges(n)).toEqual([OLD_COPY]);
    const lines: string[] = [];
    renderDiffTree(n, true, (m) => lines.push(m));
    expect(lines).toContain(`1 old resource(s) an earlier deploy replaced, to delete: Proj (${PROJ})`);
  });

  it('is marked in --json', () => {
    expect(diffTreeToJson(node([OLD_COPY])).destructiveChanges).toEqual([
      { logicalId: 'Proj', resourceType: PROJ, impact: 'WILL_DESTROY', oldCopy: true },
    ]);
  });
});

describe('--require-approval over an old copy', () => {
  const update: ResourceChange = {
    logicalId: 'Other',
    changeType: 'UPDATE',
    resourceType: 'AWS::IAM::Policy',
    propertyChanges: [],
  };
  const records = { Proj: record('proj-v2'), Other: record('pol', 'AWS::IAM::Policy') };
  const supersededResources = [entry('Proj', record('proj-v1'))];
  const run = (
    level: 'never' | 'any-change' | 'broadening' | 'destructive',
    changes: ResourceChange[],
    approve: (r: DeploymentApprovalRequest) => Promise<boolean>
  ) =>
    requireDeploymentApproval({
      options: { requireApproval: level, approveDeployment: approve },
      stackName: 'S',
      changes,
      records,
      supersededResources,
      template: { Resources: {} },
    });

  it('asks under destructive when the only destructive work is the old copy', async () => {
    const approve = vi.fn(async (_r: DeploymentApprovalRequest) => true);
    await run('destructive', [update], approve);
    expect(approve).toHaveBeenCalledTimes(1);
    expect(approve.mock.calls[0]![0].destructiveChanges).toEqual([OLD_COPY]);
  });

  it('asks under any-change with no resource change, and refuses on a no', async () => {
    const approve = vi.fn(async (_r: DeploymentApprovalRequest) => false);
    await expect(run('any-change', [], approve)).rejects.toThrow(/was not approved/);
    expect(approve).toHaveBeenCalledTimes(1);
  });

  it('does not ask without one', async () => {
    const approve = vi.fn(async (_r: DeploymentApprovalRequest) => true);
    await requireDeploymentApproval({
      options: { requireApproval: 'destructive', approveDeployment: approve },
      stackName: 'S',
      changes: [update],
      records,
      template: { Resources: {} },
    });
    expect(approve).not.toHaveBeenCalled();
  });
});

describe('requireOldCopiesApproval (the no-change path)', () => {
  const state = {
    resources: { Proj: record('proj-v2') },
    supersededResources: [entry('Proj', record('proj-v1'))],
  };

  it.each(['destructive', 'any-change'] as const)('asks under %s', async (level) => {
    const approve = vi.fn(async (_r: DeploymentApprovalRequest) => true);
    await requireOldCopiesApproval({
      options: { requireApproval: level, approveDeployment: approve },
      stackName: 'S',
      state,
    });
    expect(approve).toHaveBeenCalledTimes(1);
    expect(approve.mock.calls[0]![0]).toMatchObject({ level, destructiveChanges: [OLD_COPY] });
  });

  it('throws on a no', async () => {
    await expect(
      requireOldCopiesApproval({
        options: { requireApproval: 'destructive', approveDeployment: async () => false },
        stackName: 'S',
        state,
      })
    ).rejects.toThrow(/was not approved \(--require-approval=destructive\)/);
  });

  it('does not ask under broadening or never, or with nothing to delete', async () => {
    const approve = vi.fn(async (_r: DeploymentApprovalRequest) => true);
    for (const level of ['broadening', 'never'] as const) {
      await requireOldCopiesApproval({
        options: { requireApproval: level, approveDeployment: approve },
        stackName: 'S',
        state,
      });
    }
    await requireOldCopiesApproval({
      options: { requireApproval: 'destructive', approveDeployment: approve },
      stackName: 'S',
      state: { resources: state.resources },
    });
    expect(approve).not.toHaveBeenCalled();
  });
});

describe("the deploy's plan line", () => {
  const counts = { create: 0, update: 2, delete: 0, orphan: 0 };
  // Strip ANSI colors.
  // eslint-disable-next-line no-control-regex
  const plain = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, '');

  it('counts the old copies it deletes', () => {
    const planned = plannedChangeCounts(
      [{ logicalId: 'Proj', changeType: 'UPDATE', resourceType: PROJ }],
      {
        resources: { Proj: record('proj-v2') },
        supersededResources: [entry('Proj', record('proj-v1'))],
      },
      undefined
    );
    expect(planned).toEqual({ create: 0, update: 1, delete: 0, orphan: 0, oldCopies: 1 });
    expect(plain(plannedChangesLine({ ...counts, oldCopies: 1 }))).toBe(
      'Changes: 0 to create, 2 to update, 0 to delete, 1 old resource(s) an earlier deploy replaced to delete'
    );
  });

  it('is unchanged without one', () => {
    expect(plain(plannedChangesLine(counts))).toBe('Changes: 0 to create, 2 to update, 0 to delete');
  });
});
