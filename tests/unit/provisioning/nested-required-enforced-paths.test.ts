/**
 * Pre-flight nested `required` check, the measured gate (issue #7908).
 *
 * CloudFormation enforces a nested `required` list either for a whole type
 * (`CFN_ENFORCED_TYPES`) or only on some paths of a type
 * (`CFN_ENFORCED_PATHS`). Re-measured on CREATE and UPDATE, no path was refused
 * on one phase and accepted on the other, so the check takes no phase.
 * The behaviors every case below varies:
 *
 * - Whether the block's path is on an enforced type, a listed path of a
 *   partly enforced type, or neither.
 * - The phase is not an input: the same template gives the same verdict.
 * - Whether the path is reached only through a combinator or an unreferenced
 *   definition (`NESTED_REQUIRED_IN_COMBINATORS` / `NESTED_REQUIRED_IN_ORPHANS`,
 *   issues #7950 and #7953): a struct declared inside a `oneOf` arm, or under
 *   a top-level property the registry schema lacks. Those are refused only at
 *   a measured path, whatever the type's other measurement. Every such path
 *   of the whole registry carries a verdict or a baseline line:
 *   `preflight-verdict-population-8241.test.ts`.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import {
  CFN_ENFORCED_COMBINATOR_PATHS,
  CFN_ENFORCED_ORPHAN_PATHS,
  CFN_ENFORCED_PATHS,
  CFN_ENFORCED_TYPES,
  enforcedNestedRequired,
  findNestedRequiredViolations,
  refusedNestedRequired,
} from '../../../src/provisioning/nested-required.js';
import {
  CFN_REFUSED_NESTED_REQUIRED,
  NESTED_REQUIRED,
  NESTED_REQUIRED_IN_COMBINATORS,
  NESTED_REQUIRED_IN_ORPHANS,
} from '../../../src/provisioning/nested-required.generated.js';
import { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';

function violations(
  resourceType: string,
  properties: Record<string, unknown>
): Array<[string, readonly string[]]> {
  return findNestedRequiredViolations(resourceType, properties).map((v) => [v.path, v.missing]);
}

describe('the measured #7908 cases', () => {
  it('refuses EFS BackupPolicy without Status (CloudFormation: Model validation failed on create and update)', () => {
    expect(violations('AWS::EFS::FileSystem', { BackupPolicy: {} })).toEqual([
      ['BackupPolicy', ['Status']],
    ]);
  });

  it('passes an EFS tag missing Key/Value (CloudFormation reached the handler: InternalFailure)', () => {
    expect(NESTED_REQUIRED.get('AWS::EFS::FileSystem')?.get('FileSystemTags')).toEqual([
      'Key',
      'Value',
    ]);
    expect(violations('AWS::EFS::FileSystem', { FileSystemTags: [{}] })).toEqual([]);
  });

  it('refuses the two measured ECR structs and passes its tags', () => {
    expect(
      violations('AWS::ECR::Repository', {
        EncryptionConfiguration: {},
        ImageTagMutabilityExclusionFilters: [{}],
        Tags: [{}],
      })
    ).toEqual([
      ['EncryptionConfiguration', ['EncryptionType']],
      [
        'ImageTagMutabilityExclusionFilters[0]',
        ['ImageTagMutabilityExclusionFilterType', 'ImageTagMutabilityExclusionFilterValue'],
      ],
    ]);
  });

  it('refuses a KMS key tag missing both members (its one path is listed)', () => {
    expect(CFN_ENFORCED_TYPES.has('AWS::KMS::Key')).toBe(false);
    expect(CFN_ENFORCED_PATHS.get('AWS::KMS::Key')).toEqual(new Set(['Tags']));
    expect(violations('AWS::KMS::Key', { Tags: [{}] })).toEqual([['Tags[0]', ['Key', 'Value']]]);
  });

  it('refuses a Pipes source struct missing its members (every measured path is listed)', () => {
    expect(CFN_ENFORCED_TYPES.has('AWS::Pipes::Pipe')).toBe(false);
    // All 23 paths were measured; a path a later schema refresh adds is not listed.
    expect(CFN_ENFORCED_PATHS.get('AWS::Pipes::Pipe')?.size).toBe(23);
    expect(
      violations('AWS::Pipes::Pipe', { SourceParameters: { ActiveMQBrokerParameters: {} } })
    ).toEqual([['SourceParameters.ActiveMQBrokerParameters', ['Credentials', 'QueueName']]]);
  });

  it('refuses a listed Firehose path and passes an unlisted deeper one of the same destination', () => {
    expect(
      violations('AWS::KinesisFirehose::DeliveryStream', {
        S3DestinationConfiguration: {
          BucketARN: 'b',
          RoleARN: 'r',
          EncryptionConfiguration: { KMSEncryptionConfig: {} },
        },
        ExtendedS3DestinationConfiguration: {
          BucketARN: 'b',
          RoleARN: 'r',
          ProcessingConfiguration: { Processors: [{}] },
        },
      })
    ).toEqual([['S3DestinationConfiguration.EncryptionConfiguration.KMSEncryptionConfig', ['AWSKMSKeyARN']]]);
  });
});

describe('the measured #7950 cases', () => {
  it('refuses EMR InstanceGroupConfig structs missing one member (early validation named each)', () => {
    expect(CFN_ENFORCED_TYPES.has('AWS::EMR::InstanceGroupConfig')).toBe(false);
    expect(
      violations('AWS::EMR::InstanceGroupConfig', {
        AutoScalingPolicy: {
          Constraints: { MinCapacity: 1 },
          Rules: [
            {
              Name: 'r',
              Action: { SimpleScalingPolicyConfiguration: { ScalingAdjustment: 1 } },
              Trigger: {
                CloudWatchAlarmDefinition: {
                  ComparisonOperator: 'GREATER_THAN',
                  MetricName: 'm',
                  Period: 300,
                  Threshold: 1,
                  Dimensions: [{ Value: 'j-1' }],
                },
              },
            },
          ],
        },
      })
    ).toEqual([
      ['AutoScalingPolicy.Constraints', ['MaxCapacity']],
      ['AutoScalingPolicy.Rules[0].Trigger.CloudWatchAlarmDefinition.Dimensions[0]', ['Key']],
    ]);
  });

  it('refuses a GameLift TargetTrackingConfiguration without TargetValue, and passes its unmeasured paths', () => {
    expect(
      violations('AWS::GameLift::GameServerGroup', {
        AutoScalingPolicy: { TargetTrackingConfiguration: {} },
        InstanceDefinitions: [{}],
      })
    ).toEqual([['AutoScalingPolicy.TargetTrackingConfiguration', ['TargetValue']]]);
    expect(violations('AWS::GameLift::GameServerGroup', { AutoScalingPolicy: {} })).toEqual([]);
  });

  it('refuses a measured Firehose processor parameter and passes the unmeasured HttpEndpoint copy', () => {
    const processors = { Processors: [{ Type: 'Lambda', Parameters: [{ ParameterName: 'LambdaArn' }] }] };
    expect(
      violations('AWS::KinesisFirehose::DeliveryStream', {
        IcebergDestinationConfiguration: {
          ProcessingConfiguration: processors,
          S3Configuration: { EncryptionConfiguration: { KMSEncryptionConfig: {} } },
        },
        HttpEndpointDestinationConfiguration: {
          ProcessingConfiguration: processors,
          S3Configuration: { EncryptionConfiguration: { KMSEncryptionConfig: {} } },
        },
      })
    ).toEqual([
      [
        'IcebergDestinationConfiguration.ProcessingConfiguration.Processors[0].Parameters[0]',
        ['ParameterValue'],
      ],
      [
        'IcebergDestinationConfiguration.S3Configuration.EncryptionConfiguration.KMSEncryptionConfig',
        ['AWSKMSKeyARN'],
      ],
    ]);
  });

  it('refuses an AgentCore private endpoint struct the schema declares only inside a oneOf arm', () => {
    const jwt = (extra: Record<string, unknown>) => ({
      AuthorizerConfiguration: { CustomJWTAuthorizer: { DiscoveryUrl: 'https://x', ...extra } },
    });
    expect(
      violations(
        'AWS::BedrockAgentCore::Runtime',
        jwt({
          PrivateEndpoint: { ManagedVpcResource: { VpcIdentifier: 'vpc-1', SubnetIds: ['s'] } },
          PrivateEndpointOverrides: [
            { Domain: 'a', PrivateEndpoint: { SelfManagedLatticeResource: {} } },
          ],
        })
      )
    ).toEqual([
      [
        'AuthorizerConfiguration.CustomJWTAuthorizer.PrivateEndpoint.ManagedVpcResource',
        ['EndpointIpAddressType'],
      ],
      [
        'AuthorizerConfiguration.CustomJWTAuthorizer.PrivateEndpointOverrides[0].PrivateEndpoint.SelfManagedLatticeResource',
        ['ResourceConfigurationIdentifier'],
      ],
    ]);
    // A PrivateEndpoint with neither arm is the member-alternatives rule's
    // case (#7948), not a nested `required` list: nothing here.
    expect(violations('AWS::BedrockAgentCore::Runtime', jwt({ PrivateEndpoint: {} }))).toEqual([]);
    // An intrinsic member counts as present.
    expect(
      violations(
        'AWS::BedrockAgentCore::Runtime',
        jwt({
          PrivateEndpoint: {
            SelfManagedLatticeResource: { ResourceConfigurationIdentifier: { Ref: 'Rc' } },
          },
        })
      )
    ).toEqual([]);
  });

  it('refuses Route53 GeoProximityLocation coordinates missing Longitude', () => {
    expect(
      violations('AWS::Route53::RecordSet', {
        GeoProximityLocation: { Coordinates: { Latitude: '35.6' } },
      })
    ).toEqual([['GeoProximityLocation.Coordinates', ['Longitude']]]);
  });
});

describe('combinator and orphan paths: refused only where measured (#7953)', () => {
  it('lists only measured paths the generated tables hold', () => {
    const stale: string[] = [];
    for (const [measured, table] of [
      [CFN_ENFORCED_COMBINATOR_PATHS, NESTED_REQUIRED_IN_COMBINATORS],
      [CFN_ENFORCED_ORPHAN_PATHS, NESTED_REQUIRED_IN_ORPHANS],
    ] as const) {
      for (const [type, paths] of measured) {
        for (const path of paths) {
          if (!table.get(type)?.has(path)) stale.push(`${type} ${path}`);
          // A path the direct table holds needs no combinator/orphan entry.
          if (NESTED_REQUIRED.get(type)?.has(path)) stale.push(`${type} ${path}: also direct`);
        }
      }
    }
    expect(stale).toEqual([]);
  });

  it('refuses an empty block exactly at a measured path, even on a type enforced whole', () => {
    const wrong: string[] = [];
    const counts = { measured: 0, unmeasured: 0, unmeasuredOnEnforcedType: 0 };
    for (const [table, measured] of [
      [NESTED_REQUIRED_IN_COMBINATORS, CFN_ENFORCED_COMBINATOR_PATHS],
      [NESTED_REQUIRED_IN_ORPHANS, CFN_ENFORCED_ORPHAN_PATHS],
    ] as const) {
      for (const [type, rows] of table) {
        for (const [path, required] of rows) {
          const hit = findNestedRequiredViolations(type, emptyBlockAt(path)).find(
            (v) => v.path === path
          );
          if (measured.get(type)?.has(path)) {
            counts.measured++;
            if (hit?.missing.join() !== required.join()) wrong.push(`${type} ${path}: not refused`);
            if (enforcedNestedRequired(type)?.get(path) !== required) {
              wrong.push(`${type} ${path}: enforcedNestedRequired disagrees`);
            }
          } else {
            counts.unmeasured++;
            if (CFN_ENFORCED_TYPES.has(type) || CFN_ENFORCED_PATHS.has(type)) {
              counts.unmeasuredOnEnforcedType++;
            }
            if (hit) wrong.push(`${type} ${path}: refused without a measurement`);
            if (enforcedNestedRequired(type)?.has(path)) {
              wrong.push(`${type} ${path}: enforcedNestedRequired lists it`);
            }
          }
        }
      }
    }
    expect(wrong).toEqual([]);
    // The 5 #7950, 7 #8330, 7 #8389 and 34 #8460 paths, and unmeasured orphans on an enforced type
    // (DynamoDB's DeprecatedKeySchema) so the whole-type arm is exercised.
    expect(counts.measured).toBe(53);
    expect(counts.unmeasured).toBeGreaterThan(0);
    expect(counts.unmeasuredOnEnforcedType).toBeGreaterThan(0);
  });

  it('refuses nothing the direct gate and the measured paths do not, on every type', () => {
    // The refused set is exactly: the gated direct table plus the measured
    // combinator/orphan rows. Capturing more lists cannot widen it.
    const wrong: string[] = [];
    const types = new Set([
      ...NESTED_REQUIRED.keys(),
      ...CFN_REFUSED_NESTED_REQUIRED.keys(),
      ...NESTED_REQUIRED_IN_COMBINATORS.keys(),
      ...NESTED_REQUIRED_IN_ORPHANS.keys(),
    ]);
    let refused = 0;
    for (const type of types) {
      const expected = new Map<string, readonly string[]>();
      for (const [path, required] of NESTED_REQUIRED.get(type) ?? []) {
        if (CFN_ENFORCED_TYPES.has(type) || CFN_ENFORCED_PATHS.get(type)?.has(path)) {
          expected.set(path, required);
        }
      }
      // The registry-wide change-set measurement (#8099) adds the members it
      // refused, at a path the hand lists leave unchecked.
      for (const [path, refused] of refusedNestedRequired(type) ?? []) {
        if (!expected.has(path)) expected.set(path, refused);
      }
      for (const [path, required] of NESTED_REQUIRED_IN_COMBINATORS.get(type) ?? []) {
        if (CFN_ENFORCED_COMBINATOR_PATHS.get(type)?.has(path)) expected.set(path, required);
      }
      for (const [path, required] of NESTED_REQUIRED_IN_ORPHANS.get(type) ?? []) {
        if (CFN_ENFORCED_ORPHAN_PATHS.get(type)?.has(path)) expected.set(path, required);
      }
      const actual = enforcedNestedRequired(type) ?? new Map<string, readonly string[]>();
      refused += actual.size;
      const render = (m: ReadonlyMap<string, readonly string[]>): string[] =>
        [...m].map(([p, r]) => `${type} ${p} ${r.join(',')}`).sort();
      if (render(actual).join('\n') !== render(expected).join('\n')) wrong.push(type);
    }
    expect(wrong).toEqual([]);
    expect(refused).toBeGreaterThanOrEqual(575);
  });

  it('keeps the whole generated table of an enforced type beside its orphan path', () => {
    const table = enforcedNestedRequired('AWS::Route53::RecordSet');
    for (const [path, required] of NESTED_REQUIRED.get('AWS::Route53::RecordSet') ?? []) {
      expect(table?.get(path)).toEqual(required);
    }
    expect(table?.get('GeoProximityLocation.Coordinates')).toEqual(['Latitude', 'Longitude']);
  });
});

/** A template holding the path's block present and empty, its ancestors as plain objects. */
function emptyBlockAt(path: string): Record<string, unknown> {
  return path
    .split('.')
    .reduceRight<Record<string, unknown>>((inner, segment) => ({ [segment]: inner }), {});
}

