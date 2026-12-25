import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { PutParameterCommand } from '@aws-sdk/client-ssm';

const mockSend = vi.fn();

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    ssm: { send: mockSend, config: { region: () => Promise.resolve('us-east-1') } },
    // Explicit `sts` (issue 1824). `SSMParameterProvider.create` / `update` now
    // build the `Arn` attribute through `getAccountInfo`, which reads
    // `getAwsClients().sts` — so a mock omitting it made `stsClient.send` throw,
    // silently routing every create in this file through the FABRICATED-account
    // arm (a `logger.warn` per create, and no `Arn` recorded). Nothing here
    // asserts on the account, so the point is only to keep these suites on the
    // intended path rather than on an unrelated degraded one.
    sts: { send: () => Promise.resolve({ Account: '111122223333' }) },
  }),
}));

vi.mock('../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn(function (this: unknown) { return this; }),
  };
  return {
    getLogger: () => ({
      child: () => childLogger,
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    }),
  };
});

import {
  declaredEmptyProperties,
  declaredSetProperties,
} from '../../../src/cli/commands/drift/baseline-keys.js';
import { SSMParameterProvider } from '../../../src/provisioning/providers/ssm-parameter-provider.js';
import { RESOURCE_NOT_FOUND, type ResourceNotFound } from '../../../src/types/resource.js';
/** Narrow a `readCurrentState` result to its property bag; fails on `RESOURCE_NOT_FOUND`. */
function bagOf(
  r: Record<string, unknown> | ResourceNotFound | undefined
): Record<string, unknown> | undefined {
  expect(r).not.toBe(RESOURCE_NOT_FOUND);
  return r as Record<string, unknown> | undefined;
}

const PARAM_NAME = '/foo/bar';
const RESOURCE_TYPE = 'AWS::SSM::Parameter';

describe('SSMParameterProvider read-update round-trip', () => {
  let provider: SSMParameterProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    provider = new SSMParameterProvider();
  });

  it('truthy-gate fix: empty Description placeholder reaches PutParameter on round-trip', async () => {
    // Mechanical guard against the truthy-gate silent-fail mode:
    // readCurrentState emits `Description: ''` as the always-emit
    // placeholder. If update() truthy-gates on Description, the empty
    // string is silently dropped, the AWS-side description is never
    // cleared, and `cdkd drift --revert` reports `✓ reverted` while the
    // next drift run re-detects the same drift.
    //
    // After the fix (`!== undefined`), the empty string must reach
    // PutParameterCommand.input.Description.
    mockSend.mockResolvedValueOnce({}); // PutParameter response

    const observed = {
      Name: PARAM_NAME,
      Type: 'String',
      Value: 'bar',
      Description: '', // ← placeholder from readCurrentState minimum response
      AllowedPattern: '',
      Tags: [] as Array<{ Key: string; Value: string }>,
    };

    await provider.update('L', PARAM_NAME, RESOURCE_TYPE, observed, observed);

    const putCall = mockSend.mock.calls.find((c) => c[0] instanceof PutParameterCommand);
    expect(putCall).toBeDefined();
    const input = putCall![0].input as {
      Description?: string;
      AllowedPattern?: string;
    };
    expect(input.Description).toBe('');
    expect(input.AllowedPattern).toBe('');
  });

  it('round-trip on no-drift snapshot does not emit truthy-dropped fields', async () => {
    // Symmetric assertion: a populated observedProperties round-trip
    // must reach AWS with every user-controllable field — never silently
    // dropped by a stale truthy gate.
    mockSend.mockResolvedValueOnce({});

    const observed = {
      Name: PARAM_NAME,
      Type: 'String',
      Value: 'hello',
      Description: 'a description',
      AllowedPattern: '^[a-z]+$',
      Tier: 'Standard',
      DataType: 'text',
      Tags: [{ Key: 'team', Value: 'platform' }],
    };

    await provider.update('L', PARAM_NAME, RESOURCE_TYPE, observed, observed);

    const putCall = mockSend.mock.calls.find((c) => c[0] instanceof PutParameterCommand);
    expect(putCall).toBeDefined();
    const input = putCall![0].input as {
      Name?: string;
      Type?: string;
      Value?: string;
      Description?: string;
      AllowedPattern?: string;
      Tier?: string;
      DataType?: string;
      Overwrite?: boolean;
    };
    expect(input.Name).toBe(PARAM_NAME);
    expect(input.Type).toBe('String');
    expect(input.Value).toBe('hello');
    expect(input.Description).toBe('a description');
    expect(input.AllowedPattern).toBe('^[a-z]+$');
    expect(input.Tier).toBe('Standard');
    expect(input.DataType).toBe('text');
    expect(input.Overwrite).toBe(true);
  });

  it('Class 1: KeyId only valid for SecureString — readCurrentState does not emit it for String parameters', async () => {
    // KeyId is the SSM Parameter Class 1 discriminator field: it is
    // only valid when Type === 'SecureString'. Emitting it as a
    // placeholder on a String / StringList parameter would cause
    // `cdkd drift --revert` to push KeyId back to AWS and AWS rejects
    // ("KeyId is not allowed for parameters of type String").
    //
    // The current readCurrentState (correctly) omits KeyId entirely
    // for non-SecureString parameters. This test pins that behavior so
    // a future "always-emit" refactor can't silently regress it.
    const { GetParameterCommand, DescribeParametersCommand, ListTagsForResourceCommand } =
      await import('@aws-sdk/client-ssm');
    mockSend
      .mockResolvedValueOnce({
        Parameter: { Name: PARAM_NAME, Type: 'String', Value: 'bar' },
      })
      .mockResolvedValueOnce({ Parameters: [{ Name: PARAM_NAME }] })
      .mockResolvedValueOnce({ TagList: [] });

    const observed = bagOf(await provider.readCurrentState(PARAM_NAME, 'L', RESOURCE_TYPE));

    expect(mockSend.mock.calls[0]?.[0]).toBeInstanceOf(GetParameterCommand);
    expect(mockSend.mock.calls[1]?.[0]).toBeInstanceOf(DescribeParametersCommand);
    expect(mockSend.mock.calls[2]?.[0]).toBeInstanceOf(ListTagsForResourceCommand);

    // KeyId must NOT be in the snapshot for a String parameter.
    expect(observed).toBeDefined();
    expect(Object.keys(observed!)).not.toContain('KeyId');

    // Round-trip: pushing this snapshot back through update() must not
    // include KeyId in the PutParameter call.
    vi.clearAllMocks();
    mockSend.mockResolvedValueOnce({});
    await provider.update('L', PARAM_NAME, RESOURCE_TYPE, observed!, observed!);
    const putCall = mockSend.mock.calls.find((c) => c[0] instanceof PutParameterCommand);
    expect(putCall).toBeDefined();
    const input = putCall![0].input as Record<string, unknown>;
    expect(input).not.toHaveProperty('KeyId');
  });
});

