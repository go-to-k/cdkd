#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { ConsumerStack, ProducerStack } from '../lib/stacks.ts';

const app = new cdk.App();
const env = { region: process.env.CDK_DEFAULT_REGION ?? process.env.AWS_REGION ?? 'us-east-1' };
const updated = process.env.CDKD_TEST_UPDATE === 'true';
const fail = process.env.CDKD_TEST_FAIL === 'true';
const nested = process.env.CDKD_TEST_NESTED === 'true';

const producer = new ProducerStack(app, 'CdkdXsEarlyDelProd', { env, updated });
new ConsumerStack(app, 'CdkdXsEarlyDelCons', { env, alias: producer.alias, fail, nested });
