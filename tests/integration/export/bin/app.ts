#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { ExportStack } from '../lib/export-stack.ts';
import { NoPhase2Stack } from '../lib/no-phase2-stack.ts';
import { InterruptStack } from '../lib/interrupt-stack.ts';

const app = new cdk.App();

new ExportStack(app, 'CdkdExportExample', {
  description:
    'Real-AWS integ test for `cdkd export` (cdkd → CloudFormation IMPORT changeset).',
  // go-to-k/cdkd#6887: a stack tag the exported CloudFormation stack must get.
  tags: { 'cdkd-integ-stack-tag': 'export-6887' },
});

// go-to-k/cdkd#7436: nothing for phase 2 to create; verify.sh's default
// variant exports it after the main stack and asserts its outputs.
new NoPhase2Stack(app, 'CdkdExportNoPhase2', {
  description: 'Real-AWS integ test for `cdkd export` of a stack without phase-2 resources.',
});

// go-to-k/cdkd#7451: verify.sh's default variant interrupts its export right
// after the inline policy's pre-delete, and asserts the policy is back.
new InterruptStack(app, 'CdkdExportInterrupt', {
  description: 'Real-AWS integ test for an interrupted `cdkd export`.',
});
