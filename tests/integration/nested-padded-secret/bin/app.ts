#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { PaddedSecretConsumerStack, PaddedSecretStack } from '../lib/nested-padded-secret-stack.ts';

const app = new cdk.App();
const env = {
  account: process.env.CDK_DEFAULT_ACCOUNT,
  region: process.env.CDK_DEFAULT_REGION,
};
const producer = new PaddedSecretStack(app, 'CdkdNestedPaddedSecretExample', {
  description: 'cdkd secret with edge whitespace given to a nested stack integ probe',
  env,
});
new PaddedSecretConsumerStack(app, 'CdkdNestedPaddedSecretConsumerExample', {
  description: 'cdkd consumer of a nested stack output holding a trimmed secret integ probe',
  env,
}).addDependency(producer);