// Issue #1134: the `aws:cdk:path` tag walk is removed. AWS rejects
// `aws:`-prefixed tag writes, so that tag never exists on a real resource and
// the walk could not match. import() now resolves only from an explicit
// `--resource` / `Properties.Name`; anything else returns null without a
// lookup.
describe('SSMParameterProvider import', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Drop once-queued responses leaked by earlier tests - clearAllMocks()
    // clears calls but NOT unconsumed mockResolvedValueOnce entries.
    mockSend.mockReset();
  });

  const importInput = () => ({
    logicalId: 'MyParameter',
    resourceType: RESOURCE_TYPE,
    stackName: 'MyStack',
    region: 'us-east-1',
    properties: {},
  });

  it('returns null without any AWS call when no explicit id is given', async () => {
    const provider = new SSMParameterProvider();
    const result = await provider.import(importInput());

    expect(result).toBeNull();
    expect(mockSend).not.toHaveBeenCalled();
  });
});

describe('the Policies a read-back bag carries reach PutParameter as a JSON string (go-to-k/cdkd#4847 integ)', () => {
  const expiration = {
    Type: 'Expiration',
    Version: '1.0',
    Attributes: { Timestamp: '2030-01-01T00:00:00.000Z' },
  };

  it.each([
    ['the no-policies placeholder []', [], undefined],
    ['a parsed policy list', [expiration], JSON.stringify([expiration])],
    ["a template's JSON string", JSON.stringify([expiration]), JSON.stringify([expiration])],
  ])('%s', async (_label, policies, expected) => {
    mockSend.mockResolvedValue({});
    const provider = new SSMParameterProvider();
    const observed = {
      Name: PARAM_NAME,
      Type: 'String',
      Value: 'bar',
      Description: '',
      AllowedPattern: '',
      Policies: policies,
    };
    await provider.update('P', PARAM_NAME, RESOURCE_TYPE, observed, { ...observed, Value: 'old' });
    const put = mockSend.mock.calls
      .map((c) => c[0] as unknown)
      .find((c): c is PutParameterCommand => c instanceof PutParameterCommand)!;
    // Every PutParameter scalar is a string (AWS refuses a list there).
    for (const key of ['Value', 'Description', 'AllowedPattern', 'Policies'] as const) {
      const v = put.input[key];
      expect(v === undefined || typeof v === 'string', key).toBe(true);
    }
    expect(put.input.Policies).toBe(expected);
  });
});

