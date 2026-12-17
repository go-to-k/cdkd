#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { RollbackInvalidRefusalStack } from '../lib/rollback-invalid-refusal-stack.ts';
import { RollbackInvalidRefusalNestedStack } from '../lib/rollback-invalid-refusal-nested-stack.ts';

const env = {
  account: process.env.CDK_DEFAULT_ACCOUNT,
  region: process.env.CDK_DEFAULT_REGION,
};
const app = new cdk.App();
new RollbackInvalidRefusalStack(app, 'CdkdRollbackInvalidRefusalExample', {
  description: 'cdkd rollback names the ways out when AWS refuses a revert as an invalid request (issue #8470)',
  env,
});
new RollbackInvalidRefusalNestedStack(app, 'CdkdRollbackInvalidRefusalNested', {
  description: 'the same refusal inside a nested stack names a deploy of the top-level stack (issue #8488)',
  env,
});
