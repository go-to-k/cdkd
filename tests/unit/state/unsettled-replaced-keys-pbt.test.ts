/**
 * go-to-k/cdkd#9108: over generated update results, `unsettledReplacedField` names exactly the
 * provider-left names whose recorded value is not the sent one, and the reader only ever answers
 * names the record still marks unsettled; and the property twin of the late-apply model's
 * `RevertKeepsDeploy` drives the record through the revert's plan.
 */
import { describe, it, expect } from 'vite-plus/test';
import fc from 'fast-check';
import {
  unsettledReplacedField,
  unsettledReplacedKeysOf,
  withoutUnsettledProperties,
  withUnsettledProperties,
} from '../../../src/state/unsettled-properties.js';
import {
  refuseUnappliedMarkChanges,
  withRevertMarks,
  withUnappliedMarksKept,
} from '../../../src/cli/commands/drift/revert-unapplied-mark.js';
import { unappliedMarkKeys } from '../../../src/deployment/deploy-engine/observed-capture-unapplied.js';
import type { DriftedOutcome, StackDriftReport } from '../../../src/cli/commands/drift/outcome.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';
import { loadProviderRegistries } from '../_provider-registries.js';

const NAMES = ['A', 'B', 'C', 'D'] as const;
const value = fc.oneof(
  fc.constant(undefined),
  fc.integer({ min: 0, max: 2 }),
  fc.constantFrom('x', 'y'),
  fc.constantFrom({ p: 1, q: 2 }, { q: 2, p: 1 }, { p: 2 }),
  fc.constantFrom([1, 2], [2, 1])
);
const bag = fc.record({ A: value, B: value, C: value, D: value }, { requiredKeys: [] });
const names = fc.subarray([...NAMES]);

const sortedJson = (v: unknown): string =>
  JSON.stringify(v, (_k, node: unknown) =>
    node !== null && typeof node === 'object' && !Array.isArray(node)
      ? Object.fromEntries(Object.entries(node as object).sort(([a], [b]) => a.localeCompare(b)))
      : node
  ) ?? 'undefined';

describe('unsettledReplacedField over generated results (go-to-k/cdkd#9108)', () => {
  it('names a left name iff the provider left it and the record does not hold the sent value', () => {
    fc.assert(
      fc.property(
        names,
        names,
        fc.boolean(),
        bag,
        bag,
        (left, providerLeft, wasReplaced, sent, recorded) => {
          const result = { wasReplaced, leftUnsettled: providerLeft };
          const field = unsettledReplacedField(left, result, sent, recorded);
          const expected = left
            .filter(
              (n) =>
                !wasReplaced &&
                providerLeft.includes(n) &&
                sortedJson(sent[n as keyof typeof sent]) !==
                  sortedJson(recorded[n as keyof typeof recorded])
            )
            .sort();
          expect(field.unsettledReplacedKeys ?? []).toEqual(expected);
          if (expected.length === 0) expect(field).toEqual({});
        }
      ),
      { numRuns: 500 }
    );
  });

  it('the reader answers only names still unsettled, and the mark clearer drops the field', () => {
    fc.assert(
      fc.property(names, fc.array(fc.oneof(fc.constantFrom(...NAMES), fc.anything())), (marked, raw) => {
        const record = {
          physicalId: 'p',
          resourceType: 'AWS::X::Y',
          properties: {},
          ...(marked.length > 0 && { unsettledProperties: marked }),
          unsettledReplacedKeys: raw,
        } as unknown as ResourceState;
        const read = unsettledReplacedKeysOf(record);
        for (const n of read) expect(marked).toContain(n);
        for (const n of raw) if (typeof n === 'string' && marked.includes(n as never)) expect(read.has(n)).toBe(true);
        expect(withoutUnsettledProperties(record)).not.toHaveProperty('unsettledReplacedKeys');
        // Re-marking a name never revives a dropped entry.
        expect(unsettledReplacedKeysOf(withUnsettledProperties(withoutUnsettledProperties(record), marked)).size).toBe(0);
      }),
      { numRuns: 300 }
    );
  });

  it('a stale entry an older binary left beside a settled name never returns with a new mark', () => {
    fc.assert(
      fc.property(names, names, names, (marked, stale, added) => {
        const record = {
          physicalId: 'p',
          resourceType: 'AWS::X::Y',
          properties: {},
          ...(marked.length > 0 && { unsettledProperties: marked }),
          unsettledReplacedKeys: [...marked, ...stale],
        } as unknown as ResourceState;
        const after = unsettledReplacedKeysOf(withUnsettledProperties(record, added));
        expect([...after].sort()).toEqual([...marked].sort());
      }),
      { numRuns: 300 }
    );
  });

  it('a malformed field reads as none', () => {
    for (const bad of [undefined, null, 'A', 7, { A: true }]) {
      const record = { unsettledProperties: ['A'], unsettledReplacedKeys: bad };
      expect(unsettledReplacedKeysOf(record).size).toBe(0);
    }
  });
});

