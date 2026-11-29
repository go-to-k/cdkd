import { describe, it, expect, vi } from 'vite-plus/test';

/**
 * go-to-k/cdkd#7285: a Batch job definition's `Ref` is its revision ARN, which
 * an in-place update moves (a new revision). A `Ref` reader is promoted so the
 * engine re-resolves it after the update, and an export of the `Ref` is judged
 * against the value the update recorded. A `Ref` of any other type keeps its
 * value across an in-place update and stays NO_CHANGE.
 *
 * DescribeType is refused, so create-only paths come from the committed
 * snapshot as in an offline deploy; no AWS call is made.
 */
const mockCloudFormationSend = vi.fn(() =>
  Promise.reject(
    Object.assign(new Error('not authorized to perform: cloudformation:DescribeType'), {
      name: 'AccessDeniedException',
      $metadata: { httpStatusCode: 403, requestId: 'test-request-id' },
    })
  )
);

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudFormation: { send: mockCloudFormationSend },
  }),
}));

import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import {
  findAffectedExports,
  findChangedDeferredExports,
} from '../../../src/deployment/export-change-guard.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceChange, StackState } from '../../../src/types/state.js';
import { STATE_SCHEMA_VERSION_CURRENT } from '../../../src/types/state.js';

const JD_ARN = 'arn:aws:batch:us-east-1:123456789012:job-definition/hunt-jd:3';
const QUEUE_URL = 'https://sqs.us-east-1.amazonaws.com/123456789012/hunt-q';

interface Upstream {
  readonly type: string;
  readonly physicalId: string;
  /** What `Ref` resolves to from the record. */
  readonly ref: string;
  readonly before: Record<string, unknown>;
  readonly after: Record<string, unknown>;
}

const JOB_DEFINITION: Upstream = {
  type: 'AWS::Batch::JobDefinition',
  physicalId: 'hunt-jd',
  ref: JD_ARN,
  before: { Type: 'container', ContainerProperties: { Command: ['echo', 'hi'] } },
  after: { Type: 'container', ContainerProperties: { Command: ['echo', 'v2'] } },
};

const QUEUE: Upstream = {
  type: 'AWS::SQS::Queue',
  physicalId: QUEUE_URL,
  ref: QUEUE_URL,
  before: { VisibilityTimeout: 30 },
  after: { VisibilityTimeout: 60 },
};

/** The upstream edited in place, read by `Ref` from an IAM policy. */
async function diffRefReader(up: Upstream): Promise<Map<string, ResourceChange>> {
  const document = (resource: unknown) => ({
    Version: '2012-10-17',
    Statement: [{ Effect: 'Allow', Action: 'batch:SubmitJob', Resource: resource }],
  });
  const state: StackState = {
    version: 1,
    stackName: 'TestStack',
    resources: {
      Up: {
        physicalId: up.physicalId,
        resourceType: up.type,
        properties: up.before,
        attributes: {},
      },
      Reader: {
        physicalId: 'reader',
        resourceType: 'AWS::IAM::Policy',
        properties: { PolicyName: 'p', PolicyDocument: document(up.ref), Roles: ['r'] },
        attributes: {},
      },
    },
    outputs: {},
    lastModified: 0,
  };
  const template: CloudFormationTemplate = {
    Resources: {
      Up: { Type: up.type, Properties: up.after },
      Reader: {
        Type: 'AWS::IAM::Policy',
        Properties: { PolicyName: 'p', PolicyDocument: document({ Ref: 'Up' }), Roles: ['r'] },
      },
    },
  };
  const resolve = async (value: unknown): Promise<unknown> => {
    if (value === null || typeof value !== 'object') return value;
    if (Array.isArray(value)) return Promise.all(value.map((item) => resolve(item)));
    const obj = value as Record<string, unknown>;
    if (Object.keys(obj).length === 1 && obj['Ref'] === 'Up') return up.ref;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) out[k] = await resolve(v);
    return out;
  };
  return new DiffCalculator().calculateDiff(state, template, resolve);
}

describe('a Ref reader of an in-place update (go-to-k/cdkd#7285)', () => {
  it('promotes a reader of a job definition, whose revision ARN the update moves', async () => {
    const changes = await diffRefReader(JOB_DEFINITION);
    const up = changes.get('Up');
    expect(up?.changeType).toBe('UPDATE');
    // Vacuity guard: a REPLACED upstream promotes every reader on its own.
    expect(up?.propertyChanges?.some((pc) => pc.requiresReplacement === true)).toBe(false);
    const reader = changes.get('Reader');
    expect(reader?.changeType).toBe('UPDATE');
    expect(reader?.propertyChanges?.some((pc) => pc.inPlacePropagated === true)).toBe(true);
  });

  it("leaves a reader of a queue alone: its Ref is the URL the update keeps", async () => {
    const changes = await diffRefReader(QUEUE);
    expect(changes.get('Up')?.changeType).toBe('UPDATE');
    expect(changes.get('Reader')?.changeType).toBe('NO_CHANGE');
  });
});

