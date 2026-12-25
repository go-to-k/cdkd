#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { RollbackLeftoverSettingsStack } from '../lib/rollback-leftover-settings-stack.ts';

const app = new cdk.App();

new RollbackLeftoverSettingsStack(app, 'CdkdRollbackLeftoverSettings', {
  description: 'A rollback puts back, or reports, what only the failed deploy declared (go-to-k/cdkd#9067, #9141, #9143)',
});
