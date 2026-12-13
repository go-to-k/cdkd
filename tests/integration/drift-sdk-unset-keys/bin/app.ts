#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { DriftSdkUnsetKeysStack } from '../lib/drift-sdk-unset-keys-stack.ts';

const app = new cdk.App();

new DriftSdkUnsetKeysStack(app, 'CdkdDriftSdkUnsetKeysExample', {
  description: 'cdkd integ: drift reports a property an SDK provider read left out as unset and set out of band (go-to-k/cdkd#8234)',
  env: {
    region: process.env.CDK_DEFAULT_REGION ?? process.env.AWS_REGION ?? 'us-east-1',
  },
});
