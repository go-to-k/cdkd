#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { ElbClassicHealthcheckRemovalStack } from '../lib/elb-classic-healthcheck-removal-stack.ts';

const app = new cdk.App();
new ElbClassicHealthcheckRemovalStack(app, 'CdkdElbClassicHealthcheckRemovalExample', {
  description: 'cdkd Classic ELB HealthCheck removal replaces the load balancer (issue #8079)',
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION },
});
