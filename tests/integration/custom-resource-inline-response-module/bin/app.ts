#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { InlineResponseModuleStack } from '../lib/inline-response-module-stack.ts';

const app = new cdk.App();
new InlineResponseModuleStack(app, 'CdkdInlineCfnResponse', {
  description: 'inline custom resource handlers that load cfn-response / cfnresponse (#9179)',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
