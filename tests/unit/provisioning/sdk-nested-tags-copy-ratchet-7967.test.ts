/**
 * go-to-k/cdkd#7967 population check: an SDK provider's create API can put a
 * tag on the resource that its top-level `Tags` does not declare when AWS
 * copies a NESTED `Tags` member onto the parent (`CreateAgentRuntime` copies
 * `ManagedVpcResource.Tags` when the request carries no top-level tags).
 * CloudFormation never meets that copy, since its requests always carry the
 * `aws:cloudformation:*` tags.
 *
 * Every nested `Tags` path of every SDK-routed type (from the committed
 * schema digest, `PROPERTY_SHAPES`) must carry a reviewed verdict below. A
 * new SDK provider or a schema refresh adding a nested `Tags` fails here
 * until someone decides whether its create can copy it onto the parent.
 */
import { describe, it, expect } from 'vite-plus/test';
import { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import {
  loadProviderClasses,
  registerAllProviders,
} from '../../../src/provisioning/register-providers.js';
import { PROPERTY_SHAPES } from '../../../src/provisioning/property-shape.generated.js';

const RECONCILED = 'reconciled: create untags every undeclared key (#7967)';
const OTHER_RESOURCE = 'tags another resource, never the parent';

/** `<type> <path>` -> why the parent cannot keep a copied tag. */
const REVIEWED: Record<string, string> = {
  'AWS::BedrockAgentCore::Runtime AuthorizerConfiguration.CustomJWTAuthorizer.PrivateEndpoint.ManagedVpcResource.Tags':
    RECONCILED,
  'AWS::BedrockAgentCore::Runtime AuthorizerConfiguration.CustomJWTAuthorizer.PrivateEndpointOverrides[].PrivateEndpoint.ManagedVpcResource.Tags':
    RECONCILED,
  // The stream's own tags, set by TagResource on the stream ARN after
  // CreateTable (#3458): CreateTable is never sent them.
  'AWS::DynamoDB::Table StreamSpecification.Tags': OTHER_RESOURCE,
  // A replica table's own tags; the GlobalTable has no top-level Tags.
  'AWS::DynamoDB::GlobalTable Replicas[].Tags': OTHER_RESOURCE,
  'AWS::DynamoDB::GlobalTable Replicas[].ReplicaStreamSpecification.Tags': OTHER_RESOURCE,
  // The Stage CreateDeployment makes; a Deployment is not taggable.
  'AWS::ApiGateway::Deployment StageDescription.Tags': OTHER_RESOURCE,
  // Tags for the EBS volumes ECS creates per task at run time.
  'AWS::ECS::Service VolumeConfigurations[].ManagedEBSVolume.TagSpecifications[].Tags':
    OTHER_RESOURCE,
  // Tags for the ECS task each invocation runs; a Schedule has no Tags.
  'AWS::Scheduler::Schedule Target.EcsParameters.Tags': OTHER_RESOURCE,
  // Tags for the ECS task each pipe invocation runs.
  'AWS::Pipes::Pipe TargetParameters.EcsTaskParameters.Tags': OTHER_RESOURCE,
  // A cost filter's `{Key, Values}` match, not tags to apply.
  'AWS::Budgets::Budget Budget.FilterExpression.Tags': 'a cost filter, not tags to apply',
};

const classes = await loadProviderClasses();

describe('nested Tags of SDK-routed types are reviewed for create-time copies (#7967)', () => {
  const registry = new ProviderRegistry();
  registerAllProviders(registry, classes);
  const sdkTypes = registry.getRegisteredTypes().filter((t) => registry.getProviderType(t) === 'sdk');
  const found: string[] = [];
  for (const type of sdkTypes) {
    const shape = PROPERTY_SHAPES.get(type);
    if (shape === undefined) continue;
    for (const path of Object.keys(JSON.parse(shape) as Record<string, string>)) {
      if (path.endsWith('.Tags')) found.push(`${type} ${path}`);
    }
  }

  it('reads a real population', () => {
    // Floors, not the count: the check must see the SDK types and the
    // schema digest, or "no unreviewed path" would hold vacuously.
    expect(sdkTypes.length).toBeGreaterThan(100);
    expect(found.length).toBeGreaterThanOrEqual(10);
    expect(found).toContain(
      'AWS::BedrockAgentCore::Runtime AuthorizerConfiguration.CustomJWTAuthorizer.PrivateEndpoint.ManagedVpcResource.Tags'
    );
  });

  it('every nested Tags path carries a verdict, and no verdict names a path that is gone', () => {
    expect(found.filter((p) => !(p in REVIEWED)), 'unreviewed nested Tags').toEqual([]);
    expect(Object.keys(REVIEWED).filter((p) => !found.includes(p)), 'stale verdicts').toEqual([]);
  });
});
