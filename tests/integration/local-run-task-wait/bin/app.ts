#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { LocalRunTaskWaitStack } from '../lib/local-run-task-wait-stack.ts';

const app = new cdk.App();

new LocalRunTaskWaitStack(app, 'CdkdLocalRunTaskWaitFixture', {
  description: 'Fixture stack for the cdkd local run-task --detach health wait integ test',
});
