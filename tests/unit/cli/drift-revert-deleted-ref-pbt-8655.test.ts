/**
 * go-to-k/cdkd#8655 class closure: over generated records, a revert is
 * refused exactly when the payload `buildRevertNewProperties` builds for its
 * drifted keys (or a template-sent key) adds a value of a resource the run
 * found deleted, at a position where AWS does not already hold it, where:
 *
 * - a reader with a recorded EDGE to the deleted resource (its own
 *   `dependencies` in the same stack, a dependency on the nested row whose
 *   child's outputs carry the value, or an import of an output carrying it)
 *   may name it by ANY of its identity values (physical id, any attribute,
 *   generic ones such as `80` or `default` included);
 * - a reader with no edge names it only by an ARN.
 *
 * Identity values another live record owns, or the deleted record was given
 * in its own properties, are not its own. The oracle is written apart from
 * the implementation: a regex at a token boundary over the payload's leaves.
 */
import { describe, expect, it } from 'vite-plus/test';
import fc from 'fast-check';
import type { ResourceState } from '../../../src/types/state.js';
import type { DriftedOutcome, StackDriftReport } from '../../../src/cli/commands/drift/outcome.js';
import { deletedReferenceRefusals } from '../../../src/cli/commands/drift/revert-deleted-refs.js';
import { buildRevertNewProperties } from '../../../src/cli/commands/drift/revert-payload.js';

const SEED = Number(process.env['CDKD_PBT_SEED'] ?? 8655);
const NUM_RUNS = Number(process.env['CDKD_PBT_RUNS'] ?? 400);
const KEYS = ['A', 'B', 'C'] as const;
const REGION = 'us-east-1';

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function leaves(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap(leaves);
  if (typeof value === 'object' && value !== null) return Object.values(value).flatMap(leaves);
  return [];
}

// A bare word or number (an attribute's state, a port) matches only a whole leaf.
const BARE = /^(?:[A-Za-z]+|[0-9]+)$/;
function oracleNames(value: unknown, needles: readonly string[], whole: ReadonlySet<string> = new Set()): boolean {
  const tests = needles.map((n) =>
    whole.has(n)
      ? (leaf: string) => leaf === n
      : (leaf: string) => new RegExp(`(^|[^A-Za-z0-9_-])${escapeRe(n)}($|[^A-Za-z0-9_.-])`).test(leaf)
  );
  return leaves(value).some((leaf) => tests.some((t) => t(leaf)));
}

const report = (
  stackName: string,
  region: string,
  resources: Record<string, ResourceState>,
  outcomes: unknown[],
  extra: Record<string, unknown> = {}
): StackDriftReport =>
  ({
    stackName,
    region,
    state: { version: 3, stackName, region, resources, outputs: {}, lastModified: 0, ...extra },
    outcomes,
  }) as unknown as StackDriftReport;

