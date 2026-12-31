/**
 * The unreviewed baseline only shrinks, apart from explicitly reviewed subscription or
 * availability exceptions.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it, expect } from 'vite-plus/test';
import { FAILED_CREATE_RECOVERY_TYPES } from '../../../src/provisioning/cloud-control/failed-create-recovery.js';
import { hasNoCloudControlHandlers } from '../../../src/provisioning/unsupported-types.js';

const root = resolve(__dirname, '../../..');
const BASELINE = resolve(__dirname, 'cc-failed-create-unlocatable-baseline.txt');

const REVIEWED_NO_RECOVERY: Readonly<Record<string, string>> = {
  'AWS::IAM::WorkloadIdentityTemplate':
    'measured 2026-12-18: a template naming a nonexistent provider (NotFound) and one whose ' +
    'attestation policy IAM refused (InvalidRequest) each failed with the template ARN in the ' +
    'FAILED event, and neither template existed afterwards',
  'AWS::IAM::WorkloadIdentityProvider':
    'measured 2026-12-18: an outbound signer naming a nonexistent Private CA failed (NotFound) with ' +
    'the provider ARN in the FAILED event, and no provider existed afterwards. Invalid tags and an ' +
    'ACCOUNT-scope PolicyDocument were refused by request validation before the handler ran; an ' +
    'ORGANIZATION-scope PolicyDocument failing after the create needs AWS Organizations and was not ' +
    'measured',
  'AWS::ResilienceHubV2::ScoringConfiguration':
    'measured 2026-12-22 (#8891): creates PutScoringConfiguration refused (weights not adding up to ' +
    '100, Good below Fair) each failed with the account id in the FAILED event, and no configuration ' +
    'existed afterwards',
  'AWS::Connect::AnalyticsDashboard':
    'measured 2026-12-29 (#9678): a duplicate name (AlreadyExists) failed with no identifier in the ' +
    'FAILED event and made no dashboard. Only a caller denied connect:DescribeAnalyticsDashboard left ' +
    'one behind, and the AccessDenied message names its ARN',
  'AWS::Connect::AnalyticsWidget':
    'measured 2026-12-29 (#9678): a duplicate name (AlreadyExists) and an invalid Presentation ' +
    '(InvalidRequest) each failed with no identifier in the FAILED event and made no widget. Only a ' +
    'caller denied connect:DescribeAnalyticsWidget left one behind, and the AccessDenied message ' +
    'names its ARN',
  'AWS::Connect::ContactFlowAlias':
    'measured 2026-12-31 (#9830): a duplicate name (AlreadyExists) and a flow version that does not ' +
    'exist (NotFound) each failed with no identifier in the FAILED event and made no alias. Only a ' +
    'caller denied connect:DescribeContactFlowAlias left one behind, and the AccessDenied message ' +
    'names its ARN',
};

function unlocatablePopulation(): string[] {
  const ids = (
    JSON.parse(readFileSync(resolve(root, 'tests/fixtures/cfn-primary-identifiers.json'), 'utf8')) as {
      primaryIdentifiers: Record<string, string[]>;
    }
  ).primaryIdentifiers;
  const readOnly = (
    JSON.parse(readFileSync(resolve(root, 'tests/fixtures/cfn-registry-read-only-paths.json'), 'utf8')) as {
      types: Record<string, string[][]>;
    }
  ).types;
  return Object.entries(ids)
    .filter(([type]) => !hasNoCloudControlHandlers(type))
    .filter(([type, members]) => {
      const top = new Set((readOnly[type] ?? []).filter((p) => p.length === 1).map((p) => p[0]));
      return members.length > 0 && members.every((m) => top.has(m));
    })
    .map(([type]) => type)
    .sort();
}

function baseline(): string[] {
  return readFileSync(BASELINE, 'utf8')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l !== '' && !l.startsWith('#'));
}

describe('failed-create unlocatable population (#8179)', () => {
  const population = unlocatablePopulation();

  it('is read off the captures, not empty (floor and cap from the 2026-12-11 capture: 1187 of 1861)', () => {
    expect(population.length).toBeGreaterThanOrEqual(1100);
    expect(population.length).toBeLessThanOrEqual(1400);
    expect(population).toContain('AWS::CloudFormation::TypeActivation');
    expect(population).not.toContain('AWS::S3::Bucket');
  });

  it('every recovered type is in the population', () => {
    for (const type of FAILED_CREATE_RECOVERY_TYPES) expect(population).toContain(type);
  });

  it('every type is recovered, reviewed, or in the unreviewed baseline (exactly)', () => {
    const decided = new Set([...FAILED_CREATE_RECOVERY_TYPES, ...Object.keys(REVIEWED_NO_RECOVERY)]);
    const expected = population.filter((t) => !decided.has(t));
    const listed = baseline();
    expect(new Set(listed).size).toBe(listed.length);
    expect(listed.filter((t) => !expected.includes(t))).toEqual([]);
    expect(expected.filter((t) => !listed.includes(t))).toEqual([]);
  });
});
