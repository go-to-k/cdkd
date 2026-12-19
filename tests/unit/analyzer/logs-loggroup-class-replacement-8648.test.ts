import { describe, it, expect, vi } from 'vite-plus/test';

// go-to-k/cdkd#8648: CloudFormation REPLACES an `AWS::Logs::LogGroup` whose
// `LogGroupClass` changes, a removal from INFREQUENT_ACCESS included (new
// physical id, back to STANDARD), and keeps it on a removal from STANDARD
// (#8058). The diff planned an in-place update, which only the SDK provider's
// update() refused; on the Cloud Control route the update reached AWS and
// failed with "LogGroupClass is a Create-Only Property". Driven through the
// whole diff, then the stateful-replacement guard the deploy runs before a
// replacement.

vi.mock('../../../src/utils/logger.js', () => {
  const noop = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  return { getLogger: () => ({ ...noop, child: () => noop }) };
});

vi.mock('../../../src/provisioning/create-only-properties.js', async () => {
  const actual = await vi.importActual<
    typeof import('../../../src/provisioning/create-only-properties.js')
  >('../../../src/provisioning/create-only-properties.js');
  const { CREATE_ONLY_PATHS_SNAPSHOT } = await vi.importActual<
    typeof import('../../../src/provisioning/create-only-snapshot.generated.js')
  >('../../../src/provisioning/create-only-snapshot.generated.js');
  return {
    ...actual,
    getCreateOnlyPropertyPaths: async (type: string) =>
      actual.withSpecReplacementPaths(type, CREATE_ONLY_PATHS_SNAPSHOT.get(type) ?? []),
  };
});

import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { refuseStatefulPropertyReplacement } from '../../../src/deployment/deploy-engine/update-replace/preflight.js';
import type { ResourceChange, ResourceState, StackState } from '../../../src/types/state.js';

const LG = 'AWS::Logs::LogGroup';
const BASE = { RetentionInDays: 1 };

const bag = (cls: unknown): Record<string, unknown> =>
  cls === undefined ? { ...BASE } : { ...BASE, LogGroupClass: cls };

async function diff(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
  provisionedBy: 'sdk' | 'cc-api' = 'cc-api'
): Promise<ResourceChange | undefined> {
  const state = {
    version: 1,
    stackName: 'Lg8648',
    resources: {
      Lg: {
        physicalId: 'Lg8648-Lg-abc',
        resourceType: LG,
        properties: before,
        attributes: {},
        provisionedBy,
      },
    },
    outputs: {},
    lastModified: 0,
  } as unknown as StackState;
  const changes = await new DiffCalculator().calculateDiff(state, {
    Resources: { Lg: { Type: LG, Properties: after } },
  });
  return changes.get('Lg');
}

const classChange = (change: ResourceChange | undefined) =>
  change?.propertyChanges?.find((c) => c.path === 'LogGroupClass');

describe('AWS::Logs::LogGroup LogGroupClass replacement (go-to-k/cdkd#8648)', () => {
  it.each([
    ['INFREQUENT_ACCESS removed', 'INFREQUENT_ACCESS', undefined],
    ['DELIVERY removed', 'DELIVERY', undefined],
    ['absent to INFREQUENT_ACCESS', undefined, 'INFREQUENT_ACCESS'],
    ['STANDARD to INFREQUENT_ACCESS', 'STANDARD', 'INFREQUENT_ACCESS'],
    ['INFREQUENT_ACCESS to STANDARD', 'INFREQUENT_ACCESS', 'STANDARD'],
  ])('replaces the log group: %s', async (_label, before, after) => {
    for (const route of ['cc-api', 'sdk'] as const) {
      const change = await diff(bag(before), bag(after), route);
      expect(change?.changeType, route).toBe('UPDATE');
      expect(classChange(change)?.requiresReplacement, route).toBe(true);
    }
  });

  it.each([
    ['STANDARD removed', 'STANDARD', undefined],
    ['STANDARD declared on an absent class', undefined, 'STANDARD'],
  ])('keeps the log group: %s (the default class)', async (_label, before, after) => {
    const change = await diff(bag(before), bag(after));
    const pc = classChange(change);
    expect(pc, 'the diff still records the edit').toBeDefined();
    expect(pc?.requiresReplacement).toBe(false);
  });

  it('still needs --force-stateful-recreation for the replacement', async () => {
    const before = bag('INFREQUENT_ACCESS');
    const change = await diff(before, bag(undefined));
    if (change === undefined) throw new Error('no change for Lg');
    const record = {
      physicalId: 'Lg8648-Lg-abc',
      resourceType: LG,
      properties: before,
      observedProperties: before,
      attributes: {},
      dependencies: [],
      provisionedBy: 'cc-api',
    } as unknown as ResourceState;
    const guard = (forceStatefulRecreation: boolean): void =>
      refuseStatefulPropertyReplacement(
        { forceStatefulRecreation, replace: false, stackRegion: 'us-east-1' },
        {
          change,
          currentProps: before,
          currentResource: record,
          logicalId: 'Lg',
          oldResourceType: LG,
          resourceType: LG,
          typeChanged: false,
        }
      );
    let refusal: unknown;
    try {
      guard(false);
    } catch (error) {
      refusal = error;
    }
    expect((refusal as { code?: string } | undefined)?.code).toBe('STATEFUL_REPLACE_BLOCKED');
    // The integ arm (loggroup-class-guard phases 2 and 5) greps this phrase.
    expect((refusal as Error).message).toContain(
      'requires replacement (immutable property changed: LogGroupClass'
    );
    expect(() => guard(true)).not.toThrow();
  });

  it('asks a named log group for --replace too, which frees the name first (#8122)', async () => {
    const before = { ...bag('INFREQUENT_ACCESS'), LogGroupName: '/app/named' };
    const after = { ...bag(undefined), LogGroupName: '/app/named' };
    const change = await diff(before, after);
    if (change === undefined) throw new Error('no change for Lg');
    const record = {
      physicalId: '/app/named',
      resourceType: LG,
      properties: before,
      observedProperties: before,
      attributes: {},
      dependencies: [],
      provisionedBy: 'cc-api',
    } as unknown as ResourceState;
    const message = (replace: boolean): string => {
      try {
        refuseStatefulPropertyReplacement(
          { forceStatefulRecreation: false, replace, stackRegion: 'us-east-1' },
          {
            change,
            currentProps: before,
            currentResource: record,
            logicalId: 'Lg',
            oldResourceType: LG,
            resourceType: LG,
            typeChanged: false,
          }
        );
      } catch (error) {
        return (error as Error).message;
      }
      throw new Error('the guard did not refuse');
    };
    // The integ arm (loggroup-class-guard phases 2 and 3b) greps this phrase.
    expect(message(false)).toContain('--force-stateful-recreation alone cannot replace it');
    expect(message(true)).not.toContain('--force-stateful-recreation alone cannot replace it');
  });
});
