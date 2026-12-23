#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { DriftNoSnapshotSpellingsStack } from '../lib/drift-no-snapshot-spellings-stack.ts';

const app = new cdk.App();
new DriftNoSnapshotSpellingsStack(app, 'CdkdDriftNoSnapshotSpellings', {
  description:
    'cdkd drift without a snapshot reads values AWS only spells or fills differently as no drift (issues #8993, #8994)',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION ?? process.env.AWS_REGION ?? 'us-east-1',
  },
});
