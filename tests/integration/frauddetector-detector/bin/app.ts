#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { FraudDetectorStack } from '../lib/frauddetector-detector-stack.ts';

const app = new cdk.App();
new FraudDetectorStack(app, 'CdkdFraudDetectorExample', {
  description: 'cdkd Fraud Detector detector integ (#9003)',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
