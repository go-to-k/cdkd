/**
 * go-to-k/cdkd#9108 cases 2-4, the property twin of the late-apply model's `RevertKeepsDeploy` /
 * `RevertKeepsRemoval` under `DriftRevertMode = "sent"`: over generated records, a drifted key is
 * refused exactly when AWS holds what the deploy sent (or, for a removal the record names on its
 * route's list, holds nothing), and never at a masked position.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import fc from 'fast-check';
import { isDeepStrictEqual } from 'node:util';
import { computeDriftChanges } from '../../../src/cli/commands/drift/compare-changes.js';
import {
  deploySentKeys,
  sentUnshownDriftKeys,
} from '../../../src/cli/commands/drift/revert-deploy-sent.js';
import {
  promotedKeysOf,
  refuseUnappliedMarkChanges,
} from '../../../src/cli/commands/drift/revert-unapplied-mark.js';
import { resentRemovalsOf } from '../../../src/cli/commands/drift/revert-resend-removal.js';
import { withoutAcceptedNotes } from '../../../src/cli/commands/drift/accept-notes.js';
import type { PropertyDrift } from '../../../src/analyzer/drift-calculator.js';
import type { DriftedOutcome, StackDriftReport } from '../../../src/cli/commands/drift/outcome.js';
import type { ResourceProvider } from '../../../src/types/resource.js';
import type { ResourceState } from '../../../src/types/state.js';

const TYPE = 'Custom::Unmodelled';

// `A` and `B` reset when a template drops them; CloudFormation keeps `C`.
vi.mock('../../../src/provisioning/cc-top-level-removals.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../../src/provisioning/cc-top-level-removals.js')>();
  const row = { measuredOn: '2026-12-30', evidence: 'test' } as const;
  return {
    ...actual,
    CC_TOP_LEVEL_REMOVALS: new Map([
      ...actual.CC_TOP_LEVEL_REMOVALS,
      [
        'Custom::Unmodelled',
        {
          A: { ...row, verdict: 'reset' as const },
          B: { ...row, verdict: 'reset' as const },
          C: { ...row, verdict: 'kept-cfn-parity' as const },
        },
      ],
    ]),
  };
});
// The schema names `A` as a string and the members of `B` and `C`.
vi.mock('../../../src/provisioning/schema-scalar-coerce.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../../src/provisioning/schema-scalar-coerce.js')>();
  const block = { p: 's', q: 's' } as const;
  return {
    ...actual,
    scalarTypeTreeFor: async (type: string) =>
      type === 'Custom::Unmodelled'
        ? { A: 's' as const, B: block, C: block }
        : actual.scalarTypeTreeFor(type),
  };
});
const NAMES = ['A', 'B', 'C'] as const;
const value = fc.oneof(
  fc.constant(undefined),
  fc.constantFrom('x', 'y', '', '***', '{{resolve:ssm:/p}}'),
  fc.constantFrom(
    { p: 'x' },
    { p: 'y' },
    {},
    { p: 'x', q: 'y' },
    { p: 'y', q: 'x' },
    { p: '***' },
    { p: 'x', q: '***' },
    { p: 'y', q: '{{resolve:ssm:/p}}' }
  ),
  fc.constantFrom(['x'], ['y'], [])
);
const MASKABLE = ['A', 'B', 'C', 'A.p', 'B.p', 'C.q'];
const bag = fc.record({ A: value, B: value, C: value }, { requiredKeys: [] });
const defined = (b: Record<string, unknown>): Record<string, unknown> =>
  Object.fromEntries(Object.entries(b).filter(([, v]) => v !== undefined));
const holdsMask = (v: unknown): boolean => {
  const text = JSON.stringify(v ?? null);
  return text.includes('"***"') || text.includes('{{resolve:');
};
const overlaps = (a: string, b: string): boolean =>
  a === b || a.startsWith(`${b}.`) || b.startsWith(`${a}.`);
const isBag = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
/** The template's members, read over the live value. */
const contains = (sent: unknown, live: unknown): boolean =>
  isBag(sent) && isBag(live)
    ? Object.entries(sent).every(([k, v]) => v === undefined || contains(v, live[k]))
    : isDeepStrictEqual(sent, live);
