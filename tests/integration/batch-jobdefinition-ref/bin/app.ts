#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import {
  BatchJobDefinitionRefConsumerStack,
  BatchJobDefinitionRefStack,
} from '../lib/batch-jobdefinition-ref-stack.ts';

const app = new cdk.App();
const env = {
  account: process.env.CDK_DEFAULT_ACCOUNT,
  region: process.env.CDK_DEFAULT_REGION,
};
const producer = new BatchJobDefinitionRefStack(app, 'CdkdBatchJobDefinitionRefExample', {
  description: 'cdkd Batch job definition Ref integ probe (issue #7285)',
  env,
});
new BatchJobDefinitionRefConsumerStack(app, 'CdkdBatchJobDefinitionRefConsumerExample', producer, {
  description: 'cdkd Batch job definition Ref integ probe: an importer of the Ref (issue #7285)',
  env,
});
