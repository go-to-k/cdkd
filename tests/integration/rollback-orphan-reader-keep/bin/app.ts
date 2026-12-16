#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { RollbackOrphanReaderKeepStack } from '../lib/rollback-orphan-reader-keep-stack.ts';

const app = new cdk.App();
new RollbackOrphanReaderKeepStack(app, 'CdkdRollbackOrphanReaderKeepExample', {
  description: 'cdkd rollback --orphan keeps a created resource the orphaned resource still uses (issue #8469)',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
