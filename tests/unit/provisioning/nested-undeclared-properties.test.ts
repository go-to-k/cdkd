/**
 * Pre-flight undeclared NESTED member check (issue #7944, the nested half of
 * #7573).
 *
 * The behaviors every case below varies:
 *
 * - On a type CloudFormation was measured to enforce, a member of an object at
 *   a CLOSED schema path that the snapshot does not list is a CANDIDATE; maps
 *   and free-form objects are never checked.
 * - A decided `Fn::If` is followed; `AWS::NoValue` is absent; an intrinsic
 *   object or an undecided `Fn::If` is unknown and skipped.
 * - A candidate is refused only when the LIVE schema has the same closed
 *   object without it; a failed read, an open or missing live path refuses
 *   nothing.
 * - Both entry points, `cdkd deploy` and `cdkd import`, refuse it in the same
 *   error as a top-level key.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const describeType = vi.hoisted(() => vi.fn());
vi.mock('../../../src/provisioning/describe-type.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/provisioning/describe-type.js')>()),
  describeTypeWithThrottleRetry: describeType,
}));

import {
  CFN_ENFORCED_NESTED_UNDECLARED_TYPES,
  confirmNestedUndeclaredMembers,
  enforcedClosedObjects,
  findNestedUndeclaredMembers,
  liveRegistryClosedObjects,
  parseSchemaClosedObjects,
  type ClosedObjectTable,
} from '../../../src/provisioning/nested-undeclared-properties.js';
import {
  CFN_ENFORCED_UNDECLARED_TYPES,
  CFN_IGNORED_NESTED_UNDECLARED_TYPES,
  CFN_IGNORED_UNDECLARED_TYPES,
} from '../../../src/provisioning/undeclared-properties-measured.js';
import { validateUndeclaredProperties } from '../../../src/provisioning/undeclared-properties.js';
import { CLOSED_OBJECT_MEMBERS } from '../../../src/provisioning/closed-object-members.generated.js';
import { refuseImportPropertyViolations } from '../../../src/cli/commands/import/required-properties.js';
import { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';

const GROUP = 'AWS::Route53::RecordSetGroup';
const NO_VALUE = { Ref: 'AWS::NoValue' };
const RECORD = { Name: 'a.example.com.', Type: 'A', TTL: '60', ResourceRecords: ['1.2.3.4'] };

/** The registry schema of RecordSetGroup, reduced to what the check reads. */
function groupSchema(extraRecordMembers: readonly string[] = []): { Schema: string } {
  const closed = (props: Record<string, unknown>) => ({
    type: 'object',
    additionalProperties: false,
    properties: props,
  });
  const recordMembers = Object.fromEntries(
    [...enforcedClosedObjects(GROUP)!.get('RecordSets')!, ...extraRecordMembers].map((m) => [
      m,
      m === 'GeoLocation' ? { $ref: '#/definitions/GeoLocation' } : { type: 'string' },
    ])
  );
  return {
    Schema: JSON.stringify({
      definitions: {
        RecordSet: closed(recordMembers),
        GeoLocation: closed({ CountryCode: { type: 'string' } }),
      },
      properties: {
        HostedZoneName: { type: 'string' },
        RecordSets: { type: 'array', items: { $ref: '#/definitions/RecordSet' } },
      },
    }),
  };
}

const table = (rows: Record<string, string[]>): ClosedObjectTable =>
  new Map(Object.entries(rows).map(([p, m]) => [p, new Set(m)]));

beforeEach(() => {
  describeType.mockReset();
});

