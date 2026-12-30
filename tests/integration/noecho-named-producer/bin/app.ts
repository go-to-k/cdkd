#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import {
  NoEchoMiddleStack,
  NoEchoNamedConsumerStack,
  NoEchoNamedProducerStack,
  NoEchoOutputOnlyStack,
} from '../lib/noecho-named-producer-stack.ts';

const app = new cdk.App();
const env = {
  account: process.env.CDK_DEFAULT_ACCOUNT,
  region: process.env.CDK_DEFAULT_REGION,
};

const producer = new NoEchoNamedProducerStack(app, 'CdkdNoEchoNamedProducerExample', {
  description: 'cdkd: an SNS topic named from a NoEcho parameter, read by ARN (go-to-k/cdkd#4849)',
  env,
});

const outputOnly = new NoEchoOutputOnlyStack(app, 'CdkdNoEchoNamedProducerOutputOnly', {
  description: 'cdkd: only an output reads the NoEcho parameter (go-to-k/cdkd#9752)',
  env,
});

const middle = new NoEchoMiddleStack(app, 'CdkdNoEchoNamedProducerMiddle', {
  description: 'cdkd: an output puts text around another stack\'s NoEcho value (go-to-k/cdkd#9757)',
  env,
  producerName: outputOnly.stackName,
});
middle.addDependency(outputOnly);

const consumer = new NoEchoNamedConsumerStack(app, 'CdkdNoEchoNamedProducerConsumer', {
  description: "cdkd: imports the NoEcho-named topic's exported ARN (go-to-k/cdkd#4849)",
  env,
  producerName: outputOnly.stackName,
  middleName: middle.stackName,
});
// `Fn.importValue` is a synth-time token and carries no stack dependency.
consumer.addDependency(producer);
if (process.env['CDKD_TEST_NOECHO_READER']) consumer.addDependency(middle);
