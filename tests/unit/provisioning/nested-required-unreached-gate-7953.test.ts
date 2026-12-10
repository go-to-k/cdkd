/**
 * go-to-k/cdkd#7953: a nested `required` list the schema reaches only through
 * a combinator arm, or under a definition no property reaches, is refused only
 * at a MEASURED path (`CFN_ENFORCED_COMBINATOR_PATHS` /
 * `CFN_ENFORCED_ORPHAN_PATHS`), never by a type's whole-type measurement
 * (`CFN_ENFORCED_TYPES`), which emptied only the direct table's blocks.
 *
 * The committed tables hold no unmeasured combinator path on an enforced type,
 * so this file adds one (and an orphan one) to the generated module to drive
 * the gate's unmeasured arm on a type enforced whole, beside the measured rows.
 */
import { describe, expect, it, vi } from 'vite-plus/test';

vi.mock('../../../src/provisioning/nested-required.generated.js', async (importOriginal) => {
  const real =
    await importOriginal<typeof import('../../../src/provisioning/nested-required.generated.js')>();
  const add = (
    table: ReadonlyMap<string, ReadonlyMap<string, readonly string[]>>,
    type: string,
    path: string
  ) => new Map([...table, [type, new Map([...(table.get(type) ?? []), [path, ['Member']]])]]);
  return {
    ...real,
    NESTED_REQUIRED_IN_COMBINATORS: add(
      add(real.NESTED_REQUIRED_IN_COMBINATORS, 'AWS::S3::Bucket', 'Unmeasured.Arm'),
      'AWS::BedrockAgentCore::Runtime',
      'Unmeasured.Arm'
    ),
    NESTED_REQUIRED_IN_ORPHANS: add(
      real.NESTED_REQUIRED_IN_ORPHANS,
      'AWS::Route53::RecordSet',
      'Unmeasured.Orphan'
    ),
  };
});

const { findNestedRequiredViolations } = await import(
  '../../../src/provisioning/nested-required.js'
);

const paths = (type: string, properties: Record<string, unknown>): string[] =>
  findNestedRequiredViolations(type, properties).map((v) => v.path);

describe('combinator and orphan rows are refused only at a measured path', () => {
  it.each([
    ['AWS::S3::Bucket', { Unmeasured: { Arm: {} } }],
    ['AWS::BedrockAgentCore::Runtime', { Unmeasured: { Arm: {} } }],
    ['AWS::Route53::RecordSet', { Unmeasured: { Orphan: {} } }],
  ])('passes an unmeasured row of %s, a type enforced whole', (type, properties) => {
    expect(paths(type, properties)).toEqual([]);
  });

  it('still refuses the measured rows of the same types', () => {
    expect(
      paths('AWS::BedrockAgentCore::Runtime', {
        Unmeasured: { Arm: {} },
        AuthorizerConfiguration: {
          CustomJWTAuthorizer: {
            DiscoveryUrl: 'https://example.com',
            PrivateEndpoint: { SelfManagedLatticeResource: {} },
          },
        },
      })
    ).toEqual([
      'AuthorizerConfiguration.CustomJWTAuthorizer.PrivateEndpoint.SelfManagedLatticeResource',
    ]);
    expect(
      paths('AWS::Route53::RecordSet', {
        Unmeasured: { Orphan: {} },
        GeoProximityLocation: { Coordinates: {} },
      })
    ).toEqual(['GeoProximityLocation.Coordinates']);
  });
});
