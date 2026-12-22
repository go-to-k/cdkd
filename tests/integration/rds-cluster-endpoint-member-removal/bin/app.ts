#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { RdsClusterEndpointMemberRemovalStack } from '../lib/rds-cluster-endpoint-member-removal-stack.ts';

const app = new cdk.App();
new RdsClusterEndpointMemberRemovalStack(app, 'CdkdRdsClusterEndpointMemberRemoval', {
  env: { region: process.env.AWS_REGION ?? 'us-east-1' },
});
