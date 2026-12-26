#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import {
  MovedSecretConsumerStack,
  MovedSecretProducerStack,
  SecretSplitPieceStack,
} from '../lib/secret-split-piece-stack.ts';

const app = new cdk.App();

const env = {
  account: process.env.CDK_DEFAULT_ACCOUNT,
  region: process.env.CDK_DEFAULT_REGION,
};

new SecretSplitPieceStack(app, 'CdkdSecretSplitPieceExample', {
  description: 'cdkd fixture: a whole secret reference changed to its first piece',
  env,
});

const producer = new MovedSecretProducerStack(app, 'CdkdSecretSplitPieceProducer', {
  description: 'cdkd fixture: outputs built from a secret that is rotated',
  env,
});
new MovedSecretConsumerStack(app, 'CdkdSecretSplitPieceConsumer', {
  description: 'cdkd fixture: readers of those outputs that nobody edits',
  producer: producer.stackName,
  env,
}).addDependency(producer);
