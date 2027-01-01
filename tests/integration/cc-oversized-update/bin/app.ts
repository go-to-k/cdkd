#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { CcOversizedUpdateStack } from '../lib/cc-oversized-update-stack.ts';

const app = new cdk.App();
new CcOversizedUpdateStack(app, 'CdkdCcOversizedUpdateExample', {
  suppressTemplateIndentation: true,
  env: { region: process.env.AWS_REGION ?? 'us-east-1' },
});
