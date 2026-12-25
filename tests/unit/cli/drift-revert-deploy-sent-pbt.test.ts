/**
 * go-to-k/cdkd#9108 cases 2-4, the property twin of the late-apply model's `RevertKeepsDeploy` /
 * `RevertKeepsRemoval` under `DriftRevertMode = "sent"`: over generated records, a drifted key is
 * refused exactly when AWS holds what the deploy sent (or, for a Cloud Control removal the record
 * names, holds nothing), and never at a masked position.
 */
import { describe, it, expect } from 'vite-plus/test';
import fc from 'fast-check';
import { isDeepStrictEqual } from 'node:util';
import { computeDriftChanges } from '../../../src/cli/commands/drift/compare-changes.js';
import { deploySentKeys } from '../../../src/cli/commands/drift/revert-deploy-sent.js';
import type { DriftedOutcome } from '../../../src/cli/commands/drift/outcome.js';
import type { ResourceProvider } from '../../../src/types/resource.js';
import type { ResourceState } from '../../../src/types/state.js';

const TYPE = 'Custom::Unmodelled';
const NAMES = ['A', 'B', 'C'] as const;
const value = fc.oneof(
  fc.constant(undefined),
  fc.constantFrom('x', 'y', '***'),
  fc.constantFrom({ p: 'x' }, { p: 'y' }),
  fc.constantFrom(['x'], ['y'])
);
const bag = fc.record({ A: value, B: value, C: value }, { requiredKeys: [] });
const defined = (b: Record<string, unknown>): Record<string, unknown> =>
  Object.fromEntries(Object.entries(b).filter(([, v]) => v !== undefined));
const holdsMask = (v: unknown): boolean => JSON.stringify(v ?? null).includes('"***"');
const empty = (v: unknown): boolean =>
  v === undefined ||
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
        fc.boolean(),
        async (sentBag, baselineBag, awsBag, shown, leaves, cc) => {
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
            noEchoLeaves: leaves.map((name) => [name]),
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
            maskedPaths: new Set(),
            uncertifiedPaths: [],
            secretsIncomplete: false,
            notComparedCause: undefined,
          };
          const refused = new Set(await deploySentKeys(record, outcome, provider));
          const drifted = new Set(changes.map((c) => c.path.split('.')[0]!));
          for (const name of NAMES) {
            const changesOf = changes.filter((c) => c.path.split('.')[0] === name);
            const masked =
              leaves.includes(name) ||
              changesOf.some((c) => holdsMask(c.stateValue) || holdsMask(c.awsValue));
            const sent = properties[name];
            const live = aws[name];
            const held =
              sent !== undefined &&
              live !== undefined &&
              !holdsMask(sent) &&
              changesOf.some((c) => {
                const [, ...rest] = c.path.split('.');
                const at = (v: unknown): unknown =>
                  rest.reduce<unknown>((n, k) => (n as Record<string, unknown> | undefined)?.[k], v);
                return at(sent) !== undefined && isDeepStrictEqual(at(sent), at(live));
              });
            const removed = cc && sent === undefined && shown.includes(name) && empty(live);
            const expected = drifted.has(name) && !masked && (held || removed);
            expect({ name, refused: refused.has(name) }).toEqual({ name, refused: expected });
          }
        }
      ),
      { numRuns: 400 }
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
});
