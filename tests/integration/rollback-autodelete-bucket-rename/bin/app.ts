#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { RollbackAutodeleteBucketRenameStack } from '../lib/rollback-autodelete-bucket-rename-stack.ts';

const app = new cdk.App();
new RollbackAutodeleteBucketRenameStack(app, 'CdkdRollbackAutodeleteBucketRenameExample', {
  description:
    'cdkd rollback integ: a failed rename of an autoDeleteObjects bucket leaves no new bucket behind (#9886); env-gated via BUCKET_SUFFIX / INJECT_FAIL',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
