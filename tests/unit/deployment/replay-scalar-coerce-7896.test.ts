/**
 * go-to-k/cdkd#7896: a REPLAYED record is sent in its schema's scalar types,
 * as a deploy sends a bag, never refused. A record a pre-upgrade `cdkd import`
 * wrote holds `"5"` on an integer member; sent as recorded, Cloud Control and
 * the JSON-protocol SDKs refuse it, stranding a rollback or a drift revert.
 * A key a secret served is sent as resolved.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import { updateWithRollbackRetry } from '../../../src/deployment/rollback-executor/replay-retry.js';
import { applyRevertUpdate } from '../../../src/cli/commands/drift/revert-apply.js';
import type { ApplyRevertUpdateArgs } from '../../../src/cli/commands/drift/revert-outcome.js';
import type { ResourceProvider } from '../../../src/types/resource.js';
import type { ResourceState } from '../../../src/types/state.js';

const ALARM = 'AWS::CloudWatch::Alarm';
const RECORDED = { AlarmName: 'a', EvaluationPeriods: '5', Threshold: 'abc', AlarmDescription: 7 };
const SENT = { AlarmName: 'a', EvaluationPeriods: 5, Threshold: 'abc', AlarmDescription: '7' };

describe('rollback replay: updateWithRollbackRetry', () => {
  it('sends the replayed bag converted, an unconvertible value as recorded', async () => {
    const update = vi.fn(async () => ({ physicalId: 'p', wasReplaced: false, attributes: {} }));
    const provider = { update, disableOuterRetry: true } as unknown as ResourceProvider;
    await updateWithRollbackRetry(
      provider,
      ['A', 'p', ALARM, RECORDED, { AlarmName: 'a' }, undefined],
      'A',
      { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never,
      undefined,
      new Map(),
      (text) => text
    );
    expect((update.mock.calls[0] as unknown[])[3]).toEqual(SENT);
  });

  it('leaves a key a recorded secret served as resolved', async () => {
    const update = vi.fn(async () => ({ physicalId: 'p', wasReplaced: false, attributes: {} }));
    const provider = { update, disableOuterRetry: true } as unknown as ResourceProvider;
    await updateWithRollbackRetry(
      provider,
      ['A', 'p', ALARM, { AlarmName: 'a', EvaluationPeriods: '54321' }, {}, undefined],
      'A',
      { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never,
      undefined,
      new Map([['54321', '{{resolve:secretsmanager:s:SecretString:p}}']]),
      (text) => text
    );
    expect((update.mock.calls[0] as unknown[])[3]).toEqual({ AlarmName: 'a', EvaluationPeriods: '54321' });
  });
});

describe('cdkd drift --revert: applyRevertUpdate', () => {
  it('sends the revert bag converted, an unconvertible value as recorded', async () => {
    const update = vi.fn(async () => ({ physicalId: 'p', wasReplaced: false, attributes: {} }));
    const args = {
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
      tally: { totalFailed: 0, totalUnsupported: 0, totalSucceeded: 0, totalUnresolvable: 0, reverted: [] },
      report: { stackName: 'S', region: 'us-east-1', state: { resources: {} } },
      narrowedByLogicalId: new Map(),
      reRecordedByLogicalId: new Map(),
      settledByRevert: new Map(),
      outcome: {
        kind: 'drifted',
        logicalId: 'A',
        resourceType: ALARM,
        changes: [],
        awsProperties: { AlarmName: 'a', EvaluationPeriods: 9 },
        uncertifiedPaths: [],
      },
      stateResource: {
        physicalId: 'p',
        resourceType: ALARM,
        provisionedBy: 'cc-api',
        properties: RECORDED,
        attributes: {},
        dependencies: [],
      } as unknown as ResourceState,
      provider: { create: vi.fn(), update, delete: vi.fn() },
      secrets: new Map<string, string>(),
      revertBaseline: RECORDED,
      newProperties: RECORDED,
    } as unknown as ApplyRevertUpdateArgs;
    await applyRevertUpdate(args);
    expect(update).toHaveBeenCalledTimes(1);
    expect((update.mock.calls[0] as unknown[])[3]).toEqual(SENT);
  });
});
