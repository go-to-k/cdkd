import { CloudFormationClient } from '@aws-sdk/client-cloudformation';
import {
  CFN_TEMPLATE_BODY_LIMIT,
  CFN_TEMPLATE_URL_LIMIT,
  type CfnUploadS3ClientOpts,
} from '../../upload-cfn-template.js';

export const NESTED_STACK_RESOURCE_TYPE = 'AWS::CloudFormation::Stack';

export interface CfnStackResourceTree {
  stackName: string;
  physicalId: string;
  stackId?: string | undefined;
  resources: Map<string, string>;
  nested: Map<string, CfnStackResourceTree>;
}

export const TEMPLATE_BODY_LIMIT = CFN_TEMPLATE_BODY_LIMIT;

export const TEMPLATE_URL_LIMIT = CFN_TEMPLATE_URL_LIMIT;

export interface RetireCloudFormationStackOptions {
  cfnStackName: string;
  cfnClient: CloudFormationClient;
  yes: boolean;
  stateBucket: string;
  s3ClientOpts?: CfnUploadS3ClientOpts;
  resourceTree?: CfnStackResourceTree;
}

export type CloudFormationRetirementPreparation =
  | { outcome: 'cancelled' }
  | { outcome: 'ready'; templateUpdated: boolean };
