#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { NestedStackManyStack } from '../lib/nested-stack-many-stack.ts';

const app = new cdk.App();

new NestedStackManyStack(app, 'CdkdNestedStackMany', {
  description:
    'The rollback journals of many nested stacks are cleared at the same time (go-to-k/cdkd#10038)',
});
