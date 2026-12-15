import { describe, it, expect } from 'vite-plus/test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  collectRefusedAttributes,
  collectServedIdentifierAttributes,
  findServedIdentifierGaps,
  parseResolverAttributeSet,
  parseServedIdentifierBaseline,
} from '../../../scripts/gen-sdk-attr-coverage.ts';

/** go-to-k/cdkd#6242: the matrix's refused-attribute list and its allow-list read. */
describe('sdk-attr-coverage refused attributes (#6242)', () => {
  it('reads PHYSICAL_ID_ATTRIBUTES out of the real resolver source', () => {
    const source = readFileSync(
      resolve(__dirname, '../../../src/deployment/intrinsic-resolver/getatt-refusals.ts'),
      'utf8'
    );
    const set = parseResolverAttributeSet(source);
    expect(set.has('AWS::EFS::MountTarget.Id')).toBe(true);
    expect(set.has('AWS::EC2::NetworkAclEntry.Id')).toBe(true);
    expect(set.has('AWS::EC2::SecurityGroup.Id')).toBe(true);
    expect(set.has('AWS::EC2::SubnetRouteTableAssociation.Id')).toBe(true);
    expect(set.has('AWS::EC2::VPNGatewayRoutePropagation.Id')).toBe(true);
    expect(set.size).toBeGreaterThanOrEqual(8);
  });

  it('reads CFN_REJECTED_GETATT_ATTRIBUTES out of the real resolver source', () => {
    const source = readFileSync(
      resolve(__dirname, '../../../src/deployment/intrinsic-resolver/getatt-refusals.ts'),
      'utf8'
    );
    const set = parseResolverAttributeSet(source, 'CFN_REJECTED_GETATT_ATTRIBUTES');
    expect(set.has('AWS::CloudFormation::Stack.StackId')).toBe(true);
    expect(set.has('AWS::DocDB::DBCluster.Id')).toBe(true);
    expect(set.has('AWS::ElasticLoadBalancingV2::ListenerCertificate.Id')).toBe(true);
    expect(set.has('AWS::EFS::MountTarget.Id')).toBe(false);
  });

  it('fails loudly when the set is missing rather than emptying the allow-list', () => {
    expect(() => parseResolverAttributeSet('export const OTHER = 1;')).toThrow(/PHYSICAL_ID_ATTRIBUTES/);
  });

  it('lists a read-only attribute that is neither recorded, named by the resolver, nor allow-listed', () => {
    const refused = collectRefusedAttributes(
      [
        { resourceType: 'AWS::X::A', readOnlyProperties: ['Arn', 'Recorded', 'Named', 'Allowed', 'Gap', 'Obj/Member', 'Obj.Member'] },
        { resourceType: 'AWS::X::NotSdk', readOnlyProperties: ['Gap'] },
      ],
      new Set(['AWS::X::A']),
      new Map([['AWS::X::A', new Set(['Arn', 'Recorded'])]]),
      new Map([['AWS::X::A', new Set(['Named'])]]),
      new Set(['AWS::X::A.Allowed'])
    );
    expect(refused).toStrictEqual([{ resourceType: 'AWS::X::A', attributes: ['Gap'] }]);
  });

  it('reads IDENTIFIER_NOT_PHYSICAL_ID_TYPES out of the real resolver source (#8241)', () => {
    const source = readFileSync(
      resolve(__dirname, '../../../src/deployment/intrinsic-resolver/getatt-refusals.ts'),
      'utf8'
    );
    const set = parseResolverAttributeSet(source, 'IDENTIFIER_NOT_PHYSICAL_ID_TYPES');
    expect(set.has('AWS::CodeCommit::Repository')).toBe(true);
    expect(set.has('AWS::EC2::Route')).toBe(true);
  });

  /** #8241: one type per identifier verdict. */
  const IDENTIFIER_FIXTURES = [
    { resourceType: 'AWS::X::Single', readOnlyProperties: ['Id', 'Other'], primaryIdentifier: ['Id'] },
    { resourceType: 'AWS::X::Pair', readOnlyProperties: ['Cidr'], primaryIdentifier: ['Cidr', 'TableId'] },
    { resourceType: 'AWS::X::Recorded', readOnlyProperties: ['Id'], primaryIdentifier: ['Id'] },
    { resourceType: 'AWS::X::Measured', readOnlyProperties: ['Id'], primaryIdentifier: ['Id'] },
    { resourceType: 'AWS::X::NotPhysical', readOnlyProperties: ['Key'], primaryIdentifier: ['Key'] },
  ];
  const identifierArgs = [
    IDENTIFIER_FIXTURES,
    new Set(IDENTIFIER_FIXTURES.map((f) => f.resourceType)),
    new Map([['AWS::X::Recorded', new Set(['Id'])]]),
    new Map<string, Set<string>>(),
    new Set(['AWS::X::Measured.Id']),
    new Map<string, Set<string>>(),
    new Set(['AWS::X::NotPhysical']),
  ] as const;

  it('lists the identifier members the fallback serves, not those recorded, measured or of a type whose physical id is not its identifier (#8241)', () => {
    expect(collectServedIdentifierAttributes(...identifierArgs)).toStrictEqual([
      { resourceType: 'AWS::X::Pair', attribute: 'Cidr', primaryIdentifier: ['Cidr', 'TableId'] },
      { resourceType: 'AWS::X::Single', attribute: 'Id', primaryIdentifier: ['Id'] },
    ]);
  });

  it('refuses the identifier member of a type whose physical id is not its identifier, and no other (#8241)', () => {
    expect(collectRefusedAttributes(...identifierArgs)).toStrictEqual([
      { resourceType: 'AWS::X::NotPhysical', attributes: ['Key'] },
      { resourceType: 'AWS::X::Single', attributes: ['Other'] },
    ]);
  });

  it('fails --check on a multi-member identifier, and on a single-member one the baseline lacks (#8241)', () => {
    const report = {
      servedIdentifierAttributes: collectServedIdentifierAttributes(...identifierArgs),
    } as unknown as Parameters<typeof findServedIdentifierGaps>[0];
    const baseline = parseServedIdentifierBaseline('# header\nAWS::X::Single.Id\nAWS::X::Pair.Cidr\n');
    expect(findServedIdentifierGaps(report, baseline)).toStrictEqual([
      'AWS::X::Pair.Cidr (identifier: Cidr, TableId)',
    ]);
    expect(findServedIdentifierGaps(report, new Set())).toHaveLength(2);
  });
});
