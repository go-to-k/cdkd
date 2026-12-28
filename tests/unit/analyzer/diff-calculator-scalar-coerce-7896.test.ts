/**
 * go-to-k/cdkd#7896: the diff compares both sides in the schema's scalar
 * types, through the helper the deploy converts its resolved bag with. A
 * template spelling a scalar in the wrong JSON type compares equal to the
 * converted record a deploy wrote, and a record an older cdkd wrote as the
 * template spelled it compares equal to the template: neither plans an
 * update, nor a replacement on a create-only member.
 */
import { describe, it, expect, vi } from 'vite-plus/test';

// Create-only lookups fail closed to the registry rules (see diff-calculator.test.ts).
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudFormation: {
      send: vi.fn(() =>
        Promise.reject(
          Object.assign(new Error('not authorized to perform: cloudformation:DescribeType'), {
            name: 'AccessDeniedException',
            $metadata: { httpStatusCode: 403 },
          })
        )
      ),
    },
  }),
}));

import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { StackState } from '../../../src/types/state.js';

const ALARM = 'AWS::CloudWatch::Alarm';

const diff = async (
  recorded: Record<string, unknown>,
  desired: Record<string, unknown>,
  provisionedBy: 'sdk' | 'cc-api' = 'sdk',
  type = ALARM
) => {
  const state = {
    version: 1,
    stackName: 'S',
    resources: {
      A: { physicalId: 'a', resourceType: type, properties: recorded, attributes: {}, provisionedBy },
    },
    outputs: {},
    lastModified: 0,
  } as unknown as StackState;
  const template: CloudFormationTemplate = {
    Resources: { A: { Type: type, Properties: desired } },
  };
  return (await new DiffCalculator().calculateDiff(state, template)).get('A');
};

describe('diff converts both sides to the schema scalar types', () => {
  it('a mistyped template against the converted record it deployed: NO_CHANGE', async () => {
    const change = await diff(
      { AlarmName: 'n', EvaluationPeriods: 2, AlarmDescription: '123', Dimensions: [{ Value: '42' }] },
      { AlarmName: 'n', EvaluationPeriods: '2', AlarmDescription: 123, Dimensions: [{ Value: 42 }] }
    );
    expect(change?.changeType).toBe('NO_CHANGE');
  });

  it('a record written as the template spelled it, against that template: NO_CHANGE', async () => {
    const change = await diff(
      { AlarmName: 'n', EvaluationPeriods: '2', ActionsEnabled: 'true' },
      { AlarmName: 'n', EvaluationPeriods: '2', ActionsEnabled: 'true' }
    );
    expect(change?.changeType).toBe('NO_CHANGE');
  });

  it('a pre-fix record spelled as a string against the typed template: NO_CHANGE', async () => {
    const change = await diff(
      { AlarmName: 'n', EvaluationPeriods: '2', Threshold: '5.5' },
      { AlarmName: 'n', EvaluationPeriods: 2, Threshold: 5.5 }
    );
    expect(change?.changeType).toBe('NO_CHANGE');
  });

  it('a Cloud Control record (its own record-side arm) spelled as a string: NO_CHANGE', async () => {
    const change = await diff(
      { AlarmName: 'n', EvaluationPeriods: '2', ActionsEnabled: 'true' },
      { AlarmName: 'n', EvaluationPeriods: 2, ActionsEnabled: true },
      'cc-api'
    );
    expect(change?.changeType).toBe('NO_CHANGE');
  });

  it.each([
    ['AWS::Lambda::Function', 'sdk', (v: unknown) => ({ Environment: { Variables: { LEVEL: v } } })],
    ['AWS::Batch::JobQueue', 'cc-api', (v: unknown) => ({ Tags: { LEVEL: v } })],
  ] as const)(
    'a map value of %s (%s) an older cdkd recorded as a number or boolean: NO_CHANGE (#9604)',
    async (type, route, bag) => {
      for (const value of [5, true, 1.5]) {
        for (const [recorded, desired] of [
          [value, value],
          [String(value), value],
          [value, String(value)],
        ]) {
          expect((await diff(bag(recorded), bag(desired), route, type))?.changeType).toBe('NO_CHANGE');
        }
      }
      expect((await diff(bag(5), bag(6), route, type))?.changeType).toBe('UPDATE');
    }
  );

  it('a real value change still diffs', async () => {
    const change = await diff(
      { AlarmName: 'n', EvaluationPeriods: 2 },
      { AlarmName: 'n', EvaluationPeriods: '3' }
    );
    expect(change?.changeType).toBe('UPDATE');
    expect(change?.propertyChanges?.map((c) => c.path)).toEqual(['EvaluationPeriods']);
  });

  it('an unconvertible value is compared as written', async () => {
    expect((await diff({ EvaluationPeriods: 'abc' }, { EvaluationPeriods: 'abc' }))?.changeType).toBe(
      'NO_CHANGE'
    );
    expect((await diff({ EvaluationPeriods: 2 }, { EvaluationPeriods: 'abc' }))?.changeType).toBe(
      'UPDATE'
    );
  });
});

