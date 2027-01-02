#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { RollbackParallelStack } from '../lib/rollback-parallel-stack.ts';

const app = new cdk.App();

new RollbackParallelStack(app, 'CdkdRollbackParallel', {
  description:
    'A rollback reverts resources that do not depend on each other at the same time (go-to-k/cdkd#9995)',
});
