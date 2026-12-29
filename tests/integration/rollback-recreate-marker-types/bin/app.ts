#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { RollbackRecreateMarkerTypesStack } from '../lib/rollback-recreate-marker-types-stack.ts';

const app = new cdk.App();
new RollbackRecreateMarkerTypesStack(app, 'CdkdRollbackRecreateMarkerTypesExample', {
  description: 'cdkd rollback recognises the copy a killed rollback re-created by its tag (issue #9677)',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