describe('findNestedUndeclaredMembers', () => {
  it('nominates RecordSetGroup RecordSets[].AZAffinity, the issue instance', () => {
    expect(
      findNestedUndeclaredMembers(
        GROUP,
        { HostedZoneName: 'example.com.', RecordSets: [RECORD, { ...RECORD, AZAffinity: 'x' }] },
        {}
      )
    ).toEqual([
      { schemaPath: 'RecordSets', member: 'AZAffinity', display: 'RecordSets[1].AZAffinity' },
    ]);
  });

  it('reads deeper closed objects, and never inside a map or free-form value', () => {
    const t = table({ A: ['B', 'Map', 'Doc'], 'A.B': ['C'] });
    expect(
      findNestedUndeclaredMembers(
        'X',
        {
          A: [
            { B: { C: 1, Bad: 2 }, Map: { anything: { deep: 1 } }, Doc: { Statement: [] } },
            { B: [{ Worse: 1 }] },
          ],
          Top: { Unchecked: 1 },
        },
        {},
        t
      ).map((m) => m.display)
    ).toEqual(['A[0].B.Bad', 'A[1].B[0].Worse']);
  });

  it('follows a decided Fn::If; NoValue is absent; intrinsics and undecided ifs are unknown', () => {
    const t = table({ A: ['B'], 'A.B': ['C'] });
    const props = {
      A: {
        'Fn::If': ['On', { B: { C: 1, Extra: 1 }, Gone: NO_VALUE, Maybe: { 'Fn::If': ['Und', 1, NO_VALUE] } }, NO_VALUE],
      },
    };
    expect(findNestedUndeclaredMembers('X', props, { On: true }, t).map((m) => m.display)).toEqual([
      'A.B.Extra',
    ]);
    expect(findNestedUndeclaredMembers('X', props, { On: false }, t)).toEqual([]);
    expect(findNestedUndeclaredMembers('X', props, {}, t)).toEqual([]);
    expect(findNestedUndeclaredMembers('X', props, undefined, t)).toEqual([]);
    // A member whose value is unresolved but not NoValue-capable is present.
    expect(
      findNestedUndeclaredMembers('X', { A: { Bad: { Ref: 'P' } } }, {}, t).map((m) => m.display)
    ).toEqual(['A.Bad']);
    // An object holding an intrinsic key resolves as that intrinsic.
    expect(findNestedUndeclaredMembers('X', { A: { 'Fn::GetAtt': ['R', 'Arn'], Bad: 1 } }, {}, t)).toEqual([]);
    expect(findNestedUndeclaredMembers('X', { Ref: 'P', A: { Bad: 1 } }, {}, t)).toEqual([]);
  });

  it('types not measured as enforced are never checked, ignored types included', () => {
    for (const type of ['AWS::Logs::LogGroup', 'AWS::EC2::SecurityGroup', 'Custom::Thing', 'AWS::No::Such']) {
      expect(enforcedClosedObjects(type)).toBeUndefined();
      expect(findNestedUndeclaredMembers(type, { Tags: [{ Key: 'k', Value: 'v', Bad: 1 }] }, {})).toEqual([]);
    }
  });
});

describe('confirmNestedUndeclaredMembers', () => {
  const candidate = {
    logicalId: 'G',
    resourceType: GROUP,
    members: [
      { schemaPath: 'RecordSets', member: 'AZAffinity', display: 'RecordSets[0].AZAffinity' },
      { schemaPath: 'RecordSets.GeoLocation', member: 'Bogus', display: 'RecordSets[0].GeoLocation.Bogus' },
    ],
  };

  it('keeps what the live closed object lacks, drops what AWS published since', async () => {
    const live = table({ RecordSets: ['Name', 'AZAffinity'], 'RecordSets.GeoLocation': ['CountryCode'] });
    expect(await confirmNestedUndeclaredMembers([candidate], async () => live)).toEqual([
      { ...candidate, members: [candidate.members[1]] },
    ]);
  });

  it('a live path that is open or absent, or an unreadable schema, refuses nothing', async () => {
    expect(await confirmNestedUndeclaredMembers([candidate], async () => table({}))).toEqual([]);
    expect(await confirmNestedUndeclaredMembers([candidate], async () => undefined)).toEqual([]);
  });
});