const { realAws } = loadProviderRegistries();
const TYPE = 'AWS::KinesisFirehose::DeliveryStream';
const KEYS = ['Alpha', 'Beta', 'Gamma'] as const;
const revertValue = fc.oneof(
  fc.integer({ min: 0, max: 2 }),
  fc.constantFrom('x', 'y'),
  fc.constantFrom({ p: 1 }, { p: 2 }),
  fc.constantFrom([1], [1, 2])
);
const step = fc.record({
  previous: revertValue,
  sent: revertValue,
  // A provider-left name recorded as sent (no lag), beside the lag detector's own.
  providerLeft: fc.boolean(),
  lagged: fc.boolean(),
  landed: fc.boolean(),
  failed: fc.boolean(),
});
const same = (a: unknown, b: unknown): boolean => sortedJson(a) === sortedJson(b);

type Step = { previous: unknown; sent: unknown; providerLeft: boolean; lagged: boolean; landed: boolean; failed: boolean };

/** The record a deploy of `steps` writes, and what AWS holds now. */
function deployed(steps: readonly Step[]): {
  record: ResourceState;
  aws: Record<string, unknown>;
  observed: Record<string, unknown>;
} {
  const properties: Record<string, unknown> = {};
  const observed: Record<string, unknown> = {};
  const aws: Record<string, unknown> = {};
  const left: string[] = [];
  const providerLeft: string[] = [];
  const sentBag: Record<string, unknown> = {};
  const failedMarks: string[] = [];
  KEYS.forEach((key, i) => {
    const s = steps[i]!;
    sentBag[key] = s.sent;
    if (s.failed) {
      properties[key] = s.previous;
      observed[key] = s.previous;
      aws[key] = s.landed ? s.sent : s.previous;
      failedMarks.push(key);
      return;
    }
    const flagged = s.lagged && !same(s.sent, s.previous);
    properties[key] = flagged ? s.previous : s.sent;
    observed[key] = flagged ? s.previous : s.sent;
    aws[key] = flagged && !s.landed ? s.previous : s.sent;
    if (flagged || s.providerLeft) {
      left.push(key);
      providerLeft.push(key);
    }
  });
  const written = unsettledReplacedField(left, { leftUnsettled: providerLeft }, sentBag, properties);
  const record = {
    physicalId: 'stream',
    resourceType: TYPE,
    provisionedBy: 'sdk',
    properties,
    observedProperties: observed,
    ...(left.length + failedMarks.length > 0 && {
      unsettledProperties: [...new Set([...left, ...failedMarks])].sort(),
    }),
    ...written,
  } as ResourceState;
  return { record, aws, observed };
}

