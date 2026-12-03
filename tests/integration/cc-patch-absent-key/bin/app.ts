#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { CcPatchAbsentKeyStack } from '../lib/cc-patch-absent-key-stack.ts';

const app = new cdk.App();
new CcPatchAbsentKeyStack(app, 'CdkdCcPatchAbsentKey', {
  description: 'cdkd Cloud Control update of a property the read model leaves out (issue #7658)',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
