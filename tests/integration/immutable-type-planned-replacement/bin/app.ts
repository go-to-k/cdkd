#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { ImmutableTypePlannedReplacementStack } from '../lib/immutable-type-planned-replacement-stack.ts';

const app = new cdk.App();
new ImmutableTypePlannedReplacementStack(app, 'CdkdImmutableTypePlannedReplacementExample', {
  description: 'cdkd plans the replacement of a type without an update handler integ',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
