/**
 * go-to-k/cdkd#8179, the class: a Cloud Control CREATE whose handler reports
 * FAILED with no identifier after the service call succeeded leaves a
 * resource cdkd cannot address when the type's primary identifier is
 * entirely read-only (AWS assigns it, so the template cannot name it).
 * `AWS::CloudFormation::TypeActivation` was measured doing so and recovers by
 * its registered name (`failed-create-recovery.ts`).
 *
 * The population is read off the committed schema captures, so a type new to
 * them fails here until it is decided. It is a LISTING, not the class's
 * closure: a type whose writable name the template omits (AWS generates it)
 * is as unaddressable after such a failure and is not in it, and a recovery
 * need not use the identifier (`TypeActivation` recovers by its alias). Every type of it is either recovered
 * ({@link FAILED_CREATE_RECOVERY_TYPES}), reviewed with no recovery needed
 * ({@link REVIEWED_NO_RECOVERY}), or listed in the unreviewed baseline, which
 * only shrinks apart from subscription or availability exceptions reviewed
 * explicitly (#8286, #8630).
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it, expect } from 'vite-plus/test';
import { FAILED_CREATE_RECOVERY_TYPES } from '../../../src/provisioning/cloud-control/failed-create-recovery.js';
import { hasNoCloudControlHandlers } from '../../../src/provisioning/unsupported-types.js';

const root = resolve(__dirname, '../../..');
const BASELINE = resolve(__dirname, 'cc-failed-create-unlocatable-baseline.txt');

/** Types reviewed and found not to need a recovery, with why. */
const REVIEWED_NO_RECOVERY: Readonly<Record<string, string>> = {
  // #8602, us-east-1, Cloud Control CreateResource made to fail after its validation.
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
};

/** Every type whose primary identifier members are all top-level read-only properties. */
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
    // A type with no Cloud Control handlers, or whose handlers refuse every request
    // (hasNoCloudControlHandlers): routing never
    // picks Cloud Control for it, and Cloud Control refuses its operations, so it has no handler
    // behavior to measure.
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
    // The measured instance and a type with a template-named identifier.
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
    // A new type: decide it. A decided or vanished type: remove its line.
    expect(listed.filter((t) => !expected.includes(t))).toEqual([]);
    expect(expected.filter((t) => !listed.includes(t))).toEqual([]);
  });
});