describe('population: every path of every table type', () => {
  it('lists only paths the generated table has, on types not enforced whole', () => {
    const stale: string[] = [];
    for (const [type, paths] of CFN_ENFORCED_PATHS) {
      if (CFN_ENFORCED_TYPES.has(type)) stale.push(`${type}: also enforced whole`);
      for (const path of paths) {
        if (!NESTED_REQUIRED.get(type)?.has(path)) stale.push(`${type} ${path}: not in the table`);
      }
    }
    expect(stale).toEqual([]);
  });

  it('refuses an empty block exactly when its type or path is measured enforced', () => {
    const wrong: string[] = [];
    const counts = { wholeType: 0, listedPath: 0, changeSetMeasured: 0, unchecked: 0 };
    for (const [type, table] of NESTED_REQUIRED) {
      for (const [path, schemaRequired] of table) {
        const hit = findNestedRequiredViolations(type, emptyBlockAt(path)).find(
          (v) => v.path === path
        );
        // The registry-wide change-set measurement (#8099) gates the members it
        // refused at a path the hand lists leave unchecked.
        const refused = refusedNestedRequired(type)?.get(path);
        const enforced = CFN_ENFORCED_TYPES.has(type)
          ? (counts.wholeType++, true)
          : CFN_ENFORCED_PATHS.get(type)?.has(path)
            ? (counts.listedPath++, true)
            : refused
              ? (counts.changeSetMeasured++, true)
              : (counts.unchecked++, false);
        const required =
          CFN_ENFORCED_TYPES.has(type) || CFN_ENFORCED_PATHS.get(type)?.has(path)
            ? schemaRequired
            : (refused ?? schemaRequired);
        if (enforced && hit?.missing.join() !== required.join()) {
          wrong.push(`${type} ${path}: not refused`);
        }
        if (!enforced && hit) wrong.push(`${type} ${path}: refused without a measurement`);
        if (enforced !== (enforcedNestedRequired(type)?.has(path) ?? false)) {
          wrong.push(`${type} ${path}: enforcedNestedRequired disagrees`);
        }
      }
    }
    expect(wrong).toEqual([]);
    // Literal floors, not read from the sets: an emptied set fails here.
    expect(counts.listedPath).toBe(67);
    expect(counts.wholeType).toBeGreaterThanOrEqual(400);
    expect(counts.unchecked).toBeGreaterThan(0);
    expect(counts.changeSetMeasured).toBeGreaterThan(0);
  });
});

