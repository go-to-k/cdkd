/**
 * go-to-k/cdkd#8726: the revert of a COMPLETED update hands its Cloud Control
 * re-send the record's values of each unsettled key (go-to-k/cdkd#8724), but
 * a forward update whose read-back lagged (go-to-k/cdkd#7099) recorded the
 * PREVIOUS value there, so a nested member only the forward template added was
 * never removed once the forward write landed. The completed op now journals
 * the forward template's value of each key it left unsettled
 * (`forwardUnsettledValues`), and the revert takes that value instead.
 */
import { describe, it, expect, vi } from 'vite-plus/test';

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({}),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

import { forwardUnsettledField } from '../../../src/state/unsettled-properties.js';
import {
  resender,
  withPreviousAtPaths,
} from '../../../src/provisioning/cloud-control/unapplied-update.js';
import { JsonPatchGenerator } from '../../../src/provisioning/json-patch-generator.js';
import {
  replayRollback,
  type CompletedOperation,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import type { ResourceState } from '../../../src/types/state.js';

/**
 * The forward update added `X.C` and changed `X.A`; its read-back showed
 * neither, so the record kept the old `X`. Later only `C` landed: AWS shows the
 * old `A` (so the revert re-sends `X` as its declared leaves) beside `C` and a
 * member AWS filled in.
 */
const OLD_X = { A: 1 };
const FORWARD_X = { A: 2, C: 'added' };
const LIVE_X = { A: 1, C: 'added', Filled: 'aws' };

describe('forwardUnsettledField', () => {
  it('the attempted value of each key the written record names unsettled', () => {
    expect(
      forwardUnsettledField({ X: FORWARD_X, Y: 1 }, { unsettledProperties: ['X', 'Z'] })
    ).toEqual({ forwardUnsettledValues: { X: FORWARD_X } });
  });

  it('nothing when nothing is unsettled or nothing was attempted', () => {
    expect(forwardUnsettledField({ X: FORWARD_X }, { properties: {} })).toEqual({});
    expect(forwardUnsettledField(undefined, { unsettledProperties: ['X'] })).toEqual({});
  });
});

describe('the re-send of a completed update\'s revert', () => {
  const names = new Set(['X']);

  it('removes the member only the forward template added, keeping the filled one', () => {
    const patch = resender(
      new JsonPatchGenerator(),
      { X: OLD_X },
      {
        unsettledProperties: names,
        unsettledRecordedValues: { X: OLD_X },
        unsettledForwardValues: { X: FORWARD_X },
      }
    )({ X: LIVE_X });
    expect(patch).toEqual([
      { op: 'remove', path: '/X/C' },
      { op: 'add', path: '/X/A', value: 1 },
    ]);
  });

  it('without a journaled value: the record values, as before (C is not removed)', () => {
    const patch = resender(
      new JsonPatchGenerator(),
      { X: OLD_X },
      { unsettledProperties: names, unsettledRecordedValues: { X: OLD_X } }
    )({ X: LIVE_X });
    expect(patch).toEqual([{ op: 'add', path: '/X/A', value: 1 }]);
  });

  // The forward bag can hold a secret's resolved plaintext (the in-memory
  // automatic rollback never redacts it): a record writer must never take it.
  it('a lagged revert records the record\'s value, never the forward template\'s', () => {
    expect(
      withPreviousAtPaths({ X: OLD_X }, { X: { A: 2, secret: 'plaintext' } }, [['X']], {
        unsettledRecordedValues: { X: { A: 2, secret: '{{resolve:x}}' } },
        unsettledForwardValues: { X: { A: 2, secret: 'plaintext' } },
      } as never)
    ).toEqual({ X: { A: 2, secret: '{{resolve:x}}' } });
  });
});

it('the completed op\'s revert hands the update the journaled forward value', async () => {
  for (const journaled of [true, false]) {
    const update = vi.fn().mockResolvedValue({ physicalId: 'p' });
    const readCurrentState = vi.fn(async () => ({ X: LIVE_X }));
    const logger = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      setLevel: vi.fn(),
      child: () => logger,
    };
    const ctx: RollbackExecutorContext = {
      region: 'us-east-1',
      logger: logger as unknown as RollbackExecutorContext['logger'],
      providerRegistry: {
        getProviderFor: () => ({ provider: { update, readCurrentState }, provisionedBy: 'cc-api' }),
      } as unknown as RollbackExecutorContext['providerRegistry'],
    };
    const record = (properties: Record<string, unknown>, extra = {}): ResourceState =>
      ({
        physicalId: 'p',
        resourceType: 'AWS::Demo::Thing',
        provisionedBy: 'cc-api',
        properties,
        attributes: {},
        dependencies: [],
        ...extra,
      }) as ResourceState;
    const op = {
      logicalId: 'R',
      changeType: 'UPDATE',
      resourceType: 'AWS::Demo::Thing',
      physicalId: 'p',
      provisionedBy: 'cc-api',
      previousState: record({ X: OLD_X }),
      wasReplaced: false,
      ...(journaled && { forwardUnsettledValues: { X: FORWARD_X } }),
    };
    const state: Record<string, ResourceState> = {
      R: record({ X: OLD_X }, { unsettledProperties: ['X'] }),
    };
    const outcome = await replayRollback([op as unknown as CompletedOperation], state, 'S', ctx);
    expect(outcome.failures).toBe(0);
    const [, , , , , context] = update.mock.calls[0]!;
    expect(context.unsettledRecordedValues).toEqual({ X: OLD_X });
    expect(context.unsettledForwardValues).toEqual(journaled ? { X: FORWARD_X } : undefined);
  }
});

it('the forward values join the entries a revert\'s printing bag judges', async () => {
  const { completedReplayEntries } = await import('../../../src/deployment/secret-name-needles.js');
  const entries = completedReplayEntries([
    {
      logicalId: 'R',
      resourceType: 'AWS::Demo::Thing',
      physicalId: 'p',
      properties: { X: OLD_X },
      forwardUnsettledValues: { X: FORWARD_X },
    },
  ]);
  expect(entries.map((e) => e.properties)).toEqual([{ X: OLD_X }, { X: FORWARD_X }]);
});

it('a displaced op\'s id masker reads the forward values too', async () => {
  const { journalOpBags } = await import('../../../src/deployment/secret-name-needles.js');
  expect(
    journalOpBags({
      properties: { A: 1 },
      previousState: { properties: { B: 1 } },
      forwardUnsettledValues: { X: FORWARD_X },
    })
  ).toEqual([{ A: 1 }, { B: 1 }, { X: FORWARD_X }]);
});
