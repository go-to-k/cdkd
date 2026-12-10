/**
 * go-to-k/cdkd#7967 population check: an SDK provider's create API can put a
 * tag on the resource that its top-level `Tags` does not declare when AWS
 * copies a NESTED `Tags` member onto the parent (`CreateAgentRuntime` copies
 * `ManagedVpcResource.Tags` when the request carries no top-level tags).
 * CloudFormation never meets that copy, since its requests always carry the
 * `aws:cloudformation:*` tags.
 *
 * Every nested tag member of every SDK-routed type (from its committed schema
 * fixture's `nestedPropertyPaths`) must carry a reviewed verdict below, and
 * every SDK-routed type must have a fixture. A new SDK provider or a schema
 * refresh adding a nested tag member fails here until someone decides
 * whether its create can copy it onto the parent. Cloud Control-routed
 * types are out of scope: their copies are tracked separately.
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect } from 'vite-plus/test';
import { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import {
  loadProviderClasses,
  registerAllProviders,
} from '../../../src/provisioning/register-providers.js';

const RECONCILED = 'reconciled: create untags every undeclared key (#7967)';
const OTHER_RESOURCE = 'tags another resource, never the parent';

/**
 * `<type> <top>.<nested path>` (the fixture's `nestedPropertyPaths`, so no
 * `[]` markers) -> why the parent cannot keep a copied tag. The non-Runtime
 * verdicts are by API semantics, not measured.
 */
const REVIEWED: Record<string, string> = {
  'AWS::BedrockAgentCore::Runtime AuthorizerConfiguration.CustomJWTAuthorizer.PrivateEndpoint.ManagedVpcResource.Tags':
    RECONCILED,
  'AWS::BedrockAgentCore::Runtime AuthorizerConfiguration.CustomJWTAuthorizer.PrivateEndpointOverrides.PrivateEndpoint.ManagedVpcResource.Tags':
    RECONCILED,
  // The stream's own tags, set by TagResource on the stream ARN after
  // CreateTable (#3458): CreateTable is never sent them.
  'AWS::DynamoDB::Table StreamSpecification.Tags': OTHER_RESOURCE,
  // A replica table's own tags; the GlobalTable has no top-level Tags.
  'AWS::DynamoDB::GlobalTable Replicas.Tags': OTHER_RESOURCE,
  'AWS::DynamoDB::GlobalTable Replicas.ReplicaStreamSpecification.Tags': OTHER_RESOURCE,
  // The Stage CreateDeployment makes; a Deployment is not taggable.
  'AWS::ApiGateway::Deployment StageDescription.Tags': OTHER_RESOURCE,
  // Tags for the EBS volumes ECS creates per task at run time.
  'AWS::ECS::Service VolumeConfigurations.ManagedEBSVolume.TagSpecifications': OTHER_RESOURCE,
  'AWS::ECS::Service VolumeConfigurations.ManagedEBSVolume.TagSpecifications.Tags': OTHER_RESOURCE,
  // Tags for the ECS task each invocation runs.
  'AWS::Scheduler::Schedule Target.EcsParameters.Tags': OTHER_RESOURCE,
  'AWS::Pipes::Pipe TargetParameters.EcsTaskParameters.Tags': OTHER_RESOURCE,
  'AWS::Events::Rule Targets.EcsParameters.TagList': OTHER_RESOURCE,
  // Tags DLM puts on the snapshots it takes.
  'AWS::DLM::LifecyclePolicy PolicyDetails.Schedules.TagsToAdd': OTHER_RESOURCE,
  'AWS::DLM::LifecyclePolicy PolicyDetails.Schedules.VariableTags': OTHER_RESOURCE,
  // A cost filter's `{Key, Values}` match, not tags to apply.
  'AWS::Budgets::Budget Budget.FilterExpression.Tags': 'a cost filter, not tags to apply',
};

const classes = await loadProviderClasses();

/** SDK-routed types with no committed schema fixture (nothing to enumerate). */
const NO_FIXTURE: readonly string[] = [];

/**
 * A nested member that carries tags TO APPLY, by the names the schemas use
 * for them. A filter (`TagFilters`, `ExcludeTags`) or a flag (`CopyTags`,
 * `PropagateTags`) is not one.
 */
const TAG_MEMBER = /^(Tags|TagList|TagSpecifications|TagsToAdd|VariableTags|ResourceTags)$/;

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), '../../fixtures/cfn-schemas');

describe('nested tag members of SDK-routed types are reviewed for create-time copies (#7967)', () => {
  const registry = new ProviderRegistry();
  registerAllProviders(registry, classes);
  const sdkTypes = registry.getRegisteredTypes().filter((t) => registry.getProviderType(t) === 'sdk');
  const found: string[] = [];
  const missing: string[] = [];
  let read = 0;
  for (const type of sdkTypes) {
    const file = join(FIXTURES, `${type.replaceAll('::', '-')}.json`);
    if (!existsSync(file)) {
      missing.push(type);
      continue;
    }
    read++;
    const nested = (JSON.parse(readFileSync(file, 'utf8')) as {
      nestedPropertyPaths?: Record<string, string[]>;
    }).nestedPropertyPaths ?? {};
    for (const [top, paths] of Object.entries(nested)) {
      for (const path of paths) {
        if (TAG_MEMBER.test(path.split('.').pop()!)) found.push(`${type} ${top}.${path}`);
      }
    }
  }

  it('reads a real population', () => {
    // Floors, not counts: the check must see the SDK types and their
    // fixtures, or "no unreviewed path" would hold vacuously.
    expect(sdkTypes.length).toBeGreaterThan(100);
    expect(read).toBeGreaterThan(100);
    expect(found).toContain(
      'AWS::BedrockAgentCore::Runtime AuthorizerConfiguration.CustomJWTAuthorizer.PrivateEndpoint.ManagedVpcResource.Tags'
    );
  });

  it('every SDK-routed type has a schema fixture to enumerate', () => {
    expect(missing.filter((t) => !NO_FIXTURE.includes(t)), 'SDK types without a fixture').toEqual([]);
  });

  it('every nested tag member carries a verdict, and no verdict names a path that is gone', () => {
    expect(found.filter((p) => !(p in REVIEWED)), 'unreviewed nested tag members').toEqual([]);
    expect(Object.keys(REVIEWED).filter((p) => !found.includes(p)), 'stale verdicts').toEqual([]);
  });
});