/** What the mocked schema names: no list, map or document member. */
const fixedShape = (name: string, v: unknown): boolean =>
  typeof v === 'string' ? name === 'A' : empty(v) || (name !== 'A' && isBag(v));
const empty = (v: unknown): boolean =>
  v === undefined ||
  v === '' ||
  (Array.isArray(v) && v.length === 0) ||
  (typeof v === 'object' && v !== null && Object.keys(v).length === 0);

const provider = {} as ResourceProvider;

describe('deploySentKeys over generated records (go-to-k/cdkd#9108)', () => {
  it('refuses exactly the drifted keys AWS holds at the sent value, never a masked one', async () => {
    await fc.assert(
      fc.asyncProperty(
        bag,
        bag,
        bag,
        fc.subarray([...NAMES]),
        fc.subarray([...NAMES]),
        fc.subarray(MASKABLE),
        fc.subarray(MASKABLE),
        fc.boolean(),
        async (sentBag, baselineBag, awsBag, shown, sdkShown, leaves, maskedPaths, cc) => {
          const properties = defined(sentBag);
          const observedProperties = defined(baselineBag);
          const aws = defined(awsBag);
          const record: ResourceState = {
            physicalId: 'r',
            resourceType: TYPE,
            properties,
            observedProperties,
            ...(cc && { provisionedBy: 'cc-api' as const }),
            ccRemovalShownKeys: [...shown],
            sdkRemovalShownKeys: [...sdkShown],
            noEchoLeaves: leaves.map((path) => path.split('.')),
          };
          const changes = await computeDriftChanges({
            resource: record,
            logicalId: 'R',
            provider,
            comparisonBaseline: observedProperties,
            aws,
            resolvePrincipalUniqueId: async () => undefined,
          });
          const outcome: DriftedOutcome = {
            kind: 'drifted',
            logicalId: 'R',
            resourceType: TYPE,
            changes,
            awsProperties: aws,
            secrets: new Map(),
            maskedPaths: new Set(maskedPaths),
            uncertifiedPaths: [],
            secretsIncomplete: false,
            notComparedCause: undefined,
          };
          const refused = new Set(await deploySentKeys(record, outcome, provider));
          const drifted = new Set(changes.map((c) => c.path.split('.')[0]!));
          for (const name of NAMES) {
            const changesOf = changes.filter((c) => c.path.split('.')[0] === name);
            // A masked or secret-bearing leaf of `properties`, as dot paths.
            const secretLeaves: string[] = [];
            const walk = (v: unknown, at: string): void => {
              if (typeof v === 'string') {
                if (holdsMask(v)) secretLeaves.push(at);
              } else if (Array.isArray(v)) v.forEach((x, i) => walk(x, `${at}.${i}`));
              else if (isBag(v)) for (const [k, x] of Object.entries(v)) walk(x, `${at}.${k}`);
            };
            walk(properties[name], name);
            const maskedChange = (c: { path: string; stateValue?: unknown; awsValue?: unknown }) =>
              [...leaves, ...maskedPaths, ...secretLeaves].some((path) => overlaps(path, c.path)) ||
              holdsMask(c.stateValue) ||
              holdsMask(c.awsValue);
            const sent = properties[name];
            const live = aws[name];
            const at = (v: unknown, rest: readonly string[]): unknown =>
              rest.reduce<unknown>((n, k) => (isBag(n) ? n[k] : undefined), v);
            const held = changesOf.some((c) => {
              if (maskedChange(c)) return false;
              const [, ...rest] = c.path.split('.');
              const sentAt = at(sent, rest);
              const liveAt = at(live, rest);
              return (
                sentAt !== undefined && sentAt !== null && liveAt !== undefined && contains(sentAt, liveAt)
              );
            });
            const removed =
              sent === undefined && (cc ? shown : sdkShown).includes(name) && empty(live);
            const removable = removed && changesOf.some((c) => !maskedChange(c));
            const expected = drifted.has(name) && (held || removable);
            expect({ name, refused: refused.has(name) }).toEqual({ name, refused: expected });
          }
        }
      ),
      { numRuns: 400 }
    );
  });

  it('marks exactly the drifted keys the capture named unshown, or whose removal it still showed', async () => {
    await fc.assert(
      fc.asyncProperty(
        bag,
        bag,
        bag,
        fc.subarray([...NAMES]),
        fc.subarray([...NAMES]),
        fc.subarray([...NAMES]),
        fc.boolean(),
        async (sentBag, baselineBag, awsBag, unshown, shown, sdkShown, cc) => {
          const properties = defined(sentBag);
          const aws = defined(awsBag);
          const record: ResourceState = {
            physicalId: 'r',
            resourceType: TYPE,
            properties,
            observedProperties: defined(baselineBag),
            ...(cc && { provisionedBy: 'cc-api' as const }),
            ccRemovalShownKeys: [...shown],
            sdkRemovalShownKeys: [...sdkShown],
            sentUnshownKeys: [...unshown],
          };
          const changes = await computeDriftChanges({
            resource: record,
            logicalId: 'R',
            provider,
            comparisonBaseline: record.observedProperties!,
            aws,
            resolvePrincipalUniqueId: async () => undefined,
          });
          const outcome = { logicalId: 'R', changes, awsProperties: aws } as unknown as DriftedOutcome;
          const drifted = new Set(changes.map((c) => c.path.split('.')[0]!));
          const expected = NAMES.filter(
            (name) =>
              drifted.has(name) &&
              (unshown.includes(name) ||
                (properties[name] === undefined &&
                  (cc ? shown : sdkShown).includes(name) &&
                  !empty(aws[name])))
          );
          expect(sentUnshownDriftKeys(record, outcome)).toEqual(expected);
        }
      ),
      { numRuns: 300 }
    );
  });

  it('refuses nothing on a record whose baseline is its properties', async () => {
    await fc.assert(
      fc.asyncProperty(bag, bag, async (sentBag, awsBag) => {
        const record: ResourceState = {
          physicalId: 'r',
          resourceType: TYPE,
          properties: defined(sentBag),
        };
        const aws = defined(awsBag);
        const changes = await computeDriftChanges({
          resource: record,
          logicalId: 'R',
          provider,
          comparisonBaseline: record.properties,
          aws,
          resolvePrincipalUniqueId: async () => undefined,
        });
        const outcome: DriftedOutcome = {
          kind: 'drifted',
          logicalId: 'R',
          resourceType: TYPE,
          changes,
          awsProperties: aws,
          secrets: new Map(),
          maskedPaths: new Set(),
          uncertifiedPaths: [],
          secretsIncomplete: false,
          notComparedCause: undefined,
        };
        expect(await deploySentKeys(record, outcome, provider)).toEqual([]);
      }),
      { numRuns: 200 }
    );
  });

  it('an ELBv2 attribute list with an undeclared attribute changed out of band is not refused', async () => {
    const declared = [{ Key: 'deregistration_delay.timeout_seconds', Value: '30' }];
    const stickiness = (value: string) => ({ Key: 'stickiness.enabled', Value: value });
    const record: ResourceState = {
      physicalId: 'tg',
      resourceType: 'AWS::ElasticLoadBalancingV2::TargetGroup',
      properties: { TargetGroupAttributes: declared },
      observedProperties: { TargetGroupAttributes: [...declared, stickiness('false')] },
    };
    const aws = { TargetGroupAttributes: [...declared, stickiness('true')] };
    const changes = await computeDriftChanges({
      resource: record,
      logicalId: 'Tg',
      provider,
      comparisonBaseline: record.observedProperties!,
      aws,
      resolvePrincipalUniqueId: async () => undefined,
    });
    expect(changes.map((c) => c.path)).toEqual(['TargetGroupAttributes']);
    const outcome: DriftedOutcome = {
      kind: 'drifted',
      logicalId: 'Tg',
      resourceType: record.resourceType,
      changes,
      awsProperties: aws,
      secrets: new Map(),
      maskedPaths: new Set(),
      uncertifiedPaths: [],
      secretsIncomplete: false,
      notComparedCause: undefined,
    };
    expect(await deploySentKeys(record, outcome, provider)).toEqual([]);
  });

  it('an ELBv2 attribute list is refused exactly when AWS holds a sent attribute the baseline lacks', async () => {
    const NAMES_ATTR = ['a', 'b', 'c'];
    const list = fc
      .record({ a: fc.constantFrom(undefined, '1', '2'), b: fc.constantFrom(undefined, '1', '2'), c: fc.constantFrom(undefined, '1', '2') })
      .map((m) =>
        NAMES_ATTR.filter((k) => m[k as 'a'] !== undefined).map((k) => ({ Key: k, Value: m[k as 'a']! }))
      );
    const KEY = 'TargetGroupAttributes';
    const valueOf = (l: Array<{ Key: string; Value: string }>, k: string): string | undefined =>
      l.find((e) => e.Key === k)?.Value;
    await fc.assert(
      fc.asyncProperty(list, list, list, async (sent, baseline, live) => {
        const record: ResourceState = {
          physicalId: 'tg',
          resourceType: 'AWS::ElasticLoadBalancingV2::TargetGroup',
          properties: { [KEY]: sent },
          observedProperties: { [KEY]: baseline },
        };
        const aws = { [KEY]: live };
        const changes = await computeDriftChanges({
          resource: record,
          logicalId: 'Tg',
          provider,
          comparisonBaseline: record.observedProperties!,
          aws,
          resolvePrincipalUniqueId: async () => undefined,
        });
        const outcome: DriftedOutcome = {
          kind: 'drifted',
          logicalId: 'Tg',
          resourceType: record.resourceType,
          changes,
          awsProperties: aws,
          secrets: new Map(),
          maskedPaths: new Set(),
          uncertifiedPaths: [],
          secretsIncomplete: false,
          notComparedCause: undefined,
        };
        const expected =
          changes.length > 0 &&
          sent.some((e) => valueOf(live, e.Key) === e.Value && valueOf(baseline, e.Key) !== e.Value);
        expect(await deploySentKeys(record, outcome, provider)).toEqual(expected ? [KEY] : []);
      }),
      { numRuns: 300 }
    );
  });

  describe('one held key', () => {
    const record = (more: Partial<ResourceState> = {}): ResourceState => ({
      physicalId: 'r',
      resourceType: TYPE,
      properties: { A: 'x' },
      observedProperties: { A: 'y' },
      ...more,
    });
    const aws = { A: 'x' };
    async function refusedFor(
      r: ResourceState,
      p: ResourceProvider,
      more: Partial<DriftedOutcome> = {}
    ): Promise<string[]> {
      const changes = await computeDriftChanges({
        resource: r,
        logicalId: 'R',
        provider: {} as ResourceProvider,
        comparisonBaseline: r.observedProperties!,
        aws,
        resolvePrincipalUniqueId: async () => undefined,
      });
      expect(changes.map((c) => c.path)).toEqual(['A']);
      return deploySentKeys(
        r,
        {
          kind: 'drifted',
          logicalId: 'R',
          resourceType: TYPE,
          changes,
          awsProperties: aws,
          secrets: new Map(),
          maskedPaths: new Set(),
          uncertifiedPaths: [],
          secretsIncomplete: false,
          notComparedCause: undefined,
          ...more,
        },
        p
      );
    }

    it("is refused, through the provider's pair canonicalizer", async () => {
      const canonicalizeDriftPair = vi.fn(async (_t: string, baseline: unknown, live: unknown) => ({
        baseline,
        aws: live,
      }));
      const p = { canonicalizeDriftPair } as unknown as ResourceProvider;
      expect(await refusedFor(record(), p)).toEqual(['A']);
      expect(canonicalizeDriftPair).toHaveBeenCalled();
    });

    it('is still refused when the pair canonicalizer throws', async () => {
      const p = {
        canonicalizeDriftPair: vi.fn(async () => {
          throw new Error('read failed');
        }),
      } as unknown as ResourceProvider;
      expect(await refusedFor(record(), p)).toEqual(['A']);
    });

    it('is not refused when the comparison throws', async () => {
      const p = {
        canonicalizeDriftProperties: () => {
          throw new Error('unexpected shape');
        },
      } as unknown as ResourceProvider;
      expect(await refusedFor(record(), p)).toEqual([]);
    });

    it.each<[string, Partial<ResourceState>, Partial<DriftedOutcome>]>([
      ['a NoEcho leaf', { noEchoLeaves: [['A']] }, {}],
      ['a derived-secret leaf', { derivedSecretLeaves: [['A']] }, {}],
      ['an observed masked leaf', { observedMaskedLeaves: [['A']] }, {}],
      ['a masked path', {}, { maskedPaths: new Set(['A']) }],
      ['an uncertified path', {}, { uncertifiedPaths: ['A'] }],
      ['a NoEcho parameter path', {}, { noEchoParameterPaths: ['A'] }],
      ['a masked echo path', {}, { maskedEchoPaths: ['A'] }],
      ['a derived-secret path', {}, { derivedSecretPaths: ['A'] }],
    ])('is not refused at %s', async (_what, more, outcomeMore) => {
      expect(await refusedFor(record(more), provider, outcomeMore)).toEqual([]);
    });
  });

  it('a sibling of a secret reference that AWS holds at the sent value is refused', async () => {
    const record: ResourceState = {
      physicalId: 'r',
      resourceType: TYPE,
      properties: { A: { p: 'x', s: '{{resolve:secretsmanager:arn:aws:secretsmanager:us-east-1:000000000000:secret:s}}' } },
      observedProperties: { A: { p: 'y', s: 'resolved' } },
    };
    const aws = { A: { p: 'x', s: 'resolved' } };
    const changes = await computeDriftChanges({
      resource: record,
      logicalId: 'R',
      provider,
      comparisonBaseline: record.observedProperties!,
      aws,
      resolvePrincipalUniqueId: async () => undefined,
    });
    expect(changes.map((c) => c.path)).toEqual(['A.p']);
    const outcome: DriftedOutcome = {
      kind: 'drifted',
      logicalId: 'R',
      resourceType: TYPE,
      changes,
      awsProperties: aws,
      secrets: new Map(),
      maskedPaths: new Set(),
      uncertifiedPaths: [],
      secretsIncomplete: false,
      notComparedCause: undefined,
    };
    expect(await deploySentKeys(record, outcome, provider)).toEqual(['A']);
  });

  it.each([
    ['a mask', '***'],
    ['a secret reference', '{{resolve:ssm:/p}}'],
  ])('a change whose AWS side holds %s is never compared', async (_what, live) => {
    const record: ResourceState = {
      physicalId: 'r',
      resourceType: TYPE,
      properties: { A: live },
      observedProperties: { A: 'y' },
    };
    const aws = { A: live };
    const changes = await computeDriftChanges({
      resource: record,
      logicalId: 'R',
      provider,
      comparisonBaseline: record.observedProperties!,
      aws,
      resolvePrincipalUniqueId: async () => undefined,
    });
    expect(changes.map((c) => c.path)).toEqual(['A']);
    const outcome = { logicalId: 'R', changes, awsProperties: aws } as unknown as DriftedOutcome;
    expect(await deploySentKeys(record, outcome, provider)).toEqual([]);
  });

  it('a key whose template value is a secret reference is not refused', async () => {
    const record: ResourceState = {
      physicalId: 'r',
      resourceType: TYPE,
      properties: { A: '{{resolve:ssm:/p}}' },
      observedProperties: { A: 'y' },
    };
    const aws = { A: 'x' };
    const changes = await computeDriftChanges({
      resource: record,
      logicalId: 'R',
      provider,
      comparisonBaseline: record.observedProperties!,
      aws,
      resolvePrincipalUniqueId: async () => undefined,
    });
    expect(changes.map((c) => c.path)).toEqual(['A']);
    const outcome: DriftedOutcome = {
      kind: 'drifted',
      logicalId: 'R',
      resourceType: TYPE,
      changes,
      awsProperties: aws,
      secrets: new Map(),
      maskedPaths: new Set(),
      uncertifiedPaths: [],
      secretsIncomplete: false,
      notComparedCause: undefined,
    };
    expect(await deploySentKeys(record, outcome, provider)).toEqual([]);
  });
});

