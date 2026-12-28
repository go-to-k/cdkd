/**
 * go-to-k/cdkd#9549: CodePipeline stores an action's configuration values as text, so a pipeline
 * whose S3 source CDK renders with `PollForSourceChanges: false` reads back `"false"`. The check
 * right after an update, the unsettled convergence and drift share the verdict below.
 */
import { describe, expect, it } from 'vite-plus/test';

import { calculateResourceDrift } from '../../../src/analyzer/drift-calculator.js';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import {
  sentDesiredOf,
  sentValueComparator,
  sentValueUnheld,
} from '../../../src/deployment/unsettled-convergence.js';

const TYPE = 'AWS::CodePipeline::Pipeline';
const ROLE = 'arn:aws:iam::123456789012:role/Pipe-Source';

/** The template's stages, as the hunt's record holds them after the update. */
const sentStages = (poll: unknown = false, env = 'v2') => [
  {
    Name: 'Source',
    Actions: [
      {
        ActionTypeId: { Category: 'Source', Owner: 'AWS', Provider: 'S3', Version: '1' },
        Configuration: { S3Bucket: 'src-bucket', S3ObjectKey: 'src.zip', PollForSourceChanges: poll },
        Name: 'S3',
        OutputArtifacts: [{ Name: 'src' }],
        RoleArn: ROLE,
        RunOrder: 1,
      },
    ],
  },
  {
    Name: 'Build',
    Actions: [
      {
        ActionTypeId: { Category: 'Build', Owner: 'AWS', Provider: 'CodeBuild', Version: '1' },
        Configuration: {
          ProjectName: 'build-project',
          EnvironmentVariables: `[{"name":"HUNT","type":"PLAINTEXT","value":"${env}"}]`,
        },
        InputArtifacts: [{ Name: 'src' }],
        Name: 'Build',
        RoleArn: ROLE,
        RunOrder: 1,
      },
    ],
  },
];

/** What the Cloud Control read returned right after that update: text values, filled lists. */
const readStages = (poll = 'false', env = 'v2') =>
  sentStages(poll, env).map((stage) => ({
    Blockers: [],
    ...stage,
    Actions: stage.Actions.map((action) => ({
      InputArtifacts: [],
      OutputArtifacts: [],
      Commands: [],
      OutputVariables: [],
      ...action,
    })),
  }));

async function unheld(live: unknown, sent: unknown = sentStages()): Promise<boolean> {
  const desired = { Stages: sent };
  const cmp = await sentValueComparator(new CloudControlProvider(), TYPE, 'pipe', desired);
  return sentValueUnheld(cmp, 'Stages', desired, sentDesiredOf(cmp, desired), { Stages: live });
}

const drifts = (baseline: unknown, live: unknown, snapshot: boolean): number =>
  calculateResourceDrift(
    { Stages: baseline },
    { Stages: live },
    { resourceType: TYPE, declaredProperties: { Stages: sentStages() }, unionWalkObjects: snapshot }
  ).length;

describe('a pipeline update whose action configuration AWS reads back as text', () => {
  it('counts the sent stages as shown', async () => {
    expect(await unheld(readStages())).toBe(false);
  });

  it('stays unshown while AWS holds another value', async () => {
    expect(await unheld(readStages('true'))).toBe(true);
    expect(await unheld(readStages('false', 'v1'))).toBe(true);
    expect(await unheld(readStages('False'))).toBe(true);
  });

  it('reports no drift against the template, and still reports another value', () => {
    expect(drifts(sentStages(), readStages(), false)).toBe(0);
    expect(drifts(sentStages(), readStages('true'), false)).toBe(1);
  });

  it('keeps a snapshot in AWS spelling compared exactly', () => {
    expect(drifts(readStages(), readStages(), true)).toBe(0);
    expect(drifts(readStages(), readStages('true'), true)).toBe(1);
  });
});
