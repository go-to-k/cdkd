#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { DriftCcUnsetKeysStack } from '../lib/drift-cc-unset-keys-stack.ts';

const app = new cdk.App();

new DriftCcUnsetKeysStack(app, 'CdkdDriftCcUnsetKeysExample', {
  description: 'cdkd integ: drift reports a property unset at a Cloud Control capture and set out of band (go-to-k/cdkd#8224)',
  env: {
    region: process.env.CDK_DEFAULT_REGION ?? process.env.AWS_REGION ?? 'us-east-1',
  },
});
