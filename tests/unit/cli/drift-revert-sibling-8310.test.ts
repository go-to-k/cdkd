import { describe, it, expect, vi } from 'vite-plus/test';
import { UNREVIEWED_SIBLING_WRITERS } from '../../../src/provisioning/unreviewed-sibling-writers.generated.js';
import { siblingRevertRefusal } from '../../../src/cli/commands/drift/revert-sibling.js';
import { applyRevertUpdate } from '../../../src/cli/commands/drift/revert-apply.js';
import type { ApplyRevertUpdateArgs } from '../../../src/cli/commands/drift/revert-outcome.js';

const change = (path: string) => ({ path, awsValue: 'live', stateValue: undefined });
const sibling = (resourceType: string) => ({
  resourceType, physicalId: 'hidden-physical-id', properties: { Target: '***' },
});

describe('unclassified sibling writers on drift --revert (#8310)', () => {
  it('protects every candidate subtree, and only with a writer in the same stack', () => {
    const failures: string[] = [];
    for (const [resourceType, writers] of UNREVIEWED_SIBLING_WRITERS) {
      for (const { child, keys } of writers) {
        const types = new Set([resourceType, child]);
        const other = { resourceType, changes: [change('Unrelated')] };
        for (const key of keys) {
          const root = key === '*' ? 'DesiredCapacity' : key;
          const drift = { resourceType, changes: [change(`${root}.hidden-path`)] };
          const held = { [root]: ['a', 'hidden-member'] };
          const absent = { [root]: undefined };
          const resend = { writeOnlyResend: [root] };
          const alone = new Set([resourceType]);
          const checks = {
            nested: siblingRevertRefusal(drift, types),
            root: siblingRevertRefusal({ resourceType, changes: [change(root)] }, types),
            resend: siblingRevertRefusal(other, types, resend),
            add: siblingRevertRefusal(other, types, { previous: {}, desired: held }),
            remove: siblingRevertRefusal(other, types, { previous: held, desired: {} }),
            addUndefined: siblingRevertRefusal(other, types, { previous: {}, desired: absent }),
            removeUndefined: siblingRevertRefusal(other, types, { previous: absent, desired: {} }),
            replace: siblingRevertRefusal(other, types, {
              previous: held, desired: { [root]: ['a', 'c'] },
            }),
          };
          for (const [arm, reason] of Object.entries(checks)) {
            if (!reason?.includes(child) || reason.includes('hidden')) {
              failures.push(`${arm}: ${child} -> ${resourceType} ${key}`);
            }
          }
          if (siblingRevertRefusal(drift, alone) ||
              siblingRevertRefusal(other, alone, resend) ||
              siblingRevertRefusal(other, alone, { previous: {}, desired: held }) ||
              (key !== '*' && (
                siblingRevertRefusal(other, types, { writeOnlyResend: ['Unrelated'] }) ||
                siblingRevertRefusal(other, types, { previous: held, desired: structuredClone(held) })
              ))) {
            failures.push(`unexpected refusal: ${child} -> ${resourceType} ${key}`);
          }
        }
      }
    }
    expect(UNREVIEWED_SIBLING_WRITERS.size).toBeGreaterThan(0);
    expect(failures).toEqual([]);
  });

  it.each([
    ['cc-api', {}, { CapacityProviders: ['hidden-provider'] }],
    ['sdk', {}, { CapacityProviders: ['hidden-provider'] }],
    ['cc-api', { CapacityProviders: ['FARGATE', 'hidden-provider'] }, { CapacityProviders: ['FARGATE'] }],
    ['sdk', { CapacityProviders: ['FARGATE', 'hidden-provider'] }, { CapacityProviders: ['FARGATE'] }],
  ] as const)('stops a %s payload changing a member outside the planned paths (%#)', async (route, previous, desired) => {
    const resourceType = 'AWS::ECS::Cluster';
    const stateResource = { ...sibling(resourceType), provisionedBy: route, properties: {} };
    const update = vi.fn();
    const warn = vi.fn();
    const args = {
      logger: { warn, error: vi.fn(), info: vi.fn(), debug: vi.fn() },
      tally: { totalSucceeded: 0, totalUnsupported: 0, totalFailed: 0, totalUnresolvable: 0, totalSiblingRefused: 0, reverted: [] },
      report: {
        stackName: 'Stack', region: 'us-east-1',
        state: { resources: { Cluster: stateResource, Writer: sibling('AWS::ECS::CapacityProvider') } },
      },
      narrowedByLogicalId: new Map(), reRecordedByLogicalId: new Map(), settledByRevert: new Map(),
      outcome: {
        kind: 'drifted', logicalId: 'Cluster', resourceType,
        changes: [change('ClusterSettings')], uncertifiedPaths: [],
        awsProperties: previous,
      },
      stateResource, provider: { update }, secrets: new Map(), revertBaseline: {},
      newProperties: desired,
    } as unknown as ApplyRevertUpdateArgs;
    await applyRevertUpdate(args);
    expect(update).not.toHaveBeenCalled();
    expect(args.tally).toMatchObject({ totalSiblingRefused: 1, totalSucceeded: 0 });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('AWS::ECS::CapacityProvider'));
    expect(warn.mock.calls.flat().join(' ')).not.toContain('hidden');
  });
});
