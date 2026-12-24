/**
 * Generated invariant over every SDK-routed type the registry snapshot names
 * (go-to-k/cdkd#7274, the SDK-route residue of #7271): for each array its
 * schema marks `insertionOrder: false`, an AWS-side reorder of a two-element
 * list is no drift and a changed element is drift, through the comparator
 * every drift seam calls (`calculateResourceDrift` with the record's type and
 * the SDK provider's OWN declarations, as `cdkd drift`, the `drift --revert`
 * re-read and the deploy convergence check pass them). Before the fix only a
 * path the provider declared by hand compared as a set.
 */
import { describe, it, expect } from 'vite-plus/test';
import { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import { loadProviderClasses, registerAllProviders } from '../../../src/provisioning/register-providers.js';
import { UNORDERED_PATHS_SNAPSHOT } from '../../../src/provisioning/unordered-paths-snapshot.generated.js';
import {
  registryDriftUnorderedPaths,
  withoutOrderSignificant,
} from '../../../src/provisioning/registry-unordered-paths.js';
import { calculateResourceDrift } from '../../../src/analyzer/drift-calculator.js';
import { bagAt } from './unordered-path-bag.js';
import { matchesPathPrefix, orderSignificantIdArrayPaths } from '../../../src/analyzer/drift-normalize.js';
import { sentDiffPaths } from '../../../src/cli/commands/drift/revert-verify.js';

const registry = new ProviderRegistry();
registerAllProviders(registry, await loadProviderClasses());

/** Every SDK-provider type with a schema-unordered list, with its leaf paths. */
const population = registry
  .getRegisteredTypes()
  .filter((type) => UNORDERED_PATHS_SNAPSHOT.has(type))
  .sort()
  .map((type) => [type, registryDriftUnorderedPaths(type)] as const);

const SHAPES: ReadonlyArray<{ name: string; a: unknown; b: unknown; c: unknown }> = [
  { name: 'string', a: 'alpha', b: 'beta', c: 'gamma' },
  { name: 'number', a: 2, b: 1, c: 3 },
  { name: 'object', a: { V: 'alpha', N: 1 }, b: { V: 'beta', N: 2 }, c: { V: 'gamma', N: 3 } },
];


describe('SDK-routed types compare schema-unordered lists as sets (go-to-k/cdkd#7274)', () => {
  it('covers the SDK population (literal floor, measured 86 types)', () => {
    expect(population.length).toBeGreaterThan(80);
  });

  it.each(population)('%s', (type, paths) => {
    const provider = registry.getProvider(type);
    const declared = provider.getDriftUnorderedPaths?.(type) ?? [];
    const arrays = new Set(paths.map((p) => p.slice(0, -2)));
    for (const path of paths) {
      const at = path.slice(0, -2);
      for (const { name, a, b, c } of SHAPES) {
        const label = `${type} ${at} (${name})`;
        const opts = { unorderedPaths: declared, resourceType: type };
        const baseline = bagAt(at.split('.'), [a, b], arrays);
        expect(calculateResourceDrift(baseline, bagAt(at.split('.'), [b, a], arrays), opts), `${label}: reorder`).toEqual(
          []
        );
        expect(
          calculateResourceDrift(baseline, bagAt(at.split('.'), [a, c], arrays), opts).length,
          `${label}: change`
        ).toBeGreaterThan(0);
      }
    }
  });

  it("drift --revert's re-read through an SDK provider finds a reordered set applied", () => {
    const type = 'AWS::ECS::TaskDefinition';
    const provider = registry.getProvider(type);
    expect(registryDriftUnorderedPaths(type)).toContain('RequiresCompatibilities[]');
    const sent = { RequiresCompatibilities: ['EC2', 'FARGATE'] };
    const live = { RequiresCompatibilities: ['FARGATE', 'EC2'] };
    expect(sentDiffPaths(sent, live, ['RequiresCompatibilities'], provider, type, sent)).toEqual([]);
    expect(
      sentDiffPaths(sent, { RequiresCompatibilities: ['FARGATE'] }, ['RequiresCompatibilities'], provider, type, sent)
    ).toEqual(['RequiresCompatibilities']);
  });

  it('keeps a list the schema leaves ordered positional on an SDK type', () => {
    // ECS marks a container's Command `insertionOrder: true`; its list holds the element order.
    const type = 'AWS::ECS::TaskDefinition';
    const at = (command: string[]) => ({ ContainerDefinitions: [{ Name: 'c', Command: command }] });
    expect(calculateResourceDrift(at(['sh', '-c']), at(['-c', 'sh']), { resourceType: type })).not.toEqual([]);
  });

  it('adds nothing without a resource type', () => {
    expect(calculateResourceDrift({ L: ['a', 'b'] }, { L: ['b', 'a'] })).not.toEqual([]);
  });
});

/**
 * Schema `insertionOrder: false` lists whose NAME suggests their order may
 * matter (columns, fields, functions, strategies, DNS servers, rules,
 * filters, policies, transforms, provider lists). Each must carry
 * (also argument vectors, stages, steps, priorities, layers) an explicit
 * decision: kept positional by `ORDER_SIGNIFICANT_ID_ARRAY_PATHS`,
 * or reviewed as a set below. A refresh that adds one fails here until
 * someone decides.
 */
const ORDER_SUSPECT_LEAF =
  /Columns|Fields$|FieldList$|PartitionKeys|^Functions$|Strateg|^Dns|Commands?$|Arguments$|Args$|Stages|Steps|Sequences|Priorit|Activities|Layers|Rules?$|RuleSets?$|Behaviors$|Entries$|Overrides$|^Filters$|^Transform|Policies$|Conditions$|Providers$|ProviderARNs$|Phase\d/;
/** Reviewed: a set the service matches by name or membership, not by position. */
const REVIEWED_AS_SET = new Set([
  'AWS::AccessAnalyzer::Analyzer ArchiveRules',
  'AWS::AgentRegistry::Registry ApprovalConfiguration.AutoApprovalRules',
  'AWS::AgentRegistry::Registry CustomMetadataSchemaConfiguration.RecordTypeSchemaOverrides',
  'AWS::ApiGateway::Authorizer ProviderARNs',
  'AWS::AppSync::Api EventConfig.AuthProviders',
  'AWS::Batch::ComputeEnvironment ComputeResources.LaunchTemplate.Overrides',
  'AWS::Bedrock::AutomatedReasoningPolicy PolicyDefinition.Rules',
  'AWS::Bedrock::DataSource VectorIngestionConfiguration.CustomTransformationConfiguration.Transformations',
  'AWS::BedrockAgentCore::BrowserCustom EnterprisePolicies',
  'AWS::BedrockAgentCore::Memory MemoryStrategies.CustomMemoryStrategy.Configuration.SelfManagedConfiguration.TriggerConditions',
  'AWS::BedrockAgentCore::OAuth2CredentialProvider Oauth2ProviderConfigInput.CustomOauth2ProviderConfig.PrivateEndpointOverrides',
  'AWS::BedrockAgentCore::OAuth2CredentialProvider Oauth2ProviderConfigOutput.PrivateEndpointOverrides',
  'AWS::BedrockAgentCore::OnlineEvaluationConfig Rule.Filters',
  'AWS::BedrockAgentCore::Runtime AuthorizerConfiguration.CustomJWTAuthorizer.PrivateEndpointOverrides',
  'AWS::Chatbot::MicrosoftTeamsChannelConfiguration GuardrailPolicies',
  'AWS::Chatbot::SlackChannelConfiguration GuardrailPolicies',
  'AWS::Chime::MediaInsightsPipelineConfiguration RealTimeAlertConfiguration.Rules',
  'AWS::CleanRooms::ConfiguredTable AnalysisRules.Policy.V1.Custom.AllowedAnalysisProviders',
  'AWS::CleanRooms::ConfiguredTable AnalysisRules',
  'AWS::CleanRooms::ConfiguredTableAssociation ConfiguredTableAssociationAnalysisRules',
  'AWS::CleanRooms::IntermediateTable AnalysisRules.Policy.V1.Custom.AllowedAnalysisProviders',
  'AWS::CleanRooms::IntermediateTable AnalysisRules',
  'AWS::CloudFormation::StackSet StackInstancesGroup.ParameterOverrides',
  'AWS::Cognito::IdentityPool CognitoIdentityProviders',
  'AWS::Cognito::IdentityPool OpenIdConnectProviderARNs',
  'AWS::Cognito::IdentityPool SamlProviderARNs',
  'AWS::Connect::HoursOfOperation HoursOfOperationOverrides',
  'AWS::CustomerProfiles::EventTrigger EventTriggerConditions',
  'AWS::CustomerProfiles::EventTrigger IntentFilterDefinition.Groups.Conditions',
  'AWS::DeviceFarm::DevicePool Rules',
  'AWS::EC2::TransitGatewayAttachmentNatConfiguration NatGatewayRules',
  'AWS::EC2::VerifiedAccessInstance VerifiedAccessTrustProviders',
  'AWS::EC2::VPNConnection VpnTunnelOptionsSpecifications.Phase1AdditionalKeyExchanges',
  'AWS::EC2::VPNConnection VpnTunnelOptionsSpecifications.Phase1DHGroupNumbers',
  'AWS::EC2::VPNConnection VpnTunnelOptionsSpecifications.Phase1EncryptionAlgorithms',
  'AWS::EC2::VPNConnection VpnTunnelOptionsSpecifications.Phase1IntegrityAlgorithms',
  'AWS::EC2::VPNConnection VpnTunnelOptionsSpecifications.Phase2AdditionalKeyExchanges',
  'AWS::EC2::VPNConnection VpnTunnelOptionsSpecifications.Phase2DHGroupNumbers',
  'AWS::EC2::VPNConnection VpnTunnelOptionsSpecifications.Phase2EncryptionAlgorithms',
  'AWS::EC2::VPNConnection VpnTunnelOptionsSpecifications.Phase2IntegrityAlgorithms',
  'AWS::ECR::RegistryScanningConfiguration Rules',
  'AWS::ECR::SigningConfiguration Rules',
  'AWS::EKS::AccessEntry AccessPolicies',
  'AWS::EKS::Nodegroup NodeRepairConfig.NodeRepairConfigOverrides',
  'AWS::ElasticLoadBalancingV2::ListenerRule Conditions',
  'AWS::ElasticLoadBalancingV2::ListenerRule Transforms',
  'AWS::Evidently::Feature EntityOverrides',
  'AWS::Evidently::Launch ScheduledSplitsConfig.SegmentOverrides',
  'AWS::FSx::SnapmirrorPolicy RetentionRules',
  'AWS::GameLift::ContainerFleet ScalingPolicies',
  'AWS::GameLift::Fleet ScalingPolicies',
  'AWS::GameLift::GameSessionQueue PlayerLatencyPolicies',
  'AWS::Grafana::Workspace AuthenticationProviders',
  'AWS::IAM::Group Policies',
  'AWS::IAM::Role Policies',
  'AWS::IAM::User Policies',
  'AWS::IoT::SecurityProfile Behaviors',
  'AWS::IoTAnalytics::Dataset Actions.QueryAction.Filters',
  'AWS::IoTAnalytics::Dataset ContentDeliveryRules',
  'AWS::IoTAnalytics::Dataset LateDataRules',
  'AWS::Lambda::CapacityProvider CapacityProviderScalingConfig.ScalingPolicies',
  'AWS::LicenseManager::LicenseAssetRuleSet Rules',
  'AWS::LicenseManager::LicenseConfiguration LicenseRules',
  'AWS::Lightsail::Domain DomainEntries',
  'AWS::Logs::LogGroup FieldIndexPolicies',
  'AWS::MediaLive::InputSecurityGroup WhitelistRules',
  'AWS::MPA::ApprovalTeam Policies',
  'AWS::NetworkManager::ConnectAttachment NatGatewayRules',
  'AWS::NetworkManager::DirectConnectGatewayAttachment NatGatewayRules',
  'AWS::NetworkManager::SiteToSiteVpnAttachment NatGatewayRules',
  'AWS::NetworkManager::VpcAttachment NatGatewayRules',
  'AWS::ObservabilityAdmin::OrganizationTelemetryRule Rule.DestinationConfiguration.WAFLoggingParameters.LoggingFilter.Filters.Conditions',
  'AWS::ObservabilityAdmin::TelemetryRule Rule.DestinationConfiguration.WAFLoggingParameters.LoggingFilter.Filters.Conditions',
  'AWS::Route53Resolver::FirewallRuleGroup FirewallRules',
  'AWS::S3::Bucket NotificationConfiguration.LambdaConfigurations.Filter.S3Key.Rules',
  'AWS::S3::Bucket NotificationConfiguration.QueueConfigurations.Filter.S3Key.Rules',
  'AWS::S3::Bucket NotificationConfiguration.TopicConfigurations.Filter.S3Key.Rules',
  'AWS::S3ObjectLambda::AccessPoint ObjectLambdaConfiguration.TransformationConfigurations',
  'AWS::S3Outposts::Bucket LifecycleConfiguration.Rules',
  'AWS::SSO::PermissionSet ManagedPolicies',
  'AWS::WorkSpacesWeb::IpAccessSettings IpRules',
  'AWS::Bedrock::Agent ActionGroups.FunctionSchema.Functions',
  'AWS::Bedrock::KnowledgeBase KnowledgeBaseConfiguration.SqlKnowledgeBaseConfiguration.RedshiftConfiguration.QueryGenerationConfiguration.GenerationContext.Tables.Columns',
  'AWS::BedrockAgentCore::Memory MemoryStrategies',
  'AWS::Cassandra::Table RegularColumns',
  'AWS::CleanRooms::ConfiguredTable AllowedColumns',
  'AWS::CleanRooms::ConfiguredTable AnalysisRules.Policy.V1.Aggregation.AggregateColumns',
  'AWS::CleanRooms::ConfiguredTable AnalysisRules.Policy.V1.Aggregation.DimensionColumns',
  'AWS::CleanRooms::ConfiguredTable AnalysisRules.Policy.V1.Aggregation.JoinColumns',
  'AWS::CleanRooms::ConfiguredTable AnalysisRules.Policy.V1.Custom.AggregationThresholds.IdentityColumns',
  'AWS::CleanRooms::ConfiguredTable AnalysisRules.Policy.V1.Custom.ComparisonControls.AllowedColumnComparisonColumns',
  'AWS::CleanRooms::ConfiguredTable AnalysisRules.Policy.V1.Custom.ComparisonControls.AllowedLiteralComparisonColumns',
  'AWS::CleanRooms::ConfiguredTable AnalysisRules.Policy.V1.Custom.DifferentialPrivacy.Columns',
  'AWS::CleanRooms::ConfiguredTable AnalysisRules.Policy.V1.Custom.DisallowedOutputColumns',
  'AWS::CleanRooms::ConfiguredTable AnalysisRules.Policy.V1.List.JoinColumns',
  'AWS::CleanRooms::ConfiguredTable AnalysisRules.Policy.V1.List.ListColumns',
  'AWS::CleanRooms::IntermediateTable AnalysisRules.Policy.V1.Custom.AggregationThresholds.IdentityColumns',
  'AWS::CleanRooms::IntermediateTable AnalysisRules.Policy.V1.Custom.ComparisonControls.AllowedColumnComparisonColumns',
  'AWS::CleanRooms::IntermediateTable AnalysisRules.Policy.V1.Custom.ComparisonControls.AllowedLiteralComparisonColumns',
  'AWS::CleanRooms::IntermediateTable AnalysisRules.Policy.V1.Custom.DifferentialPrivacy.Columns',
  'AWS::CleanRooms::IntermediateTable AnalysisRules.Policy.V1.Custom.DisallowedOutputColumns',
  'AWS::CustomerProfiles::ObjectType Fields',
  'AWS::DataPipeline::Pipeline PipelineObjects.Fields',
  'AWS::EC2::VPCEndpoint DnsEntries',
  'AWS::EntityResolution::SchemaMapping MappedInputFields',
  'AWS::Lex::Bot BotLocales.Intents.QnAIntentConfiguration.DataSourceConfiguration.OpensearchConfiguration.IncludeFields',
  'AWS::Logs::SubscriptionFilter EmitSystemFields',
  'AWS::ObservabilityAdmin::OrganizationTelemetryRule Rule.DestinationConfiguration.WAFLoggingParameters.RedactedFields',
  'AWS::ObservabilityAdmin::TelemetryRule Rule.DestinationConfiguration.WAFLoggingParameters.RedactedFields',
  'AWS::Scheduler::Schedule Target.EcsParameters.CapacityProviderStrategy',
  'AWS::WAFv2::LoggingConfiguration RedactedFields',
  'AWS::Wisdom::KnowledgeBase SourceConfiguration.AppIntegrations.ObjectFields',
  'AWS::Bedrock::Agent PromptOverrideConfiguration.PromptConfigurations.InferenceConfiguration.StopSequences',
  'AWS::BedrockAgentCore::Evaluator EvaluatorConfig.Derived.ModelConfig.BedrockEvaluatorModelConfig.InferenceConfig.StopSequences',
  'AWS::BedrockAgentCore::Evaluator EvaluatorConfig.LlmAsAJudge.ModelConfig.BedrockEvaluatorModelConfig.InferenceConfig.StopSequences',
  'AWS::InspectorV2::Filter FilterCriteria.LambdaFunctionLayers',
  'AWS::IoTAnalytics::Pipeline PipelineActivities',
  'AWS::Lex::Bot BotLocales.Intents.SlotPriorities',
  'AWS::SageMaker::ClusterSchedulerConfig SchedulerConfig.PriorityClasses',
]);

describe('every order-suspect schema-unordered list carries a decision (go-to-k/cdkd#7274)', () => {
  it('is kept positional or reviewed as a set', () => {
    const undecided: string[] = [];
    let kept = 0;
    for (const [type, paths] of UNORDERED_PATHS_SNAPSHOT) {
      for (const path of paths) {
        const at = path.slice(0, -2);
        if (!ORDER_SUSPECT_LEAF.test(at.split('.').at(-1)!)) continue;
        if (matchesPathPrefix(at, orderSignificantIdArrayPaths(type))) {
          kept++;
          expect(registryDriftUnorderedPaths(type), `${type} ${at}`).not.toContain(path);
        } else if (!REVIEWED_AS_SET.has(`${type} ${at}`)) undecided.push(`${type} ${at}`);
      }
    }
    expect(undecided).toEqual([]);
    expect(kept).toBeGreaterThanOrEqual(20);
  });
});

describe('a kept list is leaf-only (go-to-k/cdkd#7274)', () => {
  it("keeps an SSM plan's Stages ordered while the Targets inside a stage stay a set", () => {
    const type = 'AWS::SSMContacts::Plan';
    expect(registryDriftUnorderedPaths(type)).toContain('Stages.Targets[]');
    expect(registryDriftUnorderedPaths(type)).not.toContain('Stages[]');
    const t1 = { ContactTargetInfo: { ContactId: 'c-1', IsEssential: true } };
    const t2 = { ContactTargetInfo: { ContactId: 'c-2', IsEssential: false } };
    const plan = (stages: unknown[]) => ({ Stages: stages });
    const s1 = { DurationInMinutes: 5, Targets: [t1, t2] };
    const s2 = { DurationInMinutes: 10, Targets: [t2] };
    const opts = { resourceType: type };
    expect(calculateResourceDrift(plan([s1, s2]), plan([{ ...s1, Targets: [t2, t1] }, s2]), opts)).toEqual([]);
    expect(calculateResourceDrift(plan([s1, s2]), plan([s2, s1]), opts)).not.toEqual([]);
  });
});

describe('withoutOrderSignificant (go-to-k/cdkd#7274)', () => {
  it('drops a schema path an order-significant entry matches, keeping its container', () => {
    expect(
      withoutOrderSignificant(
        ['Layers[]', 'ContainerDefinitions[]', 'ContainerDefinitions.Command[]', 'Stages[]', 'Stages.Targets[]', 'Other[]'],
        ['Layers', 'ContainerDefinitions.Command', 'Stages[]']
      )
    ).toEqual(['ContainerDefinitions[]', 'Stages.Targets[]', 'Other[]']);
  });

  it('returns the list unchanged when nothing is order-significant', () => {
    const paths = ['A[]'];
    expect(withoutOrderSignificant(paths, [])).toBe(paths);
  });
});