describe('Gateway combinator blocks (#8330)', () => {
  const type = 'AWS::BedrockAgentCore::Gateway';
  const jwt = 'AuthorizerConfiguration.CustomJWTAuthorizer';
  const paths: Array<[string, string[]]> = [
    [jwt, ['DiscoveryUrl']],
    [`${jwt}.CertificateConfigurations[0].S3`, ['Uri']],
    [`${jwt}.CertificateConfigurations[0].SecretsManager`, ['SecretArn']],
    [
      `${jwt}.CustomClaims[0]`,
      ['AuthorizingClaimMatchValue', 'InboundTokenClaimName', 'InboundTokenClaimValueType'],
    ],
    [
      `${jwt}.CustomClaims[0].AuthorizingClaimMatchValue`,
      ['ClaimMatchOperator', 'ClaimMatchValue'],
    ],
    [
      `${jwt}.PrivateEndpoint.ManagedVpcResource`,
      ['EndpointIpAddressType', 'SubnetIds', 'VpcIdentifier'],
    ],
    ['InterceptorConfigurations[0].Interceptor.Lambda', ['Arn']],
  ];
  const registry = new ProviderRegistry();
  it.each(paths)('checks just the present, concrete members at %s', (path, required) => {
    const at = (leaf: Record<string, unknown>) =>
      path
        .split('.')
        .reduceRight<Record<string, unknown>>(
          (child, segment) =>
            segment.endsWith('[0]') ? { [segment.slice(0, -3)]: [child] } : { [segment]: child },
          leaf
        );
    const probe = (leaf: Record<string, unknown>) =>
      violations(type, at(leaf)).find(([p]) => p === path);
    expect(probe({})).toEqual([path, required]);
    expect(probe({ Ref: 'Unknown' })).toBeUndefined();
    expect(probe({ 'Fn::If': ['Ready', {}, { Ref: 'AWS::NoValue' }] })).toBeUndefined();
    const complete = Object.fromEntries(required.map((name) => [name, { Ref: 'Value' }]));
    expect(probe(complete)).toBeUndefined();
    for (const missing of required) {
      const partial = { ...complete };
      delete partial[missing];
      expect(probe(partial)).toEqual([path, [missing]]);
    }
    const properties = {
      AuthorizerType: 'CUSTOM_JWT',
      Name: 'example',
      RoleArn: { Ref: 'Role' },
      ...at({}),
    };
    expect(() =>
      registry.validateResourceProperties([
        { logicalId: 'Gateway', resourceType: type, properties },
      ])
    ).toThrow(
      `Gateway (${type}): ${path} is missing required member${required.length > 1 ? 's' : ''} ${required.join(', ')}`
    );
  });
  it('skips absent blocks and leaves the ordinary nested lists in place', () => {
    expect(violations(type, {})).toEqual([]);
    expect(
      violations(type, {
        AuthorizerConfiguration: { CustomJWTAuthorizer: { DiscoveryUrl: { Ref: 'Url' } } },
      })
    ).toEqual([]);
    expect(violations(type, { InterceptorConfigurations: [{}] })).toEqual([
      ['InterceptorConfigurations[0]', ['InterceptionPoints', 'Interceptor']],
    ]);
  });
});

