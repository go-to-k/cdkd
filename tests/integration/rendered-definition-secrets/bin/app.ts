#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { RenderedDefinitionSecretsStack } from '../lib/rendered-definition-secrets-stack.ts';

const app = new cdk.App();
new RenderedDefinitionSecretsStack(app, 'CdkdRenderedDefinitionSecrets', {
  description:
    'cdkd keeps a secret in a definition the service reads back rendered out of state and drift (issue #9221)',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION ?? process.env.AWS_REGION ?? 'us-east-1',
  },
});
