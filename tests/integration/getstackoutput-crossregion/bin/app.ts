#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import {
  GsoProducerStack,
  GsoConsumerStack,
  GsoConsumerPreStack,
  GsoConsumer4879Stack,
  GsoNested4887Stack,
  PRODUCER_STACK_NAME,
  PRODUCER_REGION,
  CONSUMER_REGION,
} from '../lib/getstackoutput-crossregion-stack.ts';

const app = new cdk.App();

new GsoProducerStack(app, PRODUCER_STACK_NAME, {
  description: 'cdkd cross-region Fn::GetStackOutput integ producer (us-west-2)',
  env: { region: PRODUCER_REGION },
});

new GsoConsumerStack(app, 'CdkdGsoConsumer', {
  description: 'cdkd cross-region Fn::GetStackOutput integ consumer (us-east-1)',
  env: { region: CONSUMER_REGION },
});

new GsoConsumerPreStack(app, 'CdkdGsoConsumerPre', {
  description: 'cdkd cross-region Fn::GetStackOutput integ consumer deployed before v12 (us-east-1)',
  env: { region: CONSUMER_REGION },
});

new GsoConsumer4879Stack(app, 'CdkdGsoConsumer4879', {
  description: 'cdkd cross-region Fn::GetStackOutput integ: IAM policy on a secret-named role (us-east-1)',
  env: { region: CONSUMER_REGION },
});

new GsoNested4887Stack(app, 'CdkdGsoNested4887', {
  description: 'cdkd cross-region Fn::GetStackOutput integ: nested IAM policy on a secret-named role (us-east-1)',
  env: { region: CONSUMER_REGION },
});
