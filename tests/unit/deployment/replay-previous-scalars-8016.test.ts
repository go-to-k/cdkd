/**
 * go-to-k/cdkd#8016: the PREVIOUS bag each provider `update()` caller hands
 * the provider is converted like the desired one, driven through the rollback
 * retry and `cdkd drift --revert` entry points (the deploy's in-place update is
 * driven in `deploy-engine-scalar-coerce-7896.test.ts`). A record an older cdkd
 * wrote as the template spelled it (`'True'`) otherwise reaches a provider
 * reading only `true`; a value a recorded secret served stays as resolved.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import { updateWithRollbackRetry } from '../../../src/deployment/rollback-executor/replay-retry.js';
import { applyRevertUpdate } from '../../../src/cli/commands/drift/revert-apply.js';
import type { ApplyRevertUpdateArgs } from '../../../src/cli/commands/drift/revert-outcome.js';
import type { ResourceProvider } from '../../../src/types/resource.js';
import type { ResourceState } from '../../../src/types/state.js';

const ALARM = 'AWS::CloudWatch::Alarm';
const SECRET = '54321';
const secrets = (): Map<string, string> =>
  new Map([[SECRET, '{{resolve:secretsmanager:s:SecretString:p}}']]);
// `ActionsEnabled` is a schema boolean, `EvaluationPeriods` a schema integer
// holding the secret's text (a NoEcho Number parameter's spelling).
const PREVIOUS = { AlarmName: 'a', ActionsEnabled: 'True', EvaluationPeriods: SECRET };
const PREVIOUS_SENT = { AlarmName: 'a', ActionsEnabled: true, EvaluationPeriods: SECRET };

describe('rollback replay: the previous bag is converted (go-to-k/cdkd#8016)', () => {
  it('sends "True" as true and leaves the secret-served text as resolved', async () => {
    const update = vi.fn(async () => ({ physicalId: 'p', wasReplaced: false, attributes: {} }));
    const provider = { update, disableOuterRetry: true } as unknown as ResourceProvider;
    await updateWithRollbackRetry(
      provider,
      ['A', 'p', ALARM, { AlarmName: 'a', ActionsEnabled: false }, PREVIOUS, undefined],
      'A',
      { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never,
      undefined,
      secrets(),
      (text) => text
    );
    expect((update.mock.calls[0] as unknown[])[4]).toEqual(PREVIOUS_SENT);
  });
});

describe('cdkd drift --revert: the previous bag is converted (go-to-k/cdkd#8016)', () => {
  it('sends "True" as true and leaves the secret-served text as resolved', async () => {
    const update = vi.fn(async () => ({ physicalId: 'p', wasReplaced: false, attributes: {} }));
    const desired = { AlarmName: 'a', ActionsEnabled: false, EvaluationPeriods: SECRET };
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
        awsProperties: PREVIOUS,
        uncertifiedPaths: [],
      },
      stateResource: {
        physicalId: 'p',
        resourceType: ALARM,
        provisionedBy: 'cc-api',
        properties: desired,
        attributes: {},
        dependencies: [],
      } as unknown as ResourceState,
      provider: { create: vi.fn(), update, delete: vi.fn() },
      secrets: secrets(),
      revertBaseline: desired,
      newProperties: desired,
    } as unknown as ApplyRevertUpdateArgs;
    await applyRevertUpdate(args);
    expect(update).toHaveBeenCalledTimes(1);
    expect((update.mock.calls[0] as unknown[])[4]).toEqual(PREVIOUS_SENT);
  });
});
