import * as cdk from 'aws-cdk-lib';
import { FirehoseThrottledCreateStack } from '../lib/firehose-throttled-create-stack.ts';

const app = new cdk.App();

new FirehoseThrottledCreateStack(app, 'CdkdFirehoseThrottledCreateExample', {
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION },
});
