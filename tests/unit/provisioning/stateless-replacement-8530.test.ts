/**
 * go-to-k/cdkd#8530: a type reviewed as losing nothing on a replacement
 * (`NOT_GUARDED`) is replaced the way CloudFormation replaces it, with no
 * `--force-stateful-recreation`. #8324 left `AWS::Lambda::EventSourceMapping`
 * in the unreviewed baseline, so a stream view type change (a new
 * `EventSourceArn`, create-only) refused the mapping's replacement.
 *
 * Generated over the whole registry (go-to-k/cdkd#9802): every type with a
 * create-only path, through the real property-replacement guard on one of its
 * own paths, is replaced or refused by a reviewed verdict, never by default.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vite-plus/test';
import { KEPT_GUARDED, NOT_GUARDED } from '../../../scripts/audit-stateful-candidates.ts';
import { refuseStatefulPropertyReplacement } from '../../../src/deployment/deploy-engine/update-replace/preflight.js';
import {
  isStatefulRecreateTargetForReplace,
  isStatefulRecreateTargetSync,
  STATEFUL_TYPES,
} from '../../../src/provisioning/stateful-types.js';
import { NO_UPDATE_HANDLER_TYPES } from '../../../src/provisioning/handler-timeouts.generated.js';
import { POSSIBLY_STATEFUL_TYPES } from '../../../src/provisioning/unreviewed-safety.generated.js';
import type { PropertyChange, ResourceChange, ResourceState } from '../../../src/types/state.js';

const { types: CREATE_ONLY } = JSON.parse(
  readFileSync(new URL('../../fixtures/cfn-registry-create-only-paths.json', import.meta.url), 'utf8')
) as { types: Record<string, string[][]> };

/** Types users hit, by #8530, #9080, #9334, #9537 and #9802. */
const RECLASSIFIED = [
  'AWS::Lambda::EventSourceMapping',
  'AWS::AutoScaling::WarmPool',
  'AWS::Batch::ComputeEnvironment',
  'AWS::EKS::Nodegroup',
  'AWS::Batch::JobQueue',
  'AWS::KinesisFirehose::DeliveryStream',
  'AWS::CodePipeline::Pipeline',
  'AWS::Glue::Workflow',
  'AWS::Config::ConfigRule',
  'AWS::CodeDeploy::DeploymentGroup',
  'AWS::Synthetics::Canary',
  'AWS::ECS::Service',
  'AWS::StepFunctions::StateMachineVersion',
  'AWS::StepFunctions::StateMachineAlias',
  'AWS::S3::AccessPoint',
  'AWS::S3Express::AccessPoint',
  'AWS::S3Outposts::AccessPoint',
  'AWS::S3::MultiRegionAccessPoint',
  'AWS::S3::AccessGrant',
  'AWS::S3::AccessGrantsLocation',
  'AWS::S3Files::FileSystemPolicy',
  'AWS::S3Outposts::BucketPolicy',
  'AWS::S3Vectors::VectorBucketPolicy',
  'AWS::ElastiCache::ParameterGroup',
  'AWS::Cognito::UserPoolClient',
  'AWS::Bedrock::GuardrailVersion',
  'AWS::Bedrock::PromptVersion',
  'AWS::EC2::LaunchTemplate',
  'AWS::Events::Connection',
  'AWS::SSM::Document',
  'AWS::IoT::RoleAlias',
  'AWS::Glue::Classifier',
  'AWS::Transfer::User',
];

/** Does the property-replacement guard refuse replacing `type` on `path`? */
function refuses(type: string, path: string): boolean {
  const record = {
    physicalId: 'old',
    resourceType: type,
    properties: { [path]: 'a' },
    observedProperties: { [path]: 'a' },
    attributes: {},
    dependencies: [],
    provisionedBy: 'cc-api',
  } as unknown as ResourceState;
  const change = {
    logicalId: 'R',
    changeType: 'UPDATE',
    resourceType: type,
    currentProperties: { [path]: 'a' },
    desiredProperties: { [path]: 'b' },
    propertyChanges: [
      { path, oldValue: 'a', newValue: 'b', requiresReplacement: true } as PropertyChange,
    ],
  } as ResourceChange;
  try {
    refuseStatefulPropertyReplacement(
      { forceStatefulRecreation: false, replace: false, stackRegion: 'us-east-1' },
      {
        change,
        currentProps: { [path]: 'a' },
        currentResource: record,
        logicalId: 'R',
        oldResourceType: type,
        resourceType: type,
        typeChanged: false,
      }
    );
    return false;
  } catch (error) {
    expect((error as { code?: string }).code).toBe('STATEFUL_REPLACE_BLOCKED');
    return true;
  }
}

