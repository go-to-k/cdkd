/**
 * go-to-k/cdkd#8875 (recurrence of #8709): cdkd sent an in-place update for a removal
 * CloudFormation answers with a replacement. Every property the generated sources say may replace
 * has a recorded verdict, or a line in the unmeasured baseline. A baseline line is never a
 * replacement rule: a wrong replacement destroys data.
 */
import { describe, it, expect } from 'vite-plus/test';
import { ReplacementRulesRegistry } from '../../../src/analyzer/replacement-rules.js';
import { PROVIDER_REPLACEMENT_PLANNERS } from '../../../src/analyzer/diff-calculator/provider-replacement.js';
import { REPLACEMENT_EVIDENCE } from '../../../src/analyzer/replacement-rules/evidence.js';
import {
  UNMEASURED_DOCS_NOT_SUPPORTED_CANDIDATES,
  UNMEASURED_SPEC_REPLACEMENT_CANDIDATES,
} from '../../../src/analyzer/replacement-rules/evidence-baseline.js';
import {
  MEASURED_REMOVAL_REPLACEMENTS,
  switchedOffReplacingMember,
} from '../../../src/analyzer/replacement-rules/removal-arm.js';
import { CC_TOP_LEVEL_REMOVALS } from '../../../src/provisioning/cc-top-level-removals.js';
import { CC_WRITE_ONLY_REMOVALS } from '../../../src/provisioning/cc-write-only-removals.js';
import { findTopLevelRequiredViolation } from '../../../src/provisioning/top-level-required.js';
import {
  deriveReplacementGapRows,
  readReplacementGapBaseline,
  renderGapRow,
  REPLACEMENT_GAP_BASELINE,
  replacementGapRows,
  type ReplacementGapRow,
} from '../../../scripts/replacement-gap-population.ts';

const registry = new ReplacementRulesRegistry();

/**
 * Members judged together with a parent that is not always replaced. Pinned one by one, so a new
 * member the schema adds is open until someone judges it.
 */
const JUDGED_WITH_PARENT = new Set(
  Object.entries({
    'AWS::AppSync::GraphQLApi#LambdaAuthorizerConfig':
      'AuthorizerResultTtlInSeconds AuthorizerUri IdentityValidationExpression',
    'AWS::AppSync::GraphQLApi#OpenIDConnectConfig': 'AuthTTL ClientId IatTTL Issuer',
    'AWS::AppSync::GraphQLApi#UserPoolConfig': 'AppIdClientRegex AwsRegion DefaultAction UserPoolId',
    'AWS::Batch::ComputeEnvironment#ComputeResources':
      'AllocationStrategy BidPercentage Ec2Configuration Ec2KeyPair ImageId InstanceRole InstanceTypes LaunchTemplate PlacementGroup SecurityGroupIds Subnets Tags Type',
  }).flatMap(([parent, members]) => members.split(' ').map((m) => `${parent}.${m}`))
);

/** A conditional predicate judges only the members it reads. */
const alwaysReplaced = (type: string, top: string): boolean =>
  registry.conditionalReplacementVerdict(type, top, undefined, undefined) === undefined &&
  registry.requiresReplacement(type, top, undefined, undefined);

function changeDecided({ type, path }: ReplacementGapRow): boolean {
  const key = `${type}#${path}`;
  const top = path.split('.')[0]!;
  return (
    JUDGED_WITH_PARENT.has(key) ||
    registry.isClassified(type, path) ||
    alwaysReplaced(type, top) ||
    PROVIDER_REPLACEMENT_PLANNERS.get(type)?.properties.includes(path) === true ||
    REPLACEMENT_EVIDENCE.has(key) ||
    UNMEASURED_SPEC_REPLACEMENT_CANDIDATES.has(key) ||
    UNMEASURED_DOCS_NOT_SUPPORTED_CANDIDATES.has(key)
  );
}

function removalDecided({ type, path }: ReplacementGapRow): boolean {
  return (
    MEASURED_REMOVAL_REPLACEMENTS.has(`${type}#${path}`) ||
    CC_TOP_LEVEL_REMOVALS.get(type)?.[path] !== undefined ||
    CC_WRITE_ONLY_REMOVALS.get(type)?.[path] !== undefined ||
    findTopLevelRequiredViolation(type, {}, undefined)?.missing.includes(path) === true
  );
}

/** Measured in place from true to false on CloudFormation. */
const SWITCH_OFF_IN_PLACE = new Set(['AWS::EC2::Instance#EbsOptimized']); // go-to-k/cdkd#7026

/**
 * A verdict that always replaces, or was read from the handler's code, covers both directions. One
 * measured in place says nothing of true to false (go-to-k/cdkd#8881).
 */
