/**
 * go-to-k/cdkd#8655 class closure: over generated records, whatever the
 * revert payload `buildRevertNewProperties` builds for the drifted keys, a
 * revert `deletedReferenceRefusals` lets through never sends a reference to a
 * resource the run found deleted that AWS does not already hold under that
 * key, and a refused one always would. The deleted row sits in the same
 * report, another stack's report, or a nested child's report.
 *
 * The oracle for "names" is written apart from the implementation: a bare
 * physical id only as an exact leaf in its own region, an ARN as a leaf or
 * inside one at a token boundary.
 */
import { describe, expect, it } from 'vite-plus/test';
import fc from 'fast-check';
import type { ResourceState } from '../../../src/types/state.js';
import type { DriftedOutcome, StackDriftReport } from '../../../src/cli/commands/drift/outcome.js';
import { deletedReferenceRefusals } from '../../../src/cli/commands/drift/revert-deleted-refs.js';
import { buildRevertNewProperties } from '../../../src/cli/commands/drift/revert-payload.js';

const SEED = Number(process.env['CDKD_PBT_SEED'] ?? 8655);
const NUM_RUNS = Number(process.env['CDKD_PBT_RUNS'] ?? 300);
const KEYS = ['A', 'B', 'C'] as const;

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function leaves(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap(leaves);
  if (typeof value === 'object' && value !== null) return Object.values(value).flatMap(leaves);
  return [];
}

function oracleNames(
  value: unknown,
  d: { physicalId: string; arn?: string | undefined; region: string },
  region: string
): boolean {
  const arnRe =
    d.arn === undefined
      ? undefined
      : new RegExp(`(^|[^A-Za-z0-9_.-])${escapeRe(d.arn)}($|[^A-Za-z0-9_.-])`);
  return leaves(value).some(
    (leaf) => (region === d.region && leaf === d.physicalId) || (arnRe !== undefined && arnRe.test(leaf))
  );
}

const report = (
  stackName: string,
  region: string,
  resources: Record<string, ResourceState>,
  outcomes: unknown[]
): StackDriftReport =>
  ({
    stackName,
    region,
    state: { version: 3, stackName, region, resources, outputs: {}, lastModified: 0 },
    outcomes,
  }) as unknown as StackDriftReport;

describe('a revert never sends a new reference to a resource deleted in the same run (go-to-k/cdkd#8655)', () => {
  it('refused exactly when the payload adds such a reference', () => {
    const physicalIdArb = fc.constantFrom(
      '1',
      'default',
      'E2ABCDEF',
      '1a2b3c4d-5e6f-7a8b-9c0d-1e2f3a4b5c6d',
      'arn:aws:sns:us-east-1:123456789012:topic'
    );
    const scenario = physicalIdArb.chain((physicalId) => {
      const arn = physicalId.startsWith('arn:')
        ? physicalId
        : 'arn:aws:svc:us-east-1:123456789012:thing/' + physicalId;
      const token = fc.constantFrom(
        physicalId,
        arn,
        `${arn}/*`,
        `${arn}2`,
        `${arn}-x`,
        `"${arn}"`,
        `x${physicalId}`,
        `${physicalId}0`,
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
        physicalId: fc.constant(physicalId),
        arnAttr: fc.boolean(),
        baseline: bag,
        declared: bag,
        aws: bag,
        changed: fc.subarray([...KEYS], { minLength: 1 }),
        resent: fc.subarray([...KEYS]),
        // The deleted record was GIVEN its physical id (a bucket policy's bucket).
        givenOwnId: fc.boolean(),
        // A live record of the run holds the deleted record's physical id too.
        liveHoldsId: fc.boolean(),
        sameRegion: fc.boolean(),
        where: fc.constantFrom('same', 'otherStack', 'nestedChild'),
      });
    });

    fc.assert(
      fc.property(scenario, (s) => {
        const region = 'us-east-1';
        const deletedRegion = s.sameRegion ? region : 'eu-west-1';
        const arnAttr = s.physicalId.startsWith('arn:')
          ? s.physicalId
          : s.arnAttr
            ? 'arn:aws:svc:us-east-1:123456789012:thing/' + s.physicalId
            : undefined;
        const deletedRecord: ResourceState = {
          physicalId: s.physicalId,
          resourceType: 'AWS::X::Gone',
          properties: s.givenOwnId ? { Parent: s.physicalId } : {},
          ...(arnAttr !== undefined && !s.physicalId.startsWith('arn:')
            ? { attributes: { Arn: arnAttr } }
            : {}),
        };
        const deletedRow = { kind: 'deleted', logicalId: 'Gone', resourceType: 'AWS::X::Gone' };
        const outcome = {
          kind: 'drifted',
          logicalId: 'Reader',
          resourceType: 'AWS::X::Reader',
          changes: s.changed.map((path) => ({ path, stateValue: 1, awsValue: 2 })),
          awsProperties: s.aws,
        } as unknown as DriftedOutcome;
        const readerRecord: ResourceState = {
          physicalId: 'reader',
          resourceType: 'AWS::X::Reader',
          properties: s.declared,
          observedProperties: s.baseline,
        };
        const liveRecords: Record<string, ResourceState> = s.liveHoldsId
          ? { Parent: { physicalId: s.physicalId, resourceType: 'AWS::X::Parent', properties: {} } }
          : {};
        const sameReport = s.where === 'same' && s.sameRegion;
        const reports = sameReport
          ? [
              report('S', region, { Gone: deletedRecord, Reader: readerRecord, ...liveRecords }, [
                deletedRow,
                outcome,
              ]),
            ]
          : [
              report('S', region, { Reader: readerRecord, ...liveRecords }, [outcome]),
              report(s.where === 'nestedChild' ? 'S~Child' : 'T', deletedRegion, { Gone: deletedRecord }, [
                deletedRow,
              ]),
            ];

        const refused = deletedReferenceRefusals(
          reports,
          () => s.resent.map((k) => [k]),
          () => false
        ).has(outcome);

        // An id the deleted record was given, or a live record holds, is not its own.
        const idIsOwn = !s.givenOwnId && !s.liveHoldsId;
        const arnIsOwn = arnAttr !== undefined && (arnAttr !== s.physicalId || idIsOwn);
        const d = {
          physicalId: idIsOwn ? s.physicalId : '\u0000none',
          ...(arnIsOwn ? { arn: arnAttr } : {}),
          region: deletedRegion,
        };
        const payload = buildRevertNewProperties(outcome.changes, s.baseline, s.aws);
        const adds = (sent: unknown, k: string) =>
          oracleNames(sent, d, region) && !oracleNames(s.aws[k as 'A'], d, region);
        const addsReference =
          s.changed.some((k) => adds(payload[k], k)) ||
          s.resent.some((k) => adds(s.declared[k], k));
        expect(refused).toBe(addsReference);
      }),
      { seed: SEED, numRuns: NUM_RUNS }
    );
  });
});
