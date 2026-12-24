#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { CcRefusedUpdateShapesStack } from '../lib/cc-refused-update-shapes-stack.ts';

const app = new cdk.App();
new CcRefusedUpdateShapesStack(app, 'CdkdCcRefusedUpdateShapesExample', {
  env: { region: process.env.AWS_REGION ?? 'us-east-1' },
});
