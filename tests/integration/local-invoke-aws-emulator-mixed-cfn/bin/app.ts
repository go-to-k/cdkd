#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { LocalInvokeAwsEmulatorMixedCfnStack } from '../lib/local-invoke-aws-emulator-mixed-cfn-stack.ts';
import { LocalRunTaskMixedProfileStack } from '../lib/local-run-task-mixed-profile-stack.ts';
import { CrossStackTokenConsumer8409, CrossStackTokenProducer8409 } from '../lib/cross-stack-token-8409.ts';

const app = new cdk.App();

// verify.sh names each run's stack apart (CDKD_TEST_RUN_ID), so a run only
// ever deletes the stack it created.
const runId = process.env['CDKD_TEST_RUN_ID'];
new LocalInvokeAwsEmulatorMixedCfnStack(app, runId ? `CdkdLocalEmuMixedCfnFixture-${runId}` : 'CdkdLocalEmuMixedCfnFixture', {
  description: 'Fixture stack for cdkd local mixed mode across cdk and cdkd deploys (go-to-k/cdkd#8374)',
});
// Never deployed: `local run-task --profile` in mixed mode (go-to-k/cdkd#8420).
new LocalRunTaskMixedProfileStack(app, 'CdkdLocalEmuMixedRunTaskFixture');

// go-to-k/cdkd#8409's run-task arm (verify.sh step F), synthesized only when it
// runs: the other steps `cdk deploy` the stack above alone, and these two must
// never reach CloudFormation. CDKD_INTEG_8409_SIDE names the copy being
// deployed, so each side's secret holds its own value.
const side = process.env['CDKD_INTEG_8409_SIDE'];
if (process.env['CDKD_INTEG_8409'] === '1' && runId) {
  const exportName = `CdkdEmuMixed8409-${runId}-Token`;
  const plainExportName = `CdkdEmuMixed8409-${runId}-Plain`;
  new CrossStackTokenProducer8409(app, `CdkdEmuMixed8409Producer-${runId}`, {
    secretName: `cdkd-emu-mixed-8409-${runId}`,
    secretValue: `side-${side ?? 'unset'}-${runId}`,
    exportName,
    plainExportName,
    plainValue: `plain-8417-${runId}`,
  });
  // Deployed per side without the task; `local run-task` (no side) synthesizes it.
  new CrossStackTokenConsumer8409(app, `CdkdEmuMixed8409Consumer-${runId}`, {
    exportName,
    plainExportName,
    family: `cdkd-emu-mixed-8409-${runId}`,
    includeTask: !side,
  });
}
