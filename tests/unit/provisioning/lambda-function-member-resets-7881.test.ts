/**
 * go-to-k/cdkd#7881: `UpdateFunctionConfiguration` MERGES some structs, so a
 * member the template drops from a kept struct stays live unless `update()`
 * sends the value CloudFormation leaves (`member-resets.ts`).
 *
 * The population is every OPTIONAL member, at any depth, of every struct
 * `update()` sends through that call, read from the CloudFormation schema
 * fixture. Each one is classified below from a CloudFormation measurement, so
 * a member the schema adds fails here until it is measured and placed.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { UpdateFunctionConfigurationCommand } from '@aws-sdk/client-lambda';

const mockSend = vi.fn();

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    lambda: { send: mockSend, config: { region: () => Promise.resolve('us-east-1') } },
    ec2: { send: vi.fn() },
  }),
}));

vi.mock('../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn(function (this: unknown) {
      return this;
    }),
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

import { LambdaFunctionProvider } from '../../../src/provisioning/providers/lambda-function-provider.js';
import {
  UPDATE_CONFIGURATION_FIELDS,
  UPDATE_CONFIGURATION_MEMBER_RESETS,
  withMemberResets,
} from '../../../src/provisioning/providers/lambda-function/member-resets.js';
import { loadSchemaFixture } from './_property-coverage-utils.js';

type Verdict =
  /** API keeps the omitted member, CloudFormation resets it: `update()` sends the reset. */
  | { kind: 'reset'; evidence: string }
  /** Omitting the member already ends where CloudFormation ends (whole-struct replace, or both keep). */
  | { kind: 'matches'; evidence: string }
  /** cdkd differs from CloudFormation on purpose. */
  | { kind: 'deviation'; evidence: string }
  | { kind: 'unmeasured' };

/** Member path (struct path + member, list elements unmarked) → its verdict. */
const MEMBER_VERDICTS: Record<string, Verdict> = {
  // CloudFormation keeps the variables for `Environment: {}`; cdkd clears them (#1158).
  'Environment.Variables': { kind: 'deviation', evidence: '#1158' },
  'TracingConfig.Mode': { kind: 'matches', evidence: '#7683' },
  'VpcConfig.Ipv6AllowedForDualStack': { kind: 'matches', evidence: '#7683 batch 7' },
  'VpcConfig.SecurityGroupIds': { kind: 'unmeasured' },
  'VpcConfig.SubnetIds': { kind: 'unmeasured' },
  'DeadLetterConfig.TargetArn': { kind: 'matches', evidence: '#7683' },
  'FileSystemConfigs.S3FilesConfig': { kind: 'matches', evidence: '#7683 batch 7' },
  'FileSystemConfigs.S3FilesConfig.DirectS3Read': { kind: 'matches', evidence: '#7683 batch 7' },
  // Replaced whole by the API (#1225).
  'ImageConfig.Command': { kind: 'matches', evidence: '#1225' },
  'ImageConfig.EntryPoint': { kind: 'matches', evidence: '#1225' },
  'ImageConfig.WorkingDirectory': { kind: 'matches', evidence: '#1225' },
  'LoggingConfig.ApplicationLogLevel': { kind: 'matches', evidence: '#7683' },
  'LoggingConfig.LogFormat': { kind: 'matches', evidence: '#7683' },
  'LoggingConfig.LogGroup': { kind: 'matches', evidence: '#7683' },
  'LoggingConfig.SystemLogLevel': { kind: 'matches', evidence: '#7683' },
  'DurableConfig.RetentionPeriodInDays': { kind: 'reset', evidence: '#7881' },
  'DurableConfig.KMSKeyArn': { kind: 'reset', evidence: '#7881' },
  'CapacityProviderConfig.LambdaManagedInstancesCapacityProviderConfig.ExecutionEnvironmentMemoryGiBPerVCpu':
    { kind: 'reset', evidence: '#5637' },
  'CapacityProviderConfig.LambdaManagedInstancesCapacityProviderConfig.PerExecutionEnvironmentMaxConcurrency':
    { kind: 'matches', evidence: '#5637' },
};

/** Exactly the `unmeasured` verdicts above; only ever lowered. */
const MAX_UNMEASURED_MEMBERS = 2;

const TYPE = 'AWS::Lambda::Function';

interface LambdaFixture {
  nestedPropertyPaths: Record<string, string[]>;
  nestedRequired: Record<string, string[]>;
}