describe('the `cdkd diff` #2790 preview reads both sides converted', () => {
  it('labels a record holding 5 where the template asks "5" on a string member', async () => {
    const { findUnwrittenCreateOnlyRefusals } = await import(
      '../../../src/cli/commands/diff-recursive.js'
    );
    const TYPE = 'AWS::S3Tables::Table';
    const KEY = 'StorageClassConfiguration';
    const base = {
      TableBucketARN: 'arn:aws:s3tables:us-east-1:123456789012:bucket/b',
      Namespace: 'ns',
      TableName: 't',
      OpenTableFormat: 'ICEBERG',
    };
    const desired = { ...base, [KEY]: { StorageClass: '5' } };
    const reasons = await findUnwrittenCreateOnlyRefusals(
      new Map([
        [
          'T',
          {
            logicalId: 'T',
            changeType: 'UPDATE',
            resourceType: TYPE,
            desiredProperties: desired,
            propertyChanges: [
              { path: KEY, oldValue: undefined, newValue: desired[KEY], requiresReplacement: true },
            ],
          } as never,
        ],
      ]),
      {
        T: {
          physicalId: 'ns|t',
          resourceType: TYPE,
          properties: { ...base, [KEY]: { StorageClass: 5 } },
          attributes: {},
          dependencies: [],
          provisionedBy: 'sdk',
          acceptedCreateOnlyDrops: [KEY],
        } as never,
      }
    );
    expect(reasons).toHaveLength(1);
    expect(reasons[0]).toContain('CREATE_ONLY_DROP_NEEDS_REPLACEMENT');
  });
});

describe('the diff converts with the deploy\'s scope: secrets and Number parameter text', () => {
  const runDiff = async (
    recorded: Record<string, unknown>,
    desired: Record<string, unknown>,
    resolved: Record<string, unknown>,
    scalarConversion: Parameters<DiffCalculator['calculateDiff']>[15]
  ) => {
    const state = {
      version: 1,
      stackName: 'S',
      resources: { A: { physicalId: 'a', resourceType: ALARM, properties: recorded, attributes: {} } },
      outputs: {},
      lastModified: 0,
    } as unknown as StackState;
    const template: CloudFormationTemplate = {
      Parameters: { Code: { Type: 'Number' } },
      Resources: { A: { Type: ALARM, Properties: desired } },
    } as never;
    const resolveFn = async (value: unknown): Promise<unknown> =>
      typeof value === 'object' && value !== null && 'Ref' in value
        ? resolved[(value as { Ref: string }).Ref]
        : value;
    const args = new Array(15).fill(undefined) as unknown[];
    args[0] = state;
    args[1] = template;
    args[2] = resolveFn;
    return (
      await (new DiffCalculator().calculateDiff as (...a: unknown[]) => Promise<Map<string, unknown>>)(
        ...args,
        scalarConversion
      )
    ).get('A') as { changeType: string; propertyChanges?: Array<{ path: string; newValue: unknown }> };
  };

  it('a key a secret served compares as resolved, never converted (S1)', async () => {
    const secrets = new Map([['0042', '{{resolve:secretsmanager:db:SecretString:periods}}']]);
    const change = await runDiff(
      { AlarmName: 'n', EvaluationPeriods: '***' },
      { AlarmName: 'n', EvaluationPeriods: { Ref: 'Periods' } },
      { Periods: '0042' },
      { secretCorpora: [secrets] }
    );
    const pc = change.propertyChanges?.find((c) => c.path === 'EvaluationPeriods');
    expect(pc?.newValue).toBe('0042');
  });

  it('a Number parameter recorded as its text compares equal to the same Ref (C1)', async () => {
    const change = await runDiff(
      { AlarmName: 'n', AlarmDescription: '007' },
      { AlarmName: 'n', AlarmDescription: { Ref: 'Code' } },
      { Code: 7 },
      { parameterText: new Map([['Code', '007']]) }
    );
    expect(change.changeType).toBe('NO_CHANGE');
  });
});

describe('the record side skips the same secret-served keys', () => {
  it('a record still holding a secret plaintext (written before v11) compares as stored', async () => {
    // The desired side keeps the secret-served "0042" as resolved; a record an
    // older cdkd wrote holds the same plaintext. Converting only the record
    // (to 42) would plan an update over a value that never moved.
    const secrets = new Map([['0042', '{{resolve:secretsmanager:db:SecretString:periods}}']]);
    const state = {
      version: 1,
      stackName: 'S',
      resources: {
        A: {
          physicalId: 'a',
          resourceType: ALARM,
          properties: { AlarmName: 'n', EvaluationPeriods: '0042' },
          attributes: {},
        },
      },
      outputs: {},
      lastModified: 0,
    } as unknown as StackState;
    const template: CloudFormationTemplate = {
      Resources: { A: { Type: ALARM, Properties: { AlarmName: 'n', EvaluationPeriods: { Ref: 'P' } } } },
    } as never;
    const resolveFn = async (value: unknown): Promise<unknown> =>
      typeof value === 'object' && value !== null && 'Ref' in value ? '0042' : value;
    const args = new Array(15).fill(undefined) as unknown[];
    args[0] = state;
    args[1] = template;
    args[2] = resolveFn;
    const change = (
      await (new DiffCalculator().calculateDiff as (...a: unknown[]) => Promise<Map<string, unknown>>)(
        ...args,
        { secretCorpora: [secrets] }
      )
    ).get('A') as { changeType: string };
    expect(change.changeType).toBe('NO_CHANGE');
  });
});
