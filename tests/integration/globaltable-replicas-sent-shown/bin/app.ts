#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { GlobalTableReplicasSentShownStack } from '../lib/globaltable-replicas-sent-shown-stack.ts';

const app = new cdk.App();
new GlobalTableReplicasSentShownStack(app, 'CdkdGlobalTableReplicasSentShown', {
  description:
    'cdkd deploy of a GlobalTable replica update leaves Replicas shown, so drift --revert reverts it and a later diff shows no change (issue #9512)',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION ?? process.env.AWS_REGION ?? 'us-east-1',
  },
});
