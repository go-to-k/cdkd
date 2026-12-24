#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { ConsumerStack, ProducerStack } from '../lib/stacks.ts';

const app = new cdk.App();
const env = { region: process.env.CDK_DEFAULT_REGION ?? process.env.AWS_REGION ?? 'us-east-1' };

new ProducerStack(app, 'CdkdStateDestroyOrderProd', { env });
// Imports by name, so neither stack carries a manifest dependency: the order comes from state alone.
new ConsumerStack(app, 'CdkdStateDestroyOrderCons', { env });