describe('validateUndeclaredProperties with nested members', () => {
  it('refuses AZAffinity through the default DescribeType reader, in the top-level error', async () => {
    describeType.mockResolvedValue(groupSchema());
    await expect(
      validateUndeclaredProperties(
        [
          {
            logicalId: 'Group',
            resourceType: GROUP,
            properties: { HostedZoneName: 'example.com.', RecordSets: [{ ...RECORD, AZAffinity: 'use1-az1' }] },
          },
        ],
        {},
        new Set()
      )
    ).rejects.toThrow(
      /The following resources declare a property their type does not have:\n {2}- Group \(AWS::Route53::RecordSetGroup\): property RecordSets\[0\]\.AZAffinity\n/
    );
    expect(describeType).toHaveBeenCalledWith(GROUP);
  });

  it('a live schema declaring the member, or a failed read, refuses nothing', async () => {
    const resources = [
      {
        logicalId: 'Group',
        resourceType: GROUP,
        properties: { RecordSets: [{ ...RECORD, AZAffinity: 'use1-az1' }] },
      },
    ];
    describeType.mockResolvedValue(groupSchema(['AZAffinity']));
    await expect(validateUndeclaredProperties(resources, {}, new Set())).resolves.toBeUndefined();
    describeType.mockRejectedValue(Object.assign(new Error('denied'), { name: 'AccessDenied' }));
    expect(await liveRegistryClosedObjects(GROUP)).toBeUndefined();
    await expect(validateUndeclaredProperties(resources, {}, new Set())).resolves.toBeUndefined();
    describeType.mockResolvedValue({ Schema: 'not json' });
    await expect(validateUndeclaredProperties(resources, {}, new Set())).resolves.toBeUndefined();
  });

  it('merges a resource top-level keys and nested members, resources in template order', async () => {
    const TOPIC = 'AWS::SNS::Topic';
    const tag = { Key: 'k', Value: 'v', Bad: 1 };
    await expect(
      validateUndeclaredProperties(
        [
          { logicalId: 'First', resourceType: TOPIC, properties: { Tags: [tag] } },
          { logicalId: 'Clean', resourceType: TOPIC, properties: { Tags: [{ Key: 'k', Value: 'v' }] } },
          { logicalId: 'Second', resourceType: TOPIC, properties: { Typo: 1, Tags: [tag] } },
        ],
        {},
        new Set(),
        async () => new Set(['Tags']),
        undefined,
        async () => table({ Tags: ['Key', 'Value'] })
      )
    ).rejects.toThrow(
      /- First \(AWS::SNS::Topic\): property Tags\[0\]\.Bad\n {2}- Second \(AWS::SNS::Topic\): properties Typo, Tags\[0\]\.Bad\n/
    );
  });

  it('a type with a top-level and a nested hit is described once', async () => {
    const TOPIC = 'AWS::SNS::Topic';
    describeType.mockResolvedValue({
      Schema: JSON.stringify({
        properties: {
          Tags: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: { Key: {}, Value: {} },
            },
          },
        },
      }),
    });
    await expect(
      validateUndeclaredProperties(
        [
          {
            logicalId: 'T',
            resourceType: TOPIC,
            properties: { Typo: 1, Tags: [{ Key: 'k', Value: 'v', Bad: 1 }] },
          },
        ],
        {},
        new Set()
      )
    ).rejects.toThrow(/T \(AWS::SNS::Topic\): properties Typo, Tags\[0\]\.Bad/);
    expect(describeType).toHaveBeenCalledTimes(1);
  });

  it('makes no live read when nothing is nominated', async () => {
    const reader = vi.fn(async () => table({}));
    await validateUndeclaredProperties(
      [{ logicalId: 'Group', resourceType: GROUP, properties: { RecordSets: [RECORD] } }],
      {},
      new Set(),
      undefined,
      undefined,
      reader
    );
    expect(reader).not.toHaveBeenCalled();
    expect(describeType).not.toHaveBeenCalled();
  });
});

describe('entry points', () => {
  it('cdkd deploy: validateAndBuildGraph refuses before the property report and the graph', async () => {
    describeType.mockResolvedValue(groupSchema());
    const { validateAndBuildGraph } = await import(
      '../../../src/deployment/deploy-engine/deploy-flow/validate.js'
    );
    const registry = new ProviderRegistry();
    (registry as unknown as { logger: Record<string, unknown> }).logger = {
      info: vi.fn(),
      warn: vi.fn(),
      debug: vi.fn(),
      error: vi.fn(),
    };
    vi.spyOn(registry, 'validateResourceTypes').mockImplementation(() => undefined);
    const report = vi.spyOn(registry, 'validateResourceProperties');
    const engine = {
      providerRegistry: registry,
      logger: { debug: vi.fn() },
      dagBuilder: { buildGraph: vi.fn(), getExecutionLevels: vi.fn(() => []) },
      noEchoRun: { noEchoConditions: { Az: true } as Record<string, boolean> },
    };
    const run = () =>
      validateAndBuildGraph(engine as never, {
        currentState: { resources: {} } as never,
        effectiveTemplate: {
          Resources: {
            Group: {
              Type: GROUP,
              Properties: {
                HostedZoneName: 'example.com.',
                RecordSets: [{ ...RECORD, AZAffinity: { 'Fn::If': ['Az', 'use1-az1', NO_VALUE] } }],
              },
            },
          },
        } as never,
      });
    await expect(run()).rejects.toThrow(/Group \(AWS::Route53::RecordSetGroup\): property RecordSets\[0\]\.AZAffinity/);
    expect(report).not.toHaveBeenCalled();
    expect(engine.dagBuilder.buildGraph).not.toHaveBeenCalled();
    engine.noEchoRun.noEchoConditions = { Az: false };
    await expect(run()).resolves.toBeDefined();
  });

  it('cdkd import: refuses on the evaluated pass, never on the undecided first pass', async () => {
    describeType.mockResolvedValue(groupSchema());
    const resources = [
      {
        logicalId: 'Group',
        resource: {
          Type: GROUP,
          Properties: {
            HostedZoneName: 'example.com.',
            RecordSets: [{ ...RECORD, AZAffinity: { 'Fn::If': ['Az', 'use1-az1', NO_VALUE] } }],
          },
        },
      },
    ];
    await expect(
      refuseImportPropertyViolations(resources as never, undefined, 'nothing was imported')
    ).resolves.toBeUndefined();
    await expect(
      refuseImportPropertyViolations(resources as never, { Az: true }, 'nothing was imported')
    ).rejects.toThrow(/Group \(AWS::Route53::RecordSetGroup\): property RecordSets\[0\]\.AZAffinity[\s\S]*so nothing was imported/);
  });
});

