#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { RdsClusterAzRemovalStack } from '../lib/rds-cluster-az-removal-stack.ts';

const app = new cdk.App();
new RdsClusterAzRemovalStack(app, 'CdkdRdsClusterAzRemoval', {
  env: { region: process.env.AWS_REGION ?? 'us-east-1' },
});
