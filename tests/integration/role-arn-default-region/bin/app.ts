#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { RoleArnDefaultRegionStack } from '../lib/role-arn-default-region-stack.ts';

const app = new cdk.App();
// Env-agnostic on purpose: the region must come from AWS_DEFAULT_REGION.
new RoleArnDefaultRegionStack(app, 'CdkdRoleArnDefaultRegionExample', {
  description: 'cdkd --role-arn with the region only in AWS_DEFAULT_REGION integ probe (issue #7374)',
});
