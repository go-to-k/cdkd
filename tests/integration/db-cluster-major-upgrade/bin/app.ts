#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { DbClusterMajorUpgradeStack } from '../lib/db-cluster-major-upgrade-stack.ts';

const app = new cdk.App();
new DbClusterMajorUpgradeStack(app, 'CdkdDbClusterMajorUpgradeExample', {
  description: 'cdkd DocumentDB and Neptune DBCluster major version upgrade integ (issue #9635)',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
