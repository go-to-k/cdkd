#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { GroundstationTelemetrySinkStack } from '../lib/groundstation-telemetry-sink-stack.ts';

const app = new cdk.App();
new GroundstationTelemetrySinkStack(app, 'CdkdGroundstationTelemetrySink', {
  description: 'cdkd Ground Station telemetry-sink Config created beside its seconds-old Kinesis role (issue #8803)',
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION },
});
