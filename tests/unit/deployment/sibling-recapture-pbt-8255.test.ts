/**
 * Property twin of `specs/tla/sibling-recapture/CdkdSiblingRecapture.tla`
 * (go-to-k/cdkd#8255).
 *
 * Random sequences of the model's actions — another writer sets the parent's
 * undeclared key, the parent is re-captured (possibly with AWS filling the key
 * with a default of the update's own) (the deploy's post-update drain or
 * the rollback's post-revert re-read), the writer is removed, `drift --revert`
 * writes back what drift detects — over the REAL capture entry points and the
 * REAL drift comparison, for each unset spelling a capture records. Only AWS
 * is a fake: one value of the key.
 *
 * With no writer, drift reports nothing (NoPhantomDrift,
 * CdkdSiblingRecapture.tla:100) and AWS holds no orphaned write
 * (NoOrphanedWrite, CdkdSiblingRecapture.tla:103), and the baseline is what the last capture read (BaselineIsRead, CdkdSiblingRecapture.tla:106).
 */
import { describe, it, expect } from 'vite-plus/test';
import fc from 'fast-check';
import { ObservedCapture } from '../../../src/deployment/deploy-engine/observed-capture.js';
import { withRefreshedObservedBaseline } from '../../../src/deployment/rollback-executor/replay-observed-refresh.js';
import { computeDriftChanges } from '../../../src/cli/commands/drift/compare-changes.js';
import type { ResourceState } from '../../../src/types/state.js';

const SEED = Number(process.env['CDKD_PBT_SEED'] ?? 8255);
const NUM_RUNS = Number(process.env['CDKD_PBT_RUNS'] ?? 80);

const TYPE = 'AWS::AutoScaling::AutoScalingGroup';
const DECLARED = { MinSize: '1', MaxSize: '2' };

/**
 * The unset spellings a capture records, each on a key, and a written value of
 * the same shape. The empty spellings sit on keys no sibling-owned row names
 * (the rule's general case); the absent one on the hook list, a key another
 * resource type writes (`SIBLING_WRITE_PAIRS`), the only absent keys it covers.
 */
const SHAPES = [
  { key: 'TerminationPolicies', unset: [] as unknown, written: ['by-another'] as unknown },
  { key: 'MixedInstancesPolicy', unset: {}, written: { Member: 'by-another' } },
  { key: 'PlacementGroup', unset: null, written: 'by-another' },
  {
    key: 'LifecycleHookSpecificationList',
    unset: undefined,
    written: [{ LifecycleHookName: 'hook-by-another' }],
  },
];

type Action = 'add' | 'update' | 'updateDefault' | 'revertRecapture' | 'remove' | 'driftRevert';

/** A value AWS applies to the key on the parent's own update (the model's "d"). */
const OWN_DEFAULT = 'default-of-the-update';

/** The keys the provider declares its read reports whenever set (#8234). */
const READBACK_KEYS = ['MinSize', 'MaxSize', ...SHAPES.map((s) => s.key)];

const capture = (provider: unknown): ObservedCapture =>
  new ObservedCapture({
    logger: { debug: () => {}, warn: () => {} },
    options: { captureObservedState: true, dryRun: false },
    resolver: {} as never,
    providerRegistry: { getProviderFor: () => ({ provider, provisionedBy: 'sdk' }) } as never,
    printingSecretsFor: () => undefined,
    fingerprintNoEchoValues: () => undefined,
    provenanceCapture: () => ({ drainProvenanceCaptures: async () => 0 }) as never,
  });

describe('CdkdSiblingRecapture twin: re-captures never adopt another writer (#8255)', () => {
  it('holds NoPhantomDrift and NoOrphanedWrite over random sequences', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(...SHAPES),
        fc.array(fc.constantFrom<Action>('add', 'update', 'updateDefault', 'revertRecapture', 'remove', 'driftRevert'), {
          maxLength: 12,
        }),
        async (shape, actions) => {
          const unsetBag = shape.unset === undefined ? {} : { [shape.key]: shape.unset };
          // AWS: the key's live value; `undefined` for unset.
          let live: unknown = undefined;
          let writer = false;
          const read = (): Record<string, unknown> => ({
            ...DECLARED,
            ...(live === undefined ? unsetBag : { [shape.key]: live }),
          });
          // The create's capture runs before the writer: the key is unset.
          let record: ResourceState = {
            physicalId: 'asg-1',
            resourceType: TYPE,
            provisionedBy: 'sdk',
            properties: DECLARED,
            observedProperties: read(),
            ...(shape.unset === undefined && { ccUnsetKeysAtCapture: [shape.key] }),
            attributes: {},
            dependencies: [],
          };
          const provider = {
            readCurrentState: async () => structuredClone(read()),
            getDriftReadbackKeys: () => READBACK_KEYS,
          } as never;
          const drift = async () =>
            computeDriftChanges({
              resource: record,
              logicalId: 'Asg',
              provider,
              comparisonBaseline: record.observedProperties!,
              aws: read(),
              resolvePrincipalUniqueId: async () => undefined,
            });
          for (const action of actions) {
            if (action === 'add' && !writer) {
              writer = true;
              live = structuredClone(shape.written);
            } else if (action === 'remove' && writer) {
              writer = false;
              if (live !== OWN_DEFAULT) live = undefined;
            } else if (action === 'update' || action === 'updateDefault') {
              if (action === 'updateDefault' && live === undefined) live = OWN_DEFAULT;
              const c = capture(provider);
              const rebuilt: ResourceState = { ...record };
              delete rebuilt.observedProperties;
              const next = { Asg: rebuilt };
              c.kickOffObservedCapture(
                provider,
                'Asg',
                'asg-1',
                TYPE,
                DECLARED,
                { afterOwnWrite: true },
                undefined,
                undefined,
                { sent: Object.keys(DECLARED), inPlace: true }
              );
              await c.drainObservedCaptures(next, { Asg: record });
              record = next.Asg;
              expect(record.observedProperties).toEqual(read()); // BaselineIsRead
            } else if (action === 'revertRecapture') {
              record = await withRefreshedObservedBaseline(record, {
                provider,
                routedTo: 'sdk',
                op: { logicalId: 'Asg', resourceType: TYPE },
                desiredProps: DECLARED,
                restored: record,
                stateResources: {},
                secrets: new Map(),
                noEcho: { substituted: [] },
                mask: (text: string) => text,
                logger: { debug: () => {} },
                inScope: (fn) => fn(),
                capture: undefined,
                publicTokens: new Set(),
              });
              expect(record.observedProperties).toEqual(read()); // BaselineIsRead
            } else if (action === 'driftRevert') {
              for (const change of await drift()) {
                if (change.path === shape.key) live = change.stateValue;
              }
            }
            if (!writer) {
              expect(await drift()).toEqual([]);
              expect(live === undefined || live === OWN_DEFAULT).toBe(true);
            }
          }
        }
      ),
      { seed: SEED, numRuns: NUM_RUNS }
    );
  });
});
