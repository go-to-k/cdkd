#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { RollbackInPlaceRevertOrderStack } from '../lib/rollback-inplace-revert-order-stack.ts';

const app = new cdk.App();

new RollbackInPlaceRevertOrderStack(app, 'CdkdRollbackInPlaceRevertOrder', {
  description:
    'A rollback reverts an in-place update after the in-place reverts it depends on (go-to-k/cdkd#7377)',
});