/** A top-level create-only property of `type`; for a type without an update handler, any path does. */
function createOnlyPath(type: string): string {
  const path = CREATE_ONLY[type]?.find((p) => p.length === 1)?.[0] ?? CREATE_ONLY[type]?.[0]?.[0] ??
    (NO_UPDATE_HANDLER_TYPES.has(type) ? 'Any' : undefined);
  expect(path, type).toBeDefined();
  return path!;
}

describe('a reviewed stateless type is replaced without the flag (go-to-k/cdkd#8530)', () => {
  it('replaces an event source mapping whose EventSourceArn changed', () => {
    expect(refuses('AWS::Lambda::EventSourceMapping', 'EventSourceArn')).toBe(false);
  });

  it('replaces an S3 access point whose Name changed (go-to-k/cdkd#9334)', () => {
    expect(refuses('AWS::S3::AccessPoint', 'Name')).toBe(false);
  });

  it.each([
    ['AWS::ElastiCache::ParameterGroup', 'CacheParameterGroupFamily'],
    ['AWS::Cognito::UserPoolClient', 'GenerateSecret'],
    ['AWS::Bedrock::GuardrailVersion', 'Description'],
    ['AWS::Transfer::User', 'UserName'],
  ])('replaces %s whose %s changed (go-to-k/cdkd#9537, #9802)', (type, path) => {
    expect(refuses(type, path)).toBe(false);
  });

  it.each([
    ['AWS::SES::ConfigurationSet', 'Name'],
    ['AWS::Lambda::Version', 'FunctionName'],
    ['AWS::WAFv2::IPSet', 'Name'],
    ['AWS::WAFv2::WebACL', 'Name'],
    ['AWS::PinpointEmail::ConfigurationSet', 'Name'],
    ['AWS::LakeFormation::PrincipalPermissions', 'Principal'],
    ['AWS::ServiceDiscovery::PrivateDnsNamespace', 'Name'],
    ['AWS::CloudWatch::AnomalyDetector', 'MetricName'],
    ['AWS::KafkaConnect::Connector', 'ConnectorName'],
    ['AWS::Route53::DelegationSet', 'CallerReference'],
  ])('still refuses %s, whose delete can lose what the template lacks', (type, path) => {
    expect(refuses(type, path)).toBe(true);
  });

  it('carries every reclassified type as a NOT_GUARDED verdict', () => {
    for (const type of RECLASSIFIED) {
      expect(NOT_GUARDED.has(type), type).toBe(true);
    }
  });

  it('never guards a NOT_GUARDED type, on either predicate or the guard itself', () => {
    // A literal floor the population does not read: an emptied map cannot pass.
    expect(NOT_GUARDED.size).toBeGreaterThanOrEqual(311);
    for (const type of NOT_GUARDED.keys()) {
      expect(STATEFUL_TYPES.has(type), type).toBe(false);
      expect(POSSIBLY_STATEFUL_TYPES.has(type), type).toBe(false);
      expect(isStatefulRecreateTargetSync(type, {}, {}), type).toBeNull();
      expect(isStatefulRecreateTargetForReplace(type, {}, {}), type).toBeNull();
      expect(refuses(type, createOnlyPath(type)), type).toBe(false);
    }
  });

  it('decides every registry type that can be replaced by a reviewed verdict (go-to-k/cdkd#9802)', () => {
    const types = [
      ...new Set([
        ...Object.keys(CREATE_ONLY).filter((type) => CREATE_ONLY[type]!.length > 0),
        ...NO_UPDATE_HANDLER_TYPES,
      ]),
    ];
    expect(types.length).toBeGreaterThanOrEqual(1700);
    for (const type of types) {
      const free = NOT_GUARDED.has(type);
      const guarded = STATEFUL_TYPES.has(type) || KEPT_GUARDED.has(type);
      expect([free, guarded].filter(Boolean).length, type).toBe(1);
      expect(refuses(type, createOnlyPath(type)), type).toBe(guarded);
    }
    // Neither side may take the whole population.
    expect(KEPT_GUARDED.size).toBeGreaterThanOrEqual(100);
    expect(POSSIBLY_STATEFUL_TYPES).toEqual(new Set(KEPT_GUARDED.keys()));
  });
});
