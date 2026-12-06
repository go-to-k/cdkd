import { describe, it, expect, vi } from 'vite-plus/test';
import {
  deployStackRecordsView,
  dropPendingObservedKey,
} from '../../../src/deployment/stack-records-scope.js';
import type { ResourceState } from '../../../src/types/state.js';

/**
 * go-to-k/cdkd#7784: a delete-time detach (a stage's canary) drops the key
 * from the record's observed side. A record this deploy updated has no
 * observed side yet: its readback is a pending capture the drain installs
 * later, taken BEFORE the detach, so it still holds the detached value. The
 * drop reaches that pending readback too.
 */
const capture = (observed: Record<string, unknown> | undefined) => {
  const observedCaptureTasks = new Map<string, Promise<Record<string, unknown> | undefined>>([
    ['Stage', Promise.resolve(observed)],
  ]);
  return { observedCaptureTasks, recapturedBaselines: new WeakMap<object, object>() };
};

describe('dropPendingObservedKey (#7784)', () => {
  it('the pending readback resolves without the key, keeping every other key', async () => {
    const c = capture({ CanarySetting: { DeploymentId: 'dep-2' }, Description: 'd' });
    dropPendingObservedKey(c, 'Stage', 'CanarySetting');
    expect(await c.observedCaptureTasks.get('Stage')).toEqual({ Description: 'd' });
  });

  it('leaves a readback without the key, a failed read, and another id as they are', async () => {
    const bag = { Description: 'd' };
    const c = capture(bag);
    dropPendingObservedKey(c, 'Stage', 'CanarySetting');
    expect(await c.observedCaptureTasks.get('Stage')).toBe(bag);
    const failed = capture(undefined);
    dropPendingObservedKey(failed, 'Stage', 'CanarySetting');
    expect(await failed.observedCaptureTasks.get('Stage')).toBeUndefined();
    dropPendingObservedKey(c, 'Other', 'CanarySetting');
    expect(c.observedCaptureTasks.has('Other')).toBe(false);
  });

  it('a re-captured baseline keeps its link to the baseline it came from (#3595)', async () => {
    const bag = { CanarySetting: { DeploymentId: 'dep-2' }, Description: 'd' };
    const from = { Description: 'prior' };
    const c = capture(bag);
    c.recapturedBaselines.set(bag, from);
    dropPendingObservedKey(c, 'Stage', 'CanarySetting');
    const stripped = (await c.observedCaptureTasks.get('Stage'))!;
    expect(c.recapturedBaselines.get(stripped)).toBe(from);
  });
});

describe("the deploy view's recordObservedDropped reaches the pending readback (#7784)", () => {
  it('calls the hook whether or not the record has an observed side yet', () => {
    const pending = vi.fn();
    const records: Record<string, ResourceState> = {
      Updated: { resourceType: 'AWS::ApiGateway::Stage', physicalId: 'member', properties: {} } as ResourceState,
      Kept: {
        resourceType: 'AWS::ApiGateway::Stage',
        physicalId: 'live',
        properties: {},
        observedProperties: { CanarySetting: { DeploymentId: 'dep-2' }, Description: 'd' },
      } as ResourceState,
    };
    const view = deployStackRecordsView(records, { ...records }, new Set(), undefined, undefined, undefined, pending);
    expect(view.recordObservedDropped!('Updated', 'CanarySetting')).toBe(true);
    expect(view.recordObservedDropped!('Kept', 'CanarySetting')).toBe(true);
    expect(view.recordObservedDropped!('Missing', 'CanarySetting')).toBe(false);
    expect(pending.mock.calls).toEqual([
      ['Updated', 'CanarySetting'],
      ['Kept', 'CanarySetting'],
    ]);
    expect(records['Kept']!.observedProperties).toEqual({ Description: 'd' });
  });
});
