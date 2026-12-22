#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { ExportStack } from '../lib/export-stack.ts';
import { NoPhase2Stack } from '../lib/no-phase2-stack.ts';
import { InterruptStack } from '../lib/interrupt-stack.ts';

const app = new cdk.App();

new ExportStack(app, 'CdkdExportExample', {
  description:
    'Real-AWS integ test for `cdkd export` (cdkd → CloudFormation IMPORT changeset).',
  tags: { 'cdkd-integ-stack-tag': 'export-6887' },
});

new NoPhase2Stack(app, 'CdkdExportNoPhase2', {
  description: 'Real-AWS integ test for `cdkd export` of a stack without phase-2 resources.',
});

new InterruptStack(app, 'CdkdExportInterrupt', {
  description: 'Real-AWS integ test for an interrupted `cdkd export`.',
});
