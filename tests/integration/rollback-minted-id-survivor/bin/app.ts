#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { RollbackMintedIdSurvivorStack } from '../lib/rollback-minted-id-survivor-stack.ts';

const app = new cdk.App();
new RollbackMintedIdSurvivorStack(app, 'CdkdRollbackMintedIdSurvivor', {
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