describe('a revert never sends a new reference to a resource deleted in the same run (go-to-k/cdkd#8655)', () => {
  it('refused exactly when the payload adds a value the reader may name it by', () => {
    const scenario = fc
      .record({
        physicalId: fc.constantFrom(
          '1',
          'default',
          'E2ABCDEF',
          '1a2b3c4d-5e6f-7a8b-9c0d-1e2f3a4b5c6d',
          'arn:aws:sns:us-east-1:123456789012:topic',
          'https://sqs.us-east-1.amazonaws.com/123456789012/q'
        ),
        // A generic or non-ARN attribute (a port, a name, a DNS name).
        extraAttr: fc.constantFrom('80', 'default', 'my-alb-1.us-east-1.elb.amazonaws.com'),
        arnAttr: fc.boolean(),
      })
      .chain((ids) => {
        const arn = ids.physicalId.startsWith('arn:')
          ? ids.physicalId
          : 'arn:aws:svc:us-east-1:123456789012:thing/' + ids.physicalId.replace(/[^A-Za-z0-9-]/g, '');
        const token = fc.constantFrom(
          ids.physicalId,
          ids.extraAttr,
          `x:${ids.extraAttr}/y`,
          `dualstack.${ids.extraAttr}`,
          `${ids.extraAttr}0`,
          arn,
          `${arn}/*`,
          `${arn}2`,
          `"${arn}"`,
          `x${ids.physicalId}`,
          'other',
          ''
        );
        const tree = fc.letrec<{ v: unknown }>((tie) => ({
          v: fc.oneof(
            { depthSize: 'small' },
            token,
            fc.integer(),
            fc.array(tie('v'), { maxLength: 3 }),
            fc.dictionary(fc.constantFrom('x', 'y', 'Id'), tie('v'), { maxKeys: 2 })
          ),
        })).v;
        const bag = fc.record({ A: tree, B: tree, C: tree }, { requiredKeys: [] });
        return fc.record({
          ...Object.fromEntries(Object.entries(ids).map(([k, v]) => [k, fc.constant(v)])),
          arn: fc.constant(arn),
          baseline: bag,
          declared: bag,
          aws: bag,
          changed: fc.subarray([...KEYS], { minLength: 1 }),
          resent: fc.subarray([...KEYS]),
          givenOwnId: fc.boolean(),
          liveHoldsId: fc.boolean(),
          edge: fc.boolean(),
          // What an output edge carries: one of the identity values, or nothing of it.
          output: token,
          where: fc.constantFrom(
            'same',
            'otherStack',
            'otherRegion',
            'nestedChild',
            'nestedParent',
            'import'
          ),
        }) as fc.Arbitrary<{
          physicalId: string;
          extraAttr: string;
          arnAttr: boolean;
          arn: string;
          baseline: Record<string, unknown>;
          declared: Record<string, unknown>;
          aws: Record<string, unknown>;
          changed: Array<(typeof KEYS)[number]>;
          resent: Array<(typeof KEYS)[number]>;
          givenOwnId: boolean;
          liveHoldsId: boolean;
          edge: boolean;
          output: string;
          where: 'same' | 'otherStack' | 'otherRegion' | 'nestedChild' | 'nestedParent' | 'import';
        }>;
      });

    fc.assert(
      fc.property(scenario, (s) => {
        const attributes: Record<string, unknown> = { Extra: s.extraAttr };
        if (s.arnAttr && !s.physicalId.startsWith('arn:')) attributes['Arn'] = s.arn;
        const deletedRecord: ResourceState = {
          physicalId: s.physicalId,
          resourceType: 'AWS::X::Gone',
          properties: s.givenOwnId ? { Parent: s.physicalId } : {},
          attributes,
        };
        const deletedRow = { kind: 'deleted', logicalId: 'Gone', resourceType: 'AWS::X::Gone' };
        const outcome = {
          kind: 'drifted',
          logicalId: 'Reader',
          resourceType: 'AWS::X::Reader',
          changes: s.changed.map((path) => ({ path, stateValue: 1, awsValue: 2 })),
          awsProperties: s.aws,
        } as unknown as DriftedOutcome;
        // An edge where it can exist; elsewhere the same logical id names the
        // reader's OWN stack's records, so it is no edge to the deleted one.
        const deps = !s.edge
          ? []
          : s.where === 'nestedChild'
            ? ['Child']
            : s.where === 'same' || s.where === 'otherStack' || s.where === 'otherRegion'
              ? ['Gone']
              : [];
        const readerRecord: ResourceState = {
          physicalId: 'reader',
          resourceType: 'AWS::X::Reader',
          properties: s.declared,
          observedProperties: s.baseline,
          attributes: { Inputs: [s.declared, s.baseline] },
          dependencies: deps,
        };
        // A dependent can reuse the parent's physical id without owning it.
        const live: Record<string, ResourceState> = {
          Copy: { physicalId: s.physicalId, resourceType: s.liveHoldsId ? 'AWS::X::Gone' : 'AWS::X::Child', properties: {} },
        };
        const outputs = { Exp: s.output };
        const imports =
          s.edge && s.where === 'import'
            ? { imports: [{ sourceStack: 'T', sourceRegion: REGION, exportName: 'Exp' }] }
            : {};
        // The reader in a nested child whose row in the deleted resource's stack depends on it.
        const childRow: ResourceState = {
          physicalId: 'child',
          resourceType: 'AWS::CloudFormation::Stack',
          properties: {},
          attributes: { 'Outputs.Exp': s.output },
          dependencies: s.edge ? ['Gone'] : [],
        };
        const reports =
          s.where === 'same'
            ? [report('S', REGION, { Gone: deletedRecord, Reader: readerRecord, ...live }, [deletedRow, outcome])]
            : s.where === 'nestedParent'
              ? [
                  report('S', REGION, { Gone: deletedRecord, Child: childRow, ...live }, [deletedRow]),
                  report('S~Child', REGION, { Reader: readerRecord }, [outcome]),
                ]
              : [
                report('S', REGION, {
                  Reader: readerRecord,
                  ...(s.where === 'nestedChild' ? { Child: childRow } : {}),
                  ...live,
                }, [outcome], imports),
                report(
                  s.where === 'nestedChild' ? 'S~Child' : 'T',
                  s.where === 'otherRegion' ? 'eu-west-1' : REGION,
                  { Gone: deletedRecord },
                  [deletedRow],
                  { outputs }
                ),
              ];

        const refused = deletedReferenceRefusals(
          reports,
          () => s.resent.map((k) => [k]),
          () => false
        ).has(outcome);

        // The deleted record's own identity values.
        const own = [s.physicalId, ...Object.values(attributes)].filter(
          (v): v is string =>
            typeof v === 'string' && !(v === s.physicalId && (s.givenOwnId || s.liveHoldsId))
        );
        const whole = new Set(own.filter((v) => v !== s.physicalId && BARE.test(v)));
        const arns = own.filter((v) => v.startsWith('arn:'));
        const carried = own.filter((v) => oracleNames(s.output, [v], whole));
        const needles = !s.edge
          ? arns
          : s.where === 'same' || s.where === 'nestedParent'
            ? own
            : s.where === 'nestedChild' || s.where === 'import'
              ? [...new Set([...arns, ...carried])]
              : arns;
        const payload = buildRevertNewProperties(outcome.changes, s.baseline, s.aws);
        const adds = (sent: unknown, k: string) =>
          needles.some((n) => oracleNames(sent, [n], whole) && !oracleNames(s.aws[k], [n], whole));
        const addsReference =
          s.changed.some((k) => adds(payload[k], k)) || s.resent.some((k) => adds(s.declared[k], k));
        expect(refused).toBe(addsReference);
      }),
      { seed: SEED, numRuns: NUM_RUNS }
    );
  });
});
