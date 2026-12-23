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
 * whether its create can copy it onto the parent.
 *
 * go-to-k/cdkd#7969 adds the Cloud Control route: every nested tag member of
 * EVERY registry type (from the pinned `@aws-cdk/aws-service-spec`, since an
 * SDK-routed type also reaches Cloud Control) carries a verdict too. Cloud
 * Control sends the template's own create, so it diverges from CloudFormation
 * only where AWS copies a nested `Tags` onto a parent CloudFormation tags with
 * `aws:cloudformation:*`. A reconciled row's type must be one the Cloud
 * Control create reconciles (`CC_COPIED_NESTED_TAG_ARN_ATTRIBUTE`), and the
 * other way round.
 */
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect } from 'vite-plus/test';
import { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import {
  loadProviderClasses,
  registerAllProviders,
} from '../../../src/provisioning/register-providers.js';
import { CC_COPIED_NESTED_TAG_ARN_ATTRIBUTE } from '../../../src/provisioning/cloud-control/copied-nested-tags.js';

const RECONCILED =
  'reconciled: create untags every copied key, on the SDK and the Cloud Control route (#7967, #7969)';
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
  // The stream's own tags, never the table's (the SDK route sets them by
  // TagResource on the stream ARN after CreateTable, #3458).
  'AWS::DynamoDB::Table StreamSpecification.Tags': OTHER_RESOURCE,
  // A replica table's own tags; the GlobalTable has no top-level Tags.
  'AWS::DynamoDB::GlobalTable Replicas.Tags': OTHER_RESOURCE,
  'AWS::DynamoDB::GlobalTable Replicas.ReplicaStreamSpecification.Tags': OTHER_RESOURCE,
  // The Stage CreateDeployment makes; a Deployment is not taggable.
  'AWS::ApiGateway::Deployment StageDescription.Tags': OTHER_RESOURCE,
  // Tags for the EBS volumes ECS creates per task at run time.
  'AWS::ECS::Service VolumeConfigurations.ManagedEBSVolume.TagSpecifications': OTHER_RESOURCE,
  'AWS::ECS::Service VolumeConfigurations.ManagedEBSVolume.TagSpecifications.Tags': OTHER_RESOURCE,
  // Each rule, outcome, event type, entity type, variable and label has its own ARN and tags.
  'AWS::FraudDetector::Detector Rules.Tags': OTHER_RESOURCE,
  'AWS::FraudDetector::Detector Rules.Outcomes.Tags': OTHER_RESOURCE,
  'AWS::FraudDetector::Detector EventType.Tags': OTHER_RESOURCE,
  'AWS::FraudDetector::Detector EventType.EntityTypes.Tags': OTHER_RESOURCE,
  'AWS::FraudDetector::Detector EventType.EventVariables.Tags': OTHER_RESOURCE,
  'AWS::FraudDetector::Detector EventType.Labels.Tags': OTHER_RESOURCE,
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

/**
 * Verdicts for the Cloud Control route (go-to-k/cdkd#7969), on top of
 * {@link REVIEWED}, whose verdicts hold on either route. Keyed by the spec's
 * paths. Only the AgentCore rows were measured (#7969); the rest follow from
 * API semantics.
 */
const FILTER = 'a match criterion, not tags to apply';
const NO_COPY_MEASURED =
  'measured: CloudFormation and Cloud Control both leave the parent without the nested tags (#7969)';
const NO_COPY_INFERRED =
  'not measured: the override path, inferred from the measured non-override PrivateEndpoint of the same type (#7969)';
const NOT_TAGGABLE =
  'the parent takes no tags, so CloudFormation adds no aws:cloudformation:* tags and both routes send the same create';
const TAG_SPECIFICATIONS =
  'a TagSpecifications entry names the resource type it tags: declared tags both routes send alike';
const MODEL_DATA = "tags in the service's own data model, not AWS resource tags";
const PROPOSED = 'a change AWS proposes and reports, not tags the create applies';

const CC_REVIEWED: Record<string, string> = {
  'AWS::BedrockAgentCore::Gateway AuthorizerConfiguration.CustomJWTAuthorizer.PrivateEndpoint.ManagedVpcResource.Tags':
    RECONCILED,
  'AWS::BedrockAgentCore::Harness AuthorizerConfiguration.CustomJWTAuthorizer.PrivateEndpoint.ManagedVpcResource.Tags':
    NO_COPY_MEASURED,
  'AWS::BedrockAgentCore::Harness AuthorizerConfiguration.CustomJWTAuthorizer.PrivateEndpointOverrides.PrivateEndpoint.ManagedVpcResource.Tags':
    NO_COPY_INFERRED,
  'AWS::BedrockAgentCore::OAuth2CredentialProvider Oauth2ProviderConfigInput.CustomOauth2ProviderConfig.PrivateEndpoint.ManagedVpcResource.Tags':
    NO_COPY_MEASURED,
  'AWS::BedrockAgentCore::OAuth2CredentialProvider Oauth2ProviderConfigInput.CustomOauth2ProviderConfig.PrivateEndpointOverrides.PrivateEndpoint.ManagedVpcResource.Tags':
    NO_COPY_INFERRED,
  'AWS::BedrockAgentCore::GatewayTarget PrivateEndpoint.ManagedVpcResource.Tags': NOT_TAGGABLE,
  'AWS::DevOpsAgent::Association Configuration.SourceAws.Tags': NOT_TAGGABLE,
  'AWS::DevOpsAgent::Association Configuration.Aws.Tags': NOT_TAGGABLE,
  'AWS::AccessAnalyzer::Analyzer AnalyzerConfiguration.UnusedAccessConfiguration.AnalysisRule.Exclusions.ResourceTags':
    FILTER,
  'AWS::Backup::Framework FrameworkControls.ControlScope.Tags': FILTER,
  'AWS::CodePipeline::Pipeline Triggers.GitConfiguration.Push.Tags': FILTER,
  'AWS::DevOpsGuru::ResourceCollection ResourceCollectionFilter.Tags': FILTER,
  'AWS::FIS::ExperimentTemplate Targets.ResourceTags': FILTER,
  'AWS::InspectorV2::Filter FilterCriteria.ResourceTags': FILTER,
  'AWS::S3Outposts::Bucket LifecycleConfiguration.Rules.Filter.AndOperator.Tags': FILTER,
  'AWS::SecurityHub::AutomationRule Criteria.ResourceTags': FILTER,
  'AWS::SecurityHub::Insight Filters.ResourceTags': FILTER,
  'AWS::BCM::Dashboard Widgets.Configs.QueryParameters.CostAndUsage.Filter.Tags': FILTER,
  'AWS::BCM::Dashboard Widgets.Configs.QueryParameters.SavingsPlansCoverage.Filter.Tags': FILTER,
  'AWS::BCM::Dashboard Widgets.Configs.QueryParameters.SavingsPlansUtilization.Filter.Tags': FILTER,
  'AWS::BCM::Dashboard Widgets.Configs.QueryParameters.ReservationCoverage.Filter.Tags': FILTER,
  'AWS::BCM::Dashboard Widgets.Configs.QueryParameters.ReservationUtilization.Filter.Tags': FILTER,
  'AWS::Billing::BillingView DataFilterExpression.Tags': FILTER,
  'AWS::CloudWatch::AccessGrant ScopedActions.Resources.Tags': FILTER,
  'AWS::ResilienceHubV2::Service InputSources.ResourceConfiguration.ResourceTags': FILTER,
  'AWS::NetworkManager::ConnectAttachment ProposedSegmentChange.Tags': PROPOSED,
  'AWS::NetworkManager::SiteToSiteVpnAttachment ProposedSegmentChange.Tags': PROPOSED,
  'AWS::NetworkManager::TransitGatewayRouteTableAttachment ProposedSegmentChange.Tags': PROPOSED,
  'AWS::NetworkManager::VpcAttachment ProposedSegmentChange.Tags': PROPOSED,
  'AWS::EC2::CapacityReservation TagSpecifications.Tags': TAG_SPECIFICATIONS,
  'AWS::EC2::CapacityReservationFleet TagSpecifications.Tags': TAG_SPECIFICATIONS,
  'AWS::EC2::ClientVpnEndpoint TagSpecifications.Tags': TAG_SPECIFICATIONS,
  'AWS::EC2::EC2Fleet TagSpecifications.Tags': TAG_SPECIFICATIONS,
  'AWS::EC2::LaunchTemplate TagSpecifications.Tags': TAG_SPECIFICATIONS,
  'AWS::EC2::SpotFleet SpotFleetRequestConfigData.TagSpecifications': TAG_SPECIFICATIONS,
  'AWS::EC2::SpotFleet SpotFleetRequestConfigData.TagSpecifications.Tags': TAG_SPECIFICATIONS,
  'AWS::WorkspacesInstances::Volume TagSpecifications.Tags': TAG_SPECIFICATIONS,
  // What the template launches: instances, volumes, a managed instance.
  'AWS::EC2::LaunchTemplate LaunchTemplateData.TagSpecifications': OTHER_RESOURCE,
  'AWS::EC2::LaunchTemplate LaunchTemplateData.TagSpecifications.Tags': OTHER_RESOURCE,
  'AWS::EC2::SpotFleet SpotFleetRequestConfigData.LaunchSpecifications.TagSpecifications':
    OTHER_RESOURCE,
  'AWS::EC2::SpotFleet SpotFleetRequestConfigData.LaunchSpecifications.TagSpecifications.Tags':
    OTHER_RESOURCE,
  'AWS::Batch::ComputeEnvironment ComputeResources.Tags': OTHER_RESOURCE,
  'AWS::WorkspacesInstances::WorkspaceInstance ManagedInstance.TagSpecifications': OTHER_RESOURCE,
  'AWS::WorkspacesInstances::WorkspaceInstance ManagedInstance.TagSpecifications.Tags':
    OTHER_RESOURCE,
  // A child resource the create makes, with its own ARN and tags.
  'AWS::Cassandra::Table CdcSpecification.Tags': OTHER_RESOURCE,
  'AWS::FraudDetector::Detector EventType.EntityTypes.Tags': OTHER_RESOURCE,
  'AWS::FraudDetector::Detector EventType.Labels.Tags': OTHER_RESOURCE,
  'AWS::FraudDetector::Detector EventType.EventVariables.Tags': OTHER_RESOURCE,
  'AWS::FraudDetector::Detector EventType.Tags': OTHER_RESOURCE,
  'AWS::FraudDetector::Detector Rules.Outcomes.Tags': OTHER_RESOURCE,
  'AWS::FraudDetector::Detector Rules.Tags': OTHER_RESOURCE,
  'AWS::FraudDetector::EventType EntityTypes.Tags': OTHER_RESOURCE,
  'AWS::FraudDetector::EventType Labels.Tags': OTHER_RESOURCE,
  'AWS::FraudDetector::EventType EventVariables.Tags': OTHER_RESOURCE,
  'AWS::MediaConnect::Flow Source.Tags': OTHER_RESOURCE,
  'AWS::MediaConnect::Flow VpcInterfaces.Tags': OTHER_RESOURCE,
  'AWS::MediaConnect::Flow MediaStreams.Tags': OTHER_RESOURCE,
  'AWS::Synthetics::Canary Replicas.Tags': OTHER_RESOURCE,
  'AWS::CloudWatch::LogAlarm ScheduledQueryConfiguration.Tags': OTHER_RESOURCE,
  'AWS::ODB::CloudVmCluster DbNodes.Tags': OTHER_RESOURCE,
  // Tags a workflow step puts on the transferred file.
  'AWS::Transfer::Workflow Steps.TagStepDetails.Tags': OTHER_RESOURCE,
  'AWS::Transfer::Workflow OnExceptionSteps.TagStepDetails.Tags': OTHER_RESOURCE,
  // InfluxDB point tags; QuickSight column tags.
  'AWS::IoT::TopicRule TopicRulePayload.ErrorAction.InfluxDB.Tags': MODEL_DATA,
  'AWS::IoT::TopicRule TopicRulePayload.Actions.InfluxDB.Tags': MODEL_DATA,
  'AWS::QuickSight::DataSet LogicalTableMap.DataTransforms.TagColumnOperation.Tags': MODEL_DATA,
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

interface SpecType {
  type: string;
  element?: SpecType;
  reference?: { $ref: string };
  types?: SpecType[];
}
interface SpecDb {
  all(kind: 'resource'): Array<{
    cloudFormationType: string;
    properties: Record<string, { type: SpecType }>;
    tagInformation?: unknown;
  }>;
  get(kind: 'typeDefinition', id: string): { properties: Record<string, { type: SpecType }> };
}

describe('nested tag members of every registry type are reviewed for the Cloud Control route (#7969)', () => {
  const require = createRequire(import.meta.url);
  const db = (
    require('@aws-cdk/aws-service-spec') as { loadAwsServiceSpecSync: () => SpecDb }
  ).loadAwsServiceSpecSync();
  const found = new Map<string, boolean>(); // path -> its type takes tags
  let types = 0;
  for (const resource of db.all('resource')) {
    types++;
    const walk = (type: SpecType, path: string, seen: ReadonlySet<string>): void => {
      if ((type.type === 'array' || type.type === 'map') && type.element) {
        walk(type.element, path, seen);
      } else if (type.type === 'union') {
        for (const member of type.types ?? []) walk(member, path, seen);
      } else if (type.type === 'ref' && type.reference && !seen.has(type.reference.$ref)) {
        const def = db.get('typeDefinition', type.reference.$ref);
        const next = new Set([...seen, type.reference.$ref]);
        for (const [name, prop] of Object.entries(def.properties)) {
          const member = `${path}.${name}`;
          if (TAG_MEMBER.test(name)) {
            found.set(`${resource.cloudFormationType} ${member}`, resource.tagInformation !== undefined);
          }
          walk(prop.type, member, next);
        }
      }
    };
    for (const [name, prop] of Object.entries(resource.properties)) walk(prop.type, name, new Set());
  }
  const verdict = (path: string): string | undefined => CC_REVIEWED[path] ?? REVIEWED[path];

  it('reads a real population', () => {
    expect(types).toBeGreaterThan(1000);
    expect(found.size).toBeGreaterThan(60);
    expect([...found.keys()]).toContain(
      'AWS::BedrockAgentCore::Gateway AuthorizerConfiguration.CustomJWTAuthorizer.PrivateEndpoint.ManagedVpcResource.Tags'
    );
  });

  it('every nested tag member carries a verdict, and no Cloud Control verdict names a path that is gone', () => {
    expect([...found.keys()].filter((p) => verdict(p) === undefined), 'unreviewed').toEqual([]);
    expect(Object.keys(CC_REVIEWED).filter((p) => !found.has(p)), 'stale verdicts').toEqual([]);
  });

  it('a not-taggable verdict names a type that takes no tags', () => {
    const wrong = [...found].filter(([p, taggable]) => verdict(p) === NOT_TAGGABLE && taggable);
    expect(wrong.map(([p]) => p)).toEqual([]);
  });

  it('the reconciled types are exactly the ones the Cloud Control create reconciles', () => {
    const reconciled = new Set(
      Object.entries({ ...REVIEWED, ...CC_REVIEWED })
        .filter(([, v]) => v === RECONCILED)
        .map(([p]) => p.split(' ')[0]!)
    );
    expect([...reconciled].sort()).toEqual([...CC_COPIED_NESTED_TAG_ARN_ATTRIBUTE.keys()].sort());
  });
});