describe('a revert to no policies clears the live ones (go-to-k/cdkd#4884)', () => {
  const expiration = {
    Type: 'Expiration',
    Version: '1.0',
    Attributes: { Timestamp: '2030-01-01T00:00:00.000Z' },
  };
  const base = {
    Name: PARAM_NAME,
    Type: 'String',
    Value: 'bar',
    Description: '',
    AllowedPattern: '',
  };

  /** drift --revert's evidence that the template declares no policy (absent or empty). */
  const DECLARED_NONE: ReadonlySet<string> = new Set(['Value']);

  async function sentPolicies(
    desired: Record<string, unknown>,
    previous: Record<string, unknown>,
    desiredFromAwsReadback: boolean | undefined,
    // `null`: no declaredSetProperties at all (an explicit undefined takes the default).
    declaredSet: ReadonlySet<string> | null = DECLARED_NONE
  ): Promise<string | undefined> {
    mockSend.mockResolvedValue({});
    const provider = new SSMParameterProvider();
    await provider.update(
      'P',
      PARAM_NAME,
      RESOURCE_TYPE,
      desired,
      previous,
      desiredFromAwsReadback === undefined
        ? undefined
        : {
            desiredFromAwsReadback,
            ...(declaredSet !== null && { declaredSetProperties: declaredSet }),
          }
    );
    const put = mockSend.mock.calls
      .map((c) => c[0] as unknown)
      .find((c): c is PutParameterCommand => c instanceof PutParameterCommand)!;
    return put.input.Policies;
  }

  it('drift --revert: an empty baseline against a live policy sends the documented empty policy [{}]', async () => {
    // AWS keeps a parameter's policies until it is sent new ones or an empty
    // one; omitting `Policies` (what the placeholder used to become) kept the
    // out-of-band policy while the revert reported success.
    expect(
      await sentPolicies({ ...base, Policies: [] }, { ...base, Policies: [expiration] }, true)
    ).toBe('[{}]');
  });

  it.each([undefined, [], '[]', ''])(
    'drift --revert: a template holding Policies %j clears a live policy (#9286)',
    async (Policies) => {
      const template = { ...base, ...(Policies !== undefined && { Policies }) };
      mockSend.mockResolvedValue({});
      await new SSMParameterProvider().update(
        'P',
        PARAM_NAME,
        RESOURCE_TYPE,
        { ...base, Policies: [] },
        { ...base, Policies: [expiration] },
        {
          desiredFromAwsReadback: true,
          declaredSetProperties: declaredSetProperties(template),
          declaredEmptyProperties: declaredEmptyProperties(template),
        }
      );
      const put = mockSend.mock.calls
        .map((c) => c[0] as unknown)
        .find((c): c is PutParameterCommand => c instanceof PutParameterCommand)!;
      expect(put.input.Policies).toBe('[{}]');
    }
  );

  it.each([
    // The baseline's `[]` can be an old capture's placeholder for a failed
    // DescribeParameters: never delete a policy the template declares.
    ['declares Policies', new Set<string>(['Value', 'Policies'])],
    ['is not passed', null],
  ])('drift --revert: a template that %s keeps the live policy', async (_l, declared) => {
    expect(
      await sentPolicies({ ...base, Policies: [] }, { ...base, Policies: [expiration] }, true, declared)
    ).toBe(undefined);
  });

  it.each([
    ['the readback placeholder []', []],
    ["a template's empty JSON string", '[]'],
    ['no Policies key', undefined],
  ])(
    'drift --revert: an empty baseline against %s sends no Policies (nothing to clear)',
    async (_label, live) => {
      // Sending the empty policy where there is nothing to clear is not free:
      // a parameter policy is an Advanced-tier feature.
      expect(await sentPolicies({ ...base, Policies: [] }, { ...base, Policies: live }, true)).toBe(
        undefined
      );
    }
  );

  it('drift --revert: a recorded policy is sent as itself, not cleared', async () => {
    expect(
      await sentPolicies(
        { ...base, Policies: [expiration] },
        { ...base, Policies: [expiration, { ...expiration, Type: 'NoChangeNotification' }] },
        true
      )
    ).toBe(JSON.stringify([expiration]));
  });

  it.each([
    ['no context', undefined],
    ['desiredFromAwsReadback false', false],
  ])(
    'deploy (%s): a template without Policies leaves a policy in place, as CloudFormation does',
    async (_label, flag) => {
      // CloudFormation's AWS::SSM::Parameter update passes the model's Policies
      // through, null when the template has none, so PutParameter keeps them.
      expect(
        await sentPolicies({ ...base }, { ...base, Policies: JSON.stringify([expiration]) }, flag)
      ).toBe(undefined);
      expect(
        await sentPolicies({ ...base, Policies: [] }, { ...base, Policies: [expiration] }, flag)
      ).toBe(undefined);
    }
  );
});