/**
 * The property twins of `OobRestorable` (specs/tla/late-apply/CdkdLateApply.tla),
 * `RemovalRestorable` and `OobRestoresAccepted`, LV-full.cfg: a refusal that is not AWS holding
 * the sent value marks the key for the next deploy, and an accept of a key drops the notes that refuse it.
 */
describe('the revert guard after an out-of-band change (go-to-k/cdkd#9108)', () => {
  it('marks every refused key AWS does not hold at the sent value', async () => {
    await fc.assert(
      fc.asyncProperty(
        bag,
        bag,
        bag,
        fc.subarray([...NAMES]),
        fc.subarray([...NAMES]),
        fc.boolean(),
        async (sentBag, baselineBag, awsBag, unshown, shown, cc) => {
          const aws = defined(awsBag);
          const record: ResourceState = {
            physicalId: 'r',
            resourceType: TYPE,
            properties: defined(sentBag),
            observedProperties: defined(baselineBag),
            ...(cc
              ? { provisionedBy: 'cc-api' as const, ccRemovalShownKeys: [...shown] }
              : { sdkRemovalShownKeys: [...shown] }),
            sentUnshownKeys: [...unshown],
          };
          const changes = await computeDriftChanges({
            resource: record,
            logicalId: 'R',
            provider,
            comparisonBaseline: record.observedProperties!,
            aws,
            resolvePrincipalUniqueId: async () => undefined,
          });
          const outcome: DriftedOutcome = {
            kind: 'drifted',
            logicalId: 'R',
            resourceType: TYPE,
            changes,
            awsProperties: aws,
            secrets: new Map(),
            maskedPaths: new Set(),
            uncertifiedPaths: [],
            secretsIncomplete: false,
            notComparedCause: undefined,
          };
          const sent = new Set(await deploySentKeys(record, outcome, provider));
          // The refusal strips the refused changes from the outcome.
          const unshownDrifted = sentUnshownDriftKeys(record, outcome);
          const report = {
            stackName: 'S',
            region: 'us-east-1',
            outcomes: [outcome],
            state: { resources: { R: record } },
          } as unknown as StackDriftReport;
          const refusals = await refuseUnappliedMarkChanges([report], () => ({
            registry: { getProviderFor: () => ({ provider }) } as never,
          }));
          const refused = refusals.get(outcome)?.keys ?? [];
          const promoted = new Set(promotedKeysOf(outcome));
          const resent = resentRemovalsOf(outcome);
          expect([...promoted, ...resent].sort()).toEqual(unshownDrifted);
          // A resent removal is neither refused nor marked, and only an SDK route has one.
          expect(resent.filter((key) => refused.includes(key))).toEqual([]);
          if (cc) expect(resent).toEqual([]);
          else
            expect(resent).toEqual(
              unshownDrifted.filter(
                (key) =>
                  key !== 'C' &&
                  fixedShape(key, record.observedProperties![key]) &&
                  (shown as string[]).includes(key) && record.properties[key] === undefined && !empty(aws[key])
              )
            );
          for (const key of refused) {
            expect({ key, marked: sent.has(key) || promoted.has(key) }).toEqual({ key, marked: true });
          }
        }
      ),
      { numRuns: 300 }
    );
  });

  it("drops an accepted key's notes, and keeps those of a key with a change left out", () => {
    const change = fc.record({ key: fc.constantFrom(...NAMES), leaf: fc.constantFrom('p', 'q') });
    fc.assert(
      fc.property(
        fc.uniqueArray(change, { selector: (c) => `${c.key}.${c.leaf}` }),
        fc.array(fc.boolean(), { minLength: 6, maxLength: 6 }),
        fc.subarray([...NAMES]),
        fc.subarray([...NAMES]),
        fc.subarray([...NAMES]),
        (specs, picks, unshown, sdkShown, ccShown) => {
          const changes = specs.map(
            ({ key, leaf }) => ({ path: `${key}.${leaf}`, keys: [key, leaf] }) as unknown as PropertyDrift
          );
          const accepted = changes.filter((_, i) => picks[i]);
          const record: ResourceState = {
            physicalId: 'r',
            resourceType: TYPE,
            properties: {},
            sentUnshownKeys: [...unshown],
            sdkRemovalShownKeys: [...sdkShown],
            ccRemovalShownKeys: [...ccShown],
          };
          withoutAcceptedNotes(record, changes, accepted);
          const left = (key: string) => changes.some((c, i) => c.path.startsWith(`${key}.`) && !picks[i]);
          const dropped = (key: string) =>
            accepted.some((c) => c.path.startsWith(`${key}.`)) && !left(key);
          for (const [before, after] of [
            [unshown, record.sentUnshownKeys],
            [sdkShown, record.sdkRemovalShownKeys],
            [ccShown, record.ccRemovalShownKeys],
          ] as const) {
            const expected = before.filter((key) => !dropped(key));
            expect(after ?? []).toEqual(expected);
          }
        }
      ),
      { numRuns: 300 }
    );
  });
});
