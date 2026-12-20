#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { CcCapacityReservationEndDateStack } from '../lib/cc-capacity-reservation-end-date-stack.ts';

const app = new cdk.App();
const base = 'CdkdCcCapacityReservationEndDateExample';
const runId = process.env.CDKD_INTEG_RUN_ID;
new CcCapacityReservationEndDateStack(app, runId ? `${base}-${runId}` : base, {
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION },
});
