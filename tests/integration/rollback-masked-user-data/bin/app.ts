#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { RollbackMaskedUserDataStack } from '../lib/rollback-masked-user-data-stack.ts';

const app = new cdk.App();
new RollbackMaskedUserDataStack(app, 'CdkdRollbackMaskedUserDataExample', {
  description: 'cdkd rollback of an update hidden under a masked property (go-to-k/cdkd#9691)',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