describe('an export of a Ref an in-place update moves (go-to-k/cdkd#7285)', () => {
  const EXPORT = 'Producer:ExportsOutputRefUp';
  const run = (up: Upstream) =>
    findAffectedExports({
      template: {
        Resources: { Up: { Type: up.type, Properties: up.after } },
        Outputs: {
          ExportsOutputRefUp: { Value: { Ref: 'Up' }, Export: { Name: EXPORT } },
        },
      },
      conditions: {},
      changes: new Map([
        [
          'Up',
          {
            logicalId: 'Up',
            resourceType: up.type,
            changeType: 'UPDATE',
            propertyChanges: [
              {
                path: Object.keys(up.after)[Object.keys(up.after).length - 1]!,
                oldValue: 'old-value',
                newValue: 'new-value',
                requiresReplacement: false,
              },
            ],
          },
        ],
      ]),
      currentState: {
        version: STATE_SCHEMA_VERSION_CURRENT,
        outputs: { ExportsOutputRefUp: up.ref, [EXPORT]: up.ref },
        exportNames: [EXPORT],
      } as unknown as StackState,
      resolve: () => Promise.resolve(up.ref),
      replaces: () => false,
    });

  it('defers a job definition export to the value the update records', async () => {
    expect(await run(JOB_DEFINITION)).toEqual([
      { exportName: EXPORT, reason: 'deferred', value: { Ref: 'Up' } },
    ]);
  });

  it("leaves a queue's Ref export unchanged", async () => {
    expect(await run(QUEUE)).toEqual([]);
  });
});

describe('an export published before Ref served the ARN (go-to-k/cdkd#7285)', () => {
  const EXPORT = 'Producer:ExportsOutputRefJd';
  const run = (published: string, change?: 'UPDATE', desired: string = JD_ARN) =>
    findAffectedExports({
      template: {
        Resources: { Jd: { Type: JOB_DEFINITION.type, Properties: JOB_DEFINITION.after } },
        Outputs: { ExportsOutputRefJd: { Value: { Ref: 'Jd' }, Export: { Name: EXPORT } } },
      },
      conditions: {},
      changes: new Map(
        change === undefined
          ? []
          : [
              [
                'Jd',
                {
                  logicalId: 'Jd',
                  resourceType: JOB_DEFINITION.type,
                  changeType: change,
                  propertyChanges: [
                    { path: 'ContainerProperties', oldValue: 'a', newValue: 'b', requiresReplacement: false },
                  ],
                },
              ],
            ]
      ),
      currentState: {
        version: STATE_SCHEMA_VERSION_CURRENT,
        outputs: { ExportsOutputRefJd: published, [EXPORT]: published },
        exportNames: [EXPORT],
        resources: {
          Jd: {
            physicalId: JOB_DEFINITION.physicalId,
            resourceType: JOB_DEFINITION.type,
            properties: {},
            attributes: { JobDefinitionArn: JD_ARN },
          },
        },
      } as unknown as StackState,
      resolve: () => Promise.resolve(desired),
      replaces: () => false,
    });

  it('lets the name -> ARN respelling through when nothing changes', async () => {
    expect(await run(JOB_DEFINITION.physicalId)).toEqual([]);
  });

  it('defers it when the job definition is updated, so a new revision is judged after the update', async () => {
    const deferred = await run(JOB_DEFINITION.physicalId, 'UPDATE');
    expect(deferred).toEqual([
      {
        exportName: EXPORT,
        reason: 'deferred',
        value: { Ref: 'Jd' },
        respelledRefs: [[JD_ARN, JOB_DEFINITION.physicalId]],
      },
    ]);
    const outputs = { outputs: { [EXPORT]: JOB_DEFINITION.physicalId } };
    // An update that minted no revision (a tag edit) moved only the spelling...
    expect(
      await findChangedDeferredExports(deferred, outputs, () => Promise.resolve(JD_ARN))
    ).toEqual([]);
    // ...one that minted a new revision moved the value.
    const NEXT = JD_ARN.replace(/:3$/, ':4');
    expect(
      await findChangedDeferredExports(deferred, outputs, () => Promise.resolve(NEXT))
    ).toEqual([{ exportName: EXPORT, reason: 'changed' }]);
  });

  it('still refuses a value that moved for another reason', async () => {
    expect(await run('another-name')).toEqual([{ exportName: EXPORT, reason: 'changed' }]);
    expect(await run(JOB_DEFINITION.physicalId, undefined, `${JD_ARN}-x`)).toEqual([
      { exportName: EXPORT, reason: 'changed' },
    ]);
  });
});
