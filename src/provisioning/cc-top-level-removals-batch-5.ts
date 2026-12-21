/**
 * #8040 batch 5, us-east-1. Each property was removed separately through
 * cdkd and a CloudFormation change set, with before/after service reads.
 * Batch::JobDefinition stays with its other measurements in batch 2.
 *
 * cfn-verdict: cc-top-level-removal-refusals-batch-5 (dated in scripts/cfn-verdicts.ts)
 */
import { RESET_13, refused13 } from './cc-top-level-removals-batch-13.js';
import { requiredInBatch8 } from './cc-top-level-removals-batch-8.js';
import type { CcRemovalMeasurement } from './cc-top-level-removals.js';

const BATCH_5 = { measuredOn: '2026-12-13', evidence: '#8040' } as const;
const RESET: CcRemovalMeasurement = { ...BATCH_5, verdict: 'reset' };
const KEPT: CcRemovalMeasurement = { ...BATCH_5, verdict: 'kept-cfn-parity' };

export const CC_TOP_LEVEL_REMOVALS_BATCH_5: ReadonlyArray<
  readonly [string, Readonly<Record<string, CcRemovalMeasurement>>]
> = [
  ['AWS::Athena::PreparedStatement', { Description: KEPT }],
  ['AWS::Athena::WorkGroup', { Description: RESET, State: RESET, Tags: RESET }],
  ['AWS::DataBrew::Recipe', { Description: RESET, Tags: RESET }],
  ['AWS::EventSchemas::Registry', { Description: KEPT, Tags: RESET }],
  ['AWS::ImageBuilder::Component', { Tags: RESET }],
  [
    'AWS::ImageBuilder::DistributionConfiguration',
    { Distributions: requiredInBatch8('Distributions'), Description: RESET, Tags: RESET },
  ],
  ['AWS::NetworkFirewall::FirewallPolicy', { Description: RESET, Tags: RESET }],
  [
    'AWS::NetworkFirewall::RuleGroup',
    {
      RuleGroup: refused13(
        'Network Firewall requires the rule group definition',
        'keep RuleGroup in the template'
      ),
      SummaryConfiguration: RESET,
      Description: RESET,
      Tags: RESET,
    },
  ],
  ['AWS::Route53Resolver::FirewallDomainList', { Tags: RESET }],
  ['AWS::Route53Resolver::FirewallRuleGroup', { FirewallRules: RESET, Tags: RESET }],
  ['AWS::SageMaker::Action', { Description: KEPT, Properties: RESET, Status: KEPT, Tags: RESET }],
  // Batch 7 added Code Editor and JupyterLab.
  [
    'AWS::SageMaker::AppImageConfig',
    {
      CodeEditorAppImageConfig: KEPT,
      JupyterLabAppImageConfig: KEPT,
      KernelGatewayImageConfig: KEPT,
      Tags: RESET,
    },
  ],
  ['AWS::SageMaker::Artifact', { ArtifactName: KEPT, Properties: RESET, Tags: RESET }],
  ['AWS::SageMaker::CodeRepository', { Tags: RESET }],
  ['AWS::SageMaker::Context', { Description: KEPT, Properties: RESET, Tags: RESET }],
  ['AWS::SageMaker::Experiment', { Description: KEPT, DisplayName: KEPT, Tags: RESET }],
  ['AWS::SageMaker::Hub', { HubDisplayName: KEPT, HubSearchKeywords: KEPT, Tags: RESET }],
  ['AWS::SageMaker::ModelPackageGroup', { ModelPackageGroupPolicy: RESET_13, Tags: RESET }],
  [
    'AWS::SageMaker::NotebookInstanceLifecycleConfig',
    { OnCreate: RESET, OnStart: RESET, Tags: RESET },
  ],
  [
    'AWS::SageMaker::TrialComponent',
    {
      DisplayName: KEPT,
      InputArtifacts: KEPT,
      OutputArtifacts: KEPT,
      Parameters: KEPT,
      Status: RESET,
      Tags: RESET,
    },
  ],
  [
    'AWS::WAFv2::IPSet',
    {
      Addresses: requiredInBatch8('Addresses'),
      IPAddressVersion: {
        ...KEPT,
        schemaRequired: true,
        omitRemoval: 'Cloud Control model validation rejects removing a required key',
      },
      Description: RESET,
      Tags: RESET,
    },
  ],
  [
    'AWS::WAFv2::RegexPatternSet',
    {
      RegularExpressionList: requiredInBatch8('RegularExpressionList'),
      Description: RESET,
      Tags: RESET,
    },
  ],
  [
    'AWS::WAFv2::RuleGroup',
    {
      Capacity: {
        ...KEPT,
        schemaRequired: true,
        omitRemoval: 'Cloud Control model validation rejects removing a required key',
      },
      VisibilityConfig: requiredInBatch8('VisibilityConfig'),
      CustomResponseBodies: RESET,
      Description: RESET,
      Rules: RESET,
      Tags: RESET,
    },
  ],
];
