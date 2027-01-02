#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { BusyCacheStack, RefusedDependentsStack } from '../lib/no-wait-refused-dependents-stack.ts';

const app = new cdk.App();
const env = { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION };
new RefusedDependentsStack(app, 'CdkdNoWaitRefusedDependentsExample', { env });
new BusyCacheStack(app, 'CdkdNoWaitBusyCacheExample', {
  env,
  update: process.env.CDKD_TEST_UPDATE === 'true',
  second: process.env.CDKD_TEST_SECOND === 'true',
});