function switchOffDecided({ type, path }: ReplacementGapRow): boolean {
  const [top, ...members] = path.split('.') as [string, ...string[]];
  const holding = (value: boolean): unknown =>
    members.reduceRight<unknown>((at, m) => (m === '*' ? [at] : { [m]: at }), value);
  const evidence = REPLACEMENT_EVIDENCE.get(`${type}#${path}`);
  return (
    registry.requiresReplacement(type, top, holding(true), holding(false)) ||
    evidence?.verdict === 'replace' ||
    evidence?.kind === 'cfn-handler' ||
    SWITCH_OFF_IN_PLACE.has(`${type}#${path}`) ||
    switchedOffReplacingMember(type, top, holding(true), holding(false)) === path
  );
}

const decided = (row: ReplacementGapRow): boolean =>
  ({ change: changeDecided, removal: removalDecided, 'switch-off': switchOffDecided })[row.arm](row);

describe('replacement candidates with no verdict (go-to-k/cdkd#8875)', () => {
  const rows = replacementGapRows();
  const baseline = readReplacementGapBaseline();

  it('reads both sources (floors)', () => {
    const count = (arm: string) => rows.filter((r) => r.arm === arm).length;
    expect(count('change')).toBeGreaterThanOrEqual(150);
    expect(count('removal')).toBeGreaterThanOrEqual(300);
    const keys = new Set(rows.map(renderGapRow));
    // One only the registry names, one only the spec names.
    expect(keys.has('removal AWS::Elasticsearch::Domain VPCOptions')).toBe(true);
    expect(keys.has('removal AWS::CloudFront::KeyValueStore ImportSource')).toBe(true);
  });

  it('every candidate has a verdict or is named in the baseline, and the baseline names nothing else', () => {
    const open = new Set(rows.filter((row) => !decided(row)).map(renderGapRow));
    const listed = new Set(baseline);
    expect(
      [...open].filter((key) => !listed.has(key)),
      `measure CloudFormation's outcome, or add the line to ${REPLACEMENT_GAP_BASELINE}`
    ).toEqual([]);
    expect(
      baseline.filter((key) => !open.has(key)),
      `measured, or no longer a candidate: drop the line from ${REPLACEMENT_GAP_BASELINE}`
    ).toEqual([]);
    expect(baseline).toEqual([...open].sort());
  });

  it('a new member under a parent judged in place or conditionally is open', () => {
    const change = (type: string, path: string) => changeDecided({ arm: 'change', type, path });
    expect(change('AWS::Batch::ComputeEnvironment', 'ComputeResources.Type')).toBe(true);
    expect(change('AWS::Batch::ComputeEnvironment', 'ComputeResources.MaxvCpus')).toBe(false);
    // Its predicate answers true when both values are undefined.
    expect(change('AWS::EMR::Cluster', 'Instances.TerminationProtected')).toBe(false);
    const candidates = new Set(rows.map((r) => `${r.type}#${r.path}`));
    expect([...JUDGED_WITH_PARENT].filter((key) => !candidates.has(key))).toEqual([]);
  });

  it('a flag measured in place when switched on is open until its switch-off is measured', () => {
    const off = (type: string, path: string) => switchOffDecided({ arm: 'switch-off', type, path });
    const keys = new Set(rows.map(renderGapRow));
    for (const type of ['AWS::Elasticsearch::Domain', 'AWS::OpenSearchService::Domain']) {
      for (const block of ['NodeToNodeEncryptionOptions', 'EncryptionAtRestOptions']) {
        expect(keys.has(`switch-off ${type} ${block}.Enabled`), `${type} ${block}`).toBe(true);
        expect(off(type, `${block}.Enabled`), `${type} ${block}`).toBe(true);
      }
      expect(off(type, 'AdvancedSecurityOptions.Enabled')).toBe(false);
    }
    expect(rows.filter((r) => r.arm === 'switch-off').length).toBeGreaterThanOrEqual(15);
    // Sources that name only the enclosing block: the spec or registry, then a removal row.
    expect(
      keys.has('switch-off AWS::EMRServerless::Application InteractiveConfiguration.StudioEnabled')
    ).toBe(true);
    expect(keys.has('switch-off AWS::OpenSearchService::Domain VPCOptions.EgressEnabled')).toBe(
      true
    );
    // Only the spec types this one; the schema's type table has no such path.
    expect(keys.has('switch-off AWS::CodeStar::GitHubRepository IsPrivate')).toBe(true);
    // A string or list is not a flag.
    expect(keys.has('switch-off AWS::Elasticsearch::Domain ElasticsearchVersion')).toBe(false);
  });

  it('derives both arms, and neither for a path the schema already makes create-only', () => {
    const derive = (createOnly: string[][]) =>
      deriveReplacementGapRows(
        new Map([['AWS::A::B', [['X', 'Y']]]]),
        [{ type: 'AWS::A::B', path: ['Z', 'W'] }],
        new Map([['AWS::A::B', createOnly]])
      ).map(renderGapRow);
    expect(derive([])).toEqual([
      'change AWS::A::B X.Y',
      'removal AWS::A::B X',
      'removal AWS::A::B Z',
    ]);
    expect(derive([['X'], ['Z']])).toEqual([]);
    // A create-only member does not decide the removal of its whole block.
    expect(derive([['X', 'Y']])).toEqual(['removal AWS::A::B X', 'removal AWS::A::B Z']);
  });
});
