#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { DriftRevertEventsConnectionBasicStack } from '../lib/drift-revert-events-connection-basic-stack.ts';

const app = new cdk.App();
new DriftRevertEventsConnectionBasicStack(app, 'CdkdDriftRevertEventsConnectionBasicExample', {
  description: 'cdkd drift --revert of a BASIC EventBridge connection integ probe',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