async function plan(
  record: ResourceState,
  aws: Record<string, unknown>
): Promise<{ drifted: string[]; refused: Set<string>; sentByRevert: string[] }> {
  const observed = record.observedProperties ?? {};
  const drifted = KEYS.filter((key) => !same(aws[key], observed[key]));
  const outcome = {
    kind: 'drifted',
    logicalId: 'R',
    resourceType: TYPE,
    changes: drifted.map((path) => ({ path, stateValue: observed[path], awsValue: aws[path] })),
  } as unknown as DriftedOutcome;
  const report = {
    stackName: 'S',
    region: 'us-east-1',
    outcomes: [outcome],
    state: { resources: { R: record } } as unknown as StackState,
  } as unknown as StackDriftReport;
  const refusals = await refuseUnappliedMarkChanges([report], () => ({ registry: realAws }));
  return {
    drifted,
    refused: new Set(refusals.get(outcome)?.keys ?? []),
    sentByRevert: outcome.changes.map((c) => c.path),
  };
}

/**
 * The property twin of `RevertKeepsDeploy` (specs/tla/late-apply/CdkdLateApply.tla, LV.cfg):
 * per name, an update of `previous` to `sent` succeeds (its read may lag, the record then keeping
 * `previous`; the sent write may since have landed) or fails after a partial write (the failure
 * path marks the name on the deployed record). The record goes through the deploy's write
 * (`unsettledReplacedField`) and the revert's plan (`refuseUnappliedMarkChanges`): no key the
 * revert sends carries the replaced value while AWS holds the sent one, and a failed update's mark
 * still reverts.
 */
describe('generated: drift --revert never sends back a value a deploy replaced (go-to-k/cdkd#9108)', () => {
  it('holds over every name shape, lag, landing and failure', async () => {
    await fc.assert(
      fc.asyncProperty(fc.tuple(step, step, step), async (steps) => {
        const { record, aws, observed } = deployed(steps);
        const { drifted, refused, sentByRevert } = await plan(record, aws);
        KEYS.forEach((key, i) => {
          const s = steps[i]!;
          if (!s.failed && sentByRevert.includes(key)) {
            // RevertKeepsDeploy: the revert sends the snapshot; never the replaced value over the sent one.
            const undoes = same(aws[key], s.sent) && !same(observed[key], s.sent);
            expect(undoes, `${key} reverted over the deploy's value`).toBe(false);
          }
          if (s.failed && drifted.includes(key)) {
            expect(refused.has(key), `${key}: a failed update's mark still reverts`).toBe(false);
            expect(sentByRevert).toContain(key);
          }
        });
      }),
      { numRuns: 300 }
    );
  });

  // LV.cfg's PartialRevert: a revert of the other keys rebuilds the record, and a second revert after
  // the late writes land still refuses what the first refused.
  it('holds across a partial revert and a second revert', async () => {
    await fc.assert(
      fc.asyncProperty(fc.tuple(step, step, step), fc.boolean(), async (steps, leftByRevert) => {
        const { record, aws, observed } = deployed(steps);
        const first = await plan(record, aws);
        const keptMarks = await unappliedMarkKeys(record, realAws.getProvider(TYPE));
        const proven = withoutUnsettledProperties(record);
        const left = leftByRevert ? first.sentByRevert : [];
        const settled = withUnsettledProperties(withUnappliedMarksKept(proven, keptMarks, record), left);
        const rebuilt = withRevertMarks(record, settled);
        for (const key of first.sentByRevert) aws[key] = observed[key];
        KEYS.forEach((key, i) => {
          if (steps[i]!.landed) aws[key] = steps[i]!.sent;
        });
        const second = await plan(rebuilt, aws);
        KEYS.forEach((key, i) => {
          const s = steps[i]!;
          if (!s.failed && second.sentByRevert.includes(key)) {
            const undoes = same(aws[key], s.sent) && !same(observed[key], s.sent);
            expect(undoes, `${key} reverted over the deploy's value on the second revert`).toBe(false);
          }
        });
        for (const key of unsettledReplacedKeysOf(record)) {
          expect(unsettledReplacedKeysOf(rebuilt).has(key), `${key} lost its stamp`).toBe(true);
        }
      }),
      { numRuns: 300 }
    );
  });
});