/** Every optional member path of a struct `update()` sends through UpdateFunctionConfiguration. */
function optionalMemberPaths(): string[] {
  const fixture = loadSchemaFixture(TYPE) as unknown as LambdaFixture;
  const paths: string[] = [];
  for (const [top, members] of Object.entries(fixture.nestedPropertyPaths)) {
    if (!UPDATE_CONFIGURATION_FIELDS.includes(top)) continue;
    for (const member of members) {
      const full = `${top}.${member}`;
      const cut = full.lastIndexOf('.');
      const parent = full.slice(0, cut);
      const leaf = full.slice(cut + 1);
      if (fixture.nestedRequired[parent]?.includes(leaf)) continue;
      paths.push(full);
    }
  }
  return paths.sort();
}

/** The member paths `UPDATE_CONFIGURATION_MEMBER_RESETS` fills, with their values. */
function resetEntries(): Array<[string, unknown]> {
  return Object.entries(UPDATE_CONFIGURATION_MEMBER_RESETS).flatMap(([struct, members]) =>
    Object.entries(members).map(([member, value]): [string, unknown] => [
      `${struct}.${member}`,
      value,
    ])
  );
}

/** `{a: {b: leafValue}}` for the path `a.b`. */
function nest(path: string[], leafValue: unknown): Record<string, unknown> {
  const [head, ...rest] = path as [string, ...string[]];
  return { [head]: rest.length === 0 ? leafValue : nest(rest, leafValue) };
}

function readPath(value: unknown, path: string[]): unknown {
  return path.reduce<unknown>(
    (v, key) => (v !== null && typeof v === 'object' ? (v as Record<string, unknown>)[key] : undefined),
    value
  );
}