describe('tables', () => {
  it('no type CloudFormation ignores undeclared keys on is enforced', () => {
    for (const type of CFN_IGNORED_UNDECLARED_TYPES) {
      expect(CFN_ENFORCED_NESTED_UNDECLARED_TYPES.has(type), type).toBe(false);
    }
    // LogGroup / SecurityGroup were measured ignoring a nested key too.
    expect(CFN_ENFORCED_NESTED_UNDECLARED_TYPES.has('AWS::Logs::LogGroup')).toBe(false);
    expect(CFN_ENFORCED_NESTED_UNDECLARED_TYPES.has('AWS::EC2::SecurityGroup')).toBe(false);
  });

  it('no type measured ignoring a nested member is enforced (#7949)', () => {
    expect([...CFN_IGNORED_NESTED_UNDECLARED_TYPES].sort()).toEqual([
      'AWS::EC2::SecurityGroup',
      'AWS::ElasticLoadBalancingV2::Listener',
      'AWS::Logs::LogGroup',
      'AWS::Route53::HostedZone',
      'AWS::WAFv2::WebACL',
    ]);
    for (const type of CFN_IGNORED_NESTED_UNDECLARED_TYPES) {
      expect(CFN_ENFORCED_NESTED_UNDECLARED_TYPES.has(type), type).toBe(false);
    }
  });

  it('every enforced type has closed objects in the snapshot, else it is silently unchecked', () => {
    const missing = [...CFN_ENFORCED_NESTED_UNDECLARED_TYPES].filter(
      (type) => (enforcedClosedObjects(type)?.size ?? 0) === 0
    );
    expect(missing).toEqual([]);
  });

  it('beyond the top-level set, only the execution-measured types are enforced', () => {
    expect(
      [...CFN_ENFORCED_NESTED_UNDECLARED_TYPES]
        .filter((t) => !CFN_ENFORCED_UNDECLARED_TYPES.has(t))
        .sort()
    ).toEqual(
      [
        GROUP,
        // #7949: an executed CREATE refused a bogus nested member on each.
        'AWS::ApiGateway::Method',
        'AWS::Budgets::Budget',
        'AWS::CloudFormation::Stack',
        'AWS::CloudWatch::AnomalyDetector',
        'AWS::DocDB::DBCluster',
        'AWS::ECS::Service',
        'AWS::ECS::TaskDefinition',
        'AWS::EFS::AccessPoint',
        'AWS::EFS::FileSystem',
        'AWS::ElasticLoadBalancingV2::ListenerCertificate',
        'AWS::EMR::Cluster',
        'AWS::EMR::InstanceFleetConfig',
        'AWS::EMR::InstanceGroupConfig',
        'AWS::FSx::FileSystem',
        'AWS::GameLift::GameServerGroup',
        'AWS::KinesisFirehose::DeliveryStream',
        'AWS::KMS::Key',
        'AWS::Lambda::EventSourceMapping',
        'AWS::RDS::DBProxy',
        'AWS::RDS::DBProxyTargetGroup',
        'AWS::StepFunctions::StateMachine',
      ].sort()
    );
  });

  it('the snapshot still lacks AZAffinity on the group record, the measured premise', () => {
    expect(enforcedClosedObjects(GROUP)?.get('RecordSets')?.has('AZAffinity')).toBe(false);
    expect(CLOSED_OBJECT_MEMBERS.has(GROUP)).toBe(true);
  });

  it('parseSchemaClosedObjects reads a DescribeType body, else undefined', () => {
    expect(parseSchemaClosedObjects(groupSchema().Schema)?.get('RecordSets.GeoLocation')).toEqual(
      new Set(['CountryCode'])
    );
    for (const body of [undefined, 'nope', '[]', '{}']) {
      expect(parseSchemaClosedObjects(body)).toBeUndefined();
    }
  });
});