describe('ProviderRegistry wiring', () => {
  it('validateResourceProperties refuses a listed path and passes an unlisted one', () => {
    const registry = new ProviderRegistry();
    (registry as unknown as { logger: Record<string, unknown> }).logger = {
      info: vi.fn(),
      warn: vi.fn(),
      debug: vi.fn(),
      error: vi.fn(),
    };
    const fs = { logicalId: 'Fs', resourceType: 'AWS::EFS::FileSystem' };
    expect(() =>
      registry.validateResourceProperties([{ ...fs, properties: { FileSystemTags: [{}] } }])
    ).not.toThrow();
    expect(() =>
      registry.validateResourceProperties([{ ...fs, properties: { BackupPolicy: {} } }])
    ).toThrow('Fs (AWS::EFS::FileSystem): BackupPolicy is missing required member Status');
  });

  it('validateResourceProperties refuses a measured orphan path (#7950, #7953)', () => {
    const registry = new ProviderRegistry();
    (registry as unknown as { logger: Record<string, unknown> }).logger = {
      info: vi.fn(),
      warn: vi.fn(),
      debug: vi.fn(),
      error: vi.fn(),
    };
    expect(() =>
      registry.validateResourceProperties([
        {
          logicalId: 'Rec',
          resourceType: 'AWS::Route53::RecordSet',
          properties: {
            Name: 'a.example.com',
            Type: 'A',
            GeoProximityLocation: { Coordinates: { Longitude: '139.7' } },
          },
        },
      ])
    ).toThrow(
      'Rec (AWS::Route53::RecordSet): GeoProximityLocation.Coordinates is missing required member Latitude'
    );
  });
});