describe('Lambda Function struct member removals (go-to-k/cdkd#7881)', () => {
  it('reads a non-empty population from the schema fixture', () => {
    // A floor, so a fixture reshape cannot empty the walk into a pass.
    expect(optionalMemberPaths().length).toBeGreaterThanOrEqual(19);
    expect(optionalMemberPaths()).toContain('DurableConfig.RetentionPeriodInDays');
  });

  it('classifies every optional member, and no member the schema lacks', () => {
    expect(Object.keys(MEMBER_VERDICTS).sort()).toEqual(optionalMemberPaths());
  });

  it('sends a reset for exactly the members CloudFormation resets and the API keeps', () => {
    const resets = Object.entries(MEMBER_VERDICTS)
      .filter(([, v]) => v.kind === 'reset')
      .map(([path]) => path)
      .sort();
    expect(resetEntries().map(([path]) => path).sort()).toEqual(resets);
  });

  it(`holds exactly ${MAX_UNMEASURED_MEMBERS} unmeasured members`, () => {
    const unmeasured = Object.values(MEMBER_VERDICTS).filter((v) => v.kind === 'unmeasured');
    expect(unmeasured).toHaveLength(MAX_UNMEASURED_MEMBERS);
  });

  describe('withMemberResets', () => {
    for (const [path, value] of resetEntries()) {
      const [top, ...rest] = path.split('.') as [string, ...string[]];
      const structPath = rest.slice(0, -1);
      const member = rest[rest.length - 1]!;

      it(`fills an omitted ${path} with ${JSON.stringify(value)}`, () => {
        const input = structPath.length === 0 ? {} : nest(structPath, {});
        const out = withMemberResets(top, input);
        expect(readPath(out, [...structPath, member])).toEqual(value);
        // Never mutates the template's value.
        expect(readPath(input, [...structPath, member])).toBeUndefined();
      });

      it(`keeps a declared ${path}`, () => {
        const declared = 'declared-value';
        const input = nest([...structPath, member], declared);
        expect(readPath(withMemberResets(top, input), [...structPath, member])).toBe(declared);
      });

      it(`fills a null ${path} too`, () => {
        const input = nest([...structPath, member], null);
        expect(readPath(withMemberResets(top, input), [...structPath, member])).toEqual(value);
      });

      // go-to-k/cdkd#7885: on a readback-built bag, a member the readback
      // lacks is missing from both sides whatever the template declares.
      it(`on a readback bag, leaves ${path} out where the readback lacks it`, () => {
        const input = structPath.length === 0 ? {} : nest(structPath, {});
        const previous = { [top]: input };
        const out = withMemberResets(top, input, { previous: previous[top] });
        expect(readPath(out, [...structPath, member])).toBeUndefined();
      });

      it(`on a readback bag, resets ${path} where the readback holds it`, () => {
        const input = structPath.length === 0 ? {} : nest(structPath, {});
        const previous = nest([...structPath, member], 'live-value');
        const out = withMemberResets(top, input, { previous });
        expect(readPath(out, [...structPath, member])).toEqual(value);
      });

      it(`leaves an absent ${top} absent`, () => {
        expect(withMemberResets(top, undefined)).toBeUndefined();
        // An unresolved value is never reshaped.
        expect(withMemberResets(top, 'unresolved-token')).toBe('unresolved-token');
      });
    }
  });

  describe('update() on a kept DurableConfig', () => {
    let provider: LambdaFunctionProvider;
    const BASE = {
      FunctionName: 'fn',
      Code: { S3Bucket: 'b', S3Key: 'k' },
      Role: 'arn:aws:iam::123456789012:role/exec',
      Runtime: 'nodejs22.x',
      Handler: 'index.handler',
    };
    const DECLARED: Record<string, unknown> = {
      RetentionPeriodInDays: 7,
      KMSKeyArn: 'arn:aws:kms:us-east-1:123456789012:key/k',
    };

    beforeEach(() => {
      vi.clearAllMocks();
      provider = new LambdaFunctionProvider();
      mockSend.mockResolvedValue({
        Configuration: {
          FunctionArn: 'arn:fn',
          FunctionName: 'fn',
          State: 'Active',
          LastUpdateStatus: 'Successful',
        },
      });
    });

    const sentDurableConfig = (): unknown =>
      mockSend.mock.calls
        .map((c) => c[0])
        .filter((c) => c instanceof UpdateFunctionConfigurationCommand)
        .map((c: UpdateFunctionConfigurationCommand) => c.input.DurableConfig)[0];

    // Generated over the reset table, so a DurableConfig member added there is
    // driven through update() too.
    for (const [member, reset] of Object.entries(UPDATE_CONFIGURATION_MEMBER_RESETS['DurableConfig']!)) {
      it(`sends ${member} as ${JSON.stringify(reset)} when the template removes it`, async () => {
        const previous = { ExecutionTimeout: 3600, ...DECLARED };
        const desired: Record<string, unknown> = { ...previous };
        delete desired[member];

        await provider.update(
          'Fn',
          'fn',
          'AWS::Lambda::Function',
          { ...BASE, DurableConfig: desired },
          { ...BASE, DurableConfig: previous }
        );

        expect(sentDurableConfig()).toEqual({ ...desired, [member]: reset });
      });
    }

    // go-to-k/cdkd#7885: `drift --revert` builds both sides on the readback,
    // which never reads KMSKeyArn; a Timeout revert must not strip the key.
    for (const [member, reset] of Object.entries(UPDATE_CONFIGURATION_MEMBER_RESETS['DurableConfig']!)) {
      it(`on drift --revert, sends no ${member} the readback lacks`, async () => {
        const readback = { ExecutionTimeout: 3600, ...DECLARED };
        delete (readback as Record<string, unknown>)[member];

        await provider.update(
          'Fn',
          'fn',
          'AWS::Lambda::Function',
          { ...BASE, Timeout: 3, DurableConfig: readback },
          { ...BASE, Timeout: 30, DurableConfig: readback },
          { desiredFromAwsReadback: true }
        );

        expect(sentDurableConfig()).toEqual(readback);
      });

      it(`on drift --revert, sends ${member} as ${JSON.stringify(reset)} where the readback holds it`, async () => {
        const readback = { ExecutionTimeout: 3600, ...DECLARED };
        const desired: Record<string, unknown> = { ...readback };
        delete desired[member];

        await provider.update(
          'Fn',
          'fn',
          'AWS::Lambda::Function',
          { ...BASE, DurableConfig: desired },
          { ...BASE, DurableConfig: readback },
          { desiredFromAwsReadback: true }
        );

        expect(sentDurableConfig()).toEqual({ ...desired, [member]: reset });
      });
    }

    it('sends the declared members unchanged', async () => {
      await provider.update(
        'Fn',
        'fn',
        'AWS::Lambda::Function',
        { ...BASE, DurableConfig: { ExecutionTimeout: 7200, ...DECLARED } },
        { ...BASE, DurableConfig: { ExecutionTimeout: 3600, ...DECLARED } }
      );

      expect(sentDurableConfig()).toEqual({ ExecutionTimeout: 7200, ...DECLARED });
    });
  });
});
