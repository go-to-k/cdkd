import type { ResourceProvider } from '../../../src/types/resource.js';
import { KinesisStreamProvider } from '../../../src/provisioning/providers/kinesis-provider.js';
import { IAMRoleProvider } from '../../../src/provisioning/providers/iam-role-provider.js';
import { IAMPolicyProvider } from '../../../src/provisioning/providers/iam-policy-provider.js';
import { IAMManagedPolicyProvider } from '../../../src/provisioning/providers/iam-managed-policy-provider.js';
import { IAMAccessKeyProvider } from '../../../src/provisioning/providers/iam-access-key-provider.js';
import { IAMInstanceProfileProvider } from '../../../src/provisioning/providers/iam-instance-profile-provider.js';
import { IAMUserGroupProvider } from '../../../src/provisioning/providers/iam-user-group-provider.js';

/** A template the provider's `create()` refuses before its first AWS call. */
export interface RefuseCreateCase {
  resourceType: string;
  provider: () => ResourceProvider;
  /** Which refusal the template trips. */
  why: string;
  refused: Record<string, unknown>;
  says: RegExp;
  physicalId?: string;
  recordProps?: Record<string, unknown>;
}

/** A malformed `Tags` entry: a tag without a Key (go-to-k/cdkd#3994). */
const BAD_TAGS = [{ Value: 'v' }];
const TAGS_SAY = /is not a list of tags with a non-empty string Key/;

export const REFUSE_CREATE_CASES: RefuseCreateCase[] = [
  {
    resourceType: 'AWS::Kinesis::Stream',
    provider: () => new KinesisStreamProvider(),
    why: 'PROVISIONED without ShardCount',
    refused: { Name: 'mystream' },
    says: /declares a PROVISIONED stream without ShardCount/,
  },
  {
    resourceType: 'AWS::Kinesis::Stream',
    provider: () => new KinesisStreamProvider(),
    why: 'malformed Tags',
    refused: { Name: 'mystream', ShardCount: 1, Tags: BAD_TAGS },
    says: TAGS_SAY,
  },
  {
    resourceType: 'AWS::Kinesis::Stream',
    provider: () => new KinesisStreamProvider(),
    why: 'a StreamModeDetails that is no object',
    refused: { Name: 'mystream', ShardCount: 1, StreamModeDetails: 'ON_DEMAND' },
    says: /StreamModeDetails must be an object/,
  },
  {
    resourceType: 'AWS::IAM::Role',
    provider: () => new IAMRoleProvider(),
    why: 'no AssumeRolePolicyDocument',
    refused: { RoleName: 'r' },
    says: /AssumeRolePolicyDocument is required/,
  },
  {
    resourceType: 'AWS::IAM::Role',
    provider: () => new IAMRoleProvider(),
    why: 'malformed Tags',
    refused: { AssumeRolePolicyDocument: { Version: '2012-10-17' }, Tags: BAD_TAGS },
    says: TAGS_SAY,
  },
  {
    resourceType: 'AWS::IAM::Policy',
    provider: () => new IAMPolicyProvider(),
    why: 'a Roles that is no list',
    refused: { PolicyName: 'p', PolicyDocument: { Version: '2012-10-17' }, Roles: 'r' },
    says: /Roles of IAM policy Res is not a list of IAM names/,
  },
  {
    resourceType: 'AWS::IAM::ManagedPolicy',
    provider: () => new IAMManagedPolicyProvider(),
    why: 'no PolicyDocument',
    refused: { ManagedPolicyName: 'p' },
    says: /PolicyDocument is required for IAM managed policy/,
  },
  {
    resourceType: 'AWS::IAM::AccessKey',
    provider: () => new IAMAccessKeyProvider(),
    why: 'no UserName',
    refused: {},
    says: /AccessKey Res requires UserName/,
  },
  {
    resourceType: 'AWS::IAM::InstanceProfile',
    provider: () => new IAMInstanceProfileProvider(),
    why: 'a Roles that is no list',
    refused: { Roles: 'r' },
    says: /Roles of IAM instance profile Res is not a list of IAM role names/,
  },
  {
    resourceType: 'AWS::IAM::User',
    provider: () => new IAMUserGroupProvider(),
    why: 'a Groups that is no list',
    refused: { Groups: 'g' },
    says: /Groups of IAM user Res is not a list of IAM group names/,
  },
  {
    resourceType: 'AWS::IAM::UserToGroupAddition',
    provider: () => new IAMUserGroupProvider(),
    why: 'no GroupName',
    refused: { Users: ['u'] },
    says: /GroupName is required for Res/,
  },
];
