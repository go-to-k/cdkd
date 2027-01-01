#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { DmsReplicationInstanceResizeStack } from '../lib/dms-replication-instance-resize-stack.ts';

const app = new cdk.App();
// A run-unique stack name (verify.sh sets DMS_STACK), so a cleanup can never touch another run's state.
new DmsReplicationInstanceResizeStack(app, process.env.DMS_STACK ?? 'CdkdDmsReplicationInstanceResizeExample', {
  description: 'Resizing a DMS replication instance, and rolling the resize back (#9959)',
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION },
});
