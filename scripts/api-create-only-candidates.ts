/**
 * Verdicts for tests/fixtures/api-create-only-candidates.json: properties AWS takes only at create
 * and no other source names (go-to-k/cdkd#9049).
 */
import { readFileSync } from 'node:fs';
import { API_CREATE_ONLY_FIXTURE } from './refresh-api-create-only-candidates.ts';

/** Ratchet ceiling: lower it when a baseline line leaves. A refresh that adds a candidate raises it. */
export const MAX_API_CREATE_ONLY_BASELINE = 343;

export const API_CREATE_ONLY_BASELINE = 'scripts/api-create-only-unmeasured-baseline.txt';

/**
 * What a CloudFormation stack update that changes only this property did, 2026-12-23. `in-place`:
 * the physical id stayed, whether or not AWS applied the value. `fails`: CloudFormation fails too.
 */
export const API_CREATE_ONLY_MEASURED: ReadonlyMap<string, 'in-place' | 'fails'> = new Map([
  ['AWS::CloudTrail::Dashboard#Name', 'in-place'],
  ['AWS::EC2::PrefixList#AddressFamily', 'fails'],
  ['AWS::ElastiCache::ParameterGroup#Description', 'fails'],
  ['AWS::ElasticLoadBalancingV2::TargetGroup#TargetControlPort', 'fails'],
  ['AWS::Glue::CustomEntityType#RegexString', 'in-place'],
  ['AWS::Glue::DataQualityRuleset#TargetTable', 'in-place'],
  ['AWS::IAM::Group#Path', 'in-place'],
  ['AWS::KinesisAnalyticsV2::Application#ApplicationDescription', 'in-place'],
  ['AWS::KinesisVideo::Stream#KmsKeyId', 'in-place'],
  ['AWS::Logs::LogAnomalyDetector#DetectorName', 'in-place'],
  ['AWS::Logs::LogAnomalyDetector#KmsKeyId', 'in-place'],
  ['AWS::Logs::LogAnomalyDetector#LogGroupArnList', 'in-place'],
  ['AWS::RolesAnywhere::Profile#Enabled', 'in-place'],
  ['AWS::S3::AccessPoint#PublicAccessBlockConfiguration', 'in-place'],
  ['AWS::SSM::MaintenanceWindowTarget#ResourceType', 'in-place'],
  ['AWS::Transfer::Profile#As2Id', 'in-place'],
  ['AWS::VerifiedPermissions::PolicyStore#EncryptionSettings', 'in-place'],
  ['AWS::WAFv2::IPSet#IPAddressVersion', 'in-place'],
]);

export function apiCreateOnlyCandidates(): string[] {
  const { types } = JSON.parse(readFileSync(API_CREATE_ONLY_FIXTURE, 'utf8')) as {
    types: Record<string, string[]>;
  };
  return Object.entries(types).flatMap(([type, names]) => names.map((n) => `${type}#${n}`));
}

export function readApiCreateOnlyBaseline(): string[] {
  return readFileSync(new URL('./api-create-only-unmeasured-baseline.txt', import.meta.url), 'utf8')
    .split('\n')
    .filter((line) => line !== '' && !line.startsWith('#'));
}
