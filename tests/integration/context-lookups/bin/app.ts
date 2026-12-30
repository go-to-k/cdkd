#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { LookupSourceStack } from '../lib/lookup-source-stack.ts';
import { LookupConsumerStack } from '../lib/lookup-consumer-stack.ts';

const app = new cdk.App();
// Context lookups need a concrete account and region.
const env = {
  account: process.env.CDK_DEFAULT_ACCOUNT,
  region: process.env.CDK_DEFAULT_REGION,
};

new LookupSourceStack(app, 'CdkdContextLookupsSource', {
  description: 'cdkd context lookups integ: the resources that are looked up (#9772)',
  env,
});
// Its lookups fail until the source stack exists.
if (process.env.CDKD_LOOKUPS_CONSUMER === 'true') {
  new LookupConsumerStack(app, 'CdkdContextLookupsConsumer', {
    description: 'cdkd context lookups integ: the stack that looks them up (#9772)',
    env,
  });
}
