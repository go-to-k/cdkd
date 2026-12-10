#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { LogsLogGroupFixForwardOrphanStack } from '../lib/logs-loggroup-fix-forward-orphan-stack.ts';
import { SnsOrphanStack } from '../lib/sns-orphan-stack.ts';

const app = new cdk.App();
const env = {
  account: process.env.CDK_DEFAULT_ACCOUNT,
  region: process.env.CDK_DEFAULT_REGION,
};
new LogsLogGroupFixForwardOrphanStack(app, 'CdkdLogsLogGroupFixForwardOrphan', { env });
// go-to-k/cdkd#7977: only with the token, so every other phase synthesizes
// the app it always did.
if (process.env.WITH_SNS_ORPHAN === 'true') {
  new SnsOrphanStack(app, 'CdkdLogsLogGroupFixForwardOrphanSns', { env });
}
