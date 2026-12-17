#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import {
  DriftS3FreshBucketBaselineStack,
  DriftS3NoRollbackBaselineStack,
} from '../lib/drift-s3-fresh-bucket-baseline-stack.ts';

const app = new cdk.App();
// us-east-1 only: the create's pre-flight `GetBucketLocation` that leaves the
// lag behind (go-to-k/cdkd#8569) is sent in us-east-1 alone.
const env = { account: process.env.CDK_DEFAULT_ACCOUNT, region: 'us-east-1' };
new DriftS3FreshBucketBaselineStack(app, 'CdkdDriftS3FreshBucketBaselineExample', { env });
// go-to-k/cdkd#8575: deployed with --no-rollback; its queue fails after the bucket exists.
new DriftS3NoRollbackBaselineStack(app, 'CdkdDriftS3NoRollbackBaseline', { env });
