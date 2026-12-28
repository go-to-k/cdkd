#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import {
  DriftCrossStackWritersConsStack,
  DriftCrossStackWritersProdStack,
  DriftCrossStackWritersQueueStack,
} from '../lib/drift-cross-stack-writers-stack.ts';

const app = new cdk.App();
const env = { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION };
const prod = new DriftCrossStackWritersProdStack(app, 'CdkdDriftCrossStackWritersProd', { env });
const queue = new DriftCrossStackWritersQueueStack(app, 'CdkdDriftCrossStackWritersQueue', { env });
new DriftCrossStackWritersConsStack(app, 'CdkdDriftCrossStackWritersCons', {
  env,
  sharedQueue: queue.queue,
  plainQueue: queue.plainQueue,
  role: prod.role,
  vpc: prod.vpc,
  appSg: prod.appSg,
});
