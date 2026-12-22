import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

import {
  IntrinsicFunctionResolver,
  resetAccountInfoCache,
  type ResolverContext,
} from '../../../src/deployment/intrinsic-function-resolver.js';
import { resolveDynamicReferences } from '../../../src/deployment/intrinsic-resolver/dynamic-refs.js';
import { refuseUnservedAttribute } from '../../../src/deployment/intrinsic-resolver/getatt-refusals.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';

vi.mock('../../../src/utils/logger.js', () => {
  const fns = {
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => fns,
  };
  return { getLogger: () => fns };
});

const stsState: { response: Record<string, unknown> } = { response: { Account: '123456789012' } };
const mockSSMSend = vi.fn();

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    sts: { send: vi.fn(() => Promise.resolve(stsState.response)) },
    ssm: { send: mockSSMSend },
  }),
}));

const ESC = String.fromCharCode(0x1b);
const CR = String.fromCharCode(0x0d);
/** U+2028: `displaySafe` handles it, a bare `stripControlChars` does not. */
const LS = ' ';
const RLO = '‮';

const EVIL = `Prod${ESC}[2K${CR}Ev${LS}il${RLO}X`;
const EVIL_TYPE = `AWS::${EVIL}`;

const FORBIDDEN: ReadonlyArray<readonly [string, string]> = [
  [ESC, 'ESC'],
  [CR, 'CR'],
  [LS, 'U+2028'],
  [RLO, 'U+202E'],
];

function expectClean(text: string, what: string): void {
  for (const [ch, name] of FORBIDDEN) {
    expect(text.includes(ch), `${what} still carries ${name}: ${JSON.stringify(text)}`).toBe(false);
  }
}

function expectSanitized(text: string, what: string): void {
  expectClean(text, what);
  expect(text, `${what} lost the type's printable head`).toContain('Prod');
  expect(text, `${what} lost the type's printable tail`).toContain('ilX');
}

function renders(text: string): number {
  return text.split('ilX').length - 1;
}

interface Captured {
  readonly lines: string[];
  readonly error?: string;
}

async function capture(body: () => Promise<unknown> | unknown): Promise<Captured> {
  const lines: string[] = [];
  const logger = await import('../../../src/utils/logger.js');
  const got = logger.getLogger() as unknown as Record<string, unknown>;
  const previous = { debug: got['debug'], warn: got['warn'], error: got['error'] };
  got['debug'] = (m: unknown): void => void lines.push(String(m));
  got['warn'] = (m: unknown): void => void lines.push(String(m));
  got['error'] = (m: unknown): void => void lines.push(String(m));
  let error: string | undefined;
  try {
    await body();
  } catch (e) {
    error = e instanceof Error ? e.message : String(e);
  } finally {
    got['debug'] = previous.debug;
    got['warn'] = previous.warn;
    got['error'] = previous.error;
  }
  return error === undefined ? { lines } : { lines, error };
}

type ResourceRecord = ResolverContext['resources'][string];

function record(over: Partial<ResourceRecord> & { resourceType: string }): ResourceRecord {
  return { physicalId: 'p', properties: {}, dependencies: [], ...over };
}

async function getAtt(
  resourceType: string,
  attribute: string,
  opts: {
    readonly over?: Partial<ResourceRecord>;
    readonly strictGetAtt?: boolean;
    readonly context?: Partial<ResolverContext>;
  } = {}
): Promise<Captured> {
  const resolver = new IntrinsicFunctionResolver('us-east-1', {
    cfnFallback: false,
    ...(opts.strictGetAtt === true && { strictGetAtt: true }),
  });
  const template = {
    Resources: { Thing: { Type: resourceType } },
  } as unknown as CloudFormationTemplate;
  return capture(() =>
    resolver.resolve({ 'Fn::GetAtt': ['Thing', attribute] }, {
      template,
      resources: { Thing: record({ resourceType, ...opts.over }) },
      ...opts.context,
    } as ResolverContext)
  );
}

beforeEach(() => {
  resetAccountInfoCache();
  stsState.response = { Account: '123456789012' };
  mockSSMSend.mockReset();
});

describe('a hostile resource TYPE is sanitized where an arbitrary type reaches the render (#3441)', () => {
  it("sanitizes guardedPhysicalIdFallback's ARN-shape refusal AND its unenriched remedy", async () => {
    const got = await getAtt(EVIL_TYPE, 'SomethingArn');
    expect(got.error, `did not reach the arm: ${JSON.stringify(got)}`).toContain('is not an ARN');
    expect(got.error).toContain('so cdkd can enrich');
    expectSanitized(got.error ?? '', 'the ARN-shape refusal');
    expect(renders(got.error ?? '')).toBe(2);

    const control = await getAtt('AWS::SQS::Queue', 'SomethingArn');
    expect(control.error).toContain('for AWS::SQS::Queue: ');
    expect(control.error).toContain('so cdkd can enrich AWS::SQS::Queue.SomethingArn.');
  });

  it("sanitizes guardedPhysicalIdFallback's --strict-getatt refusal AND its unenriched remedy", async () => {
    const got = await getAtt(EVIL_TYPE, 'Whatever', { strictGetAtt: true });
    expect(got.error, `did not reach the arm: ${JSON.stringify(got)}`).toContain(
      '--strict-getatt rejects the physical ID fallback'
    );
    expectSanitized(got.error ?? '', 'the --strict-getatt refusal');
    expect(renders(got.error ?? '')).toBe(2);

    const control = await getAtt('AWS::SQS::Queue', 'Whatever', { strictGetAtt: true });
    expect(control.error).toContain('for AWS::SQS::Queue: ');
    expect(control.error).toContain('so cdkd can enrich AWS::SQS::Queue.Whatever.');
  });

  it("sanitizes guardedPhysicalIdFallback's stale-record WARN, which prints at default verbosity", async () => {
    // A `not-found` heal is what makes the warn say the record may be stale rather than not
    // enriched.
    const healer = { attributeHealer: async () => ({ kind: 'not-found' as const }) };
    const got = await getAtt(EVIL_TYPE, 'Whatever', { context: healer });
    const warn = got.lines.find((l) => l.startsWith('The state record for Thing ('));
    expect(warn, `no stale-record warn: ${JSON.stringify(got)}`).toBeDefined();
    expectSanitized(warn ?? '', 'the stale-record warn');

    // The control type must have no committed schema: a schema's type refuses the name.
    const control = await getAtt('AWS::Example::Widget', 'Whatever', { context: healer });
    expect(control.lines.some((l) => l.startsWith('The state record for Thing (AWS::Example::Widget) holds no'))).toBe(true);
  });

  it("sanitizes guardedPhysicalIdFallback's unknown-attribute WARN, the most reachable of the four", async () => {
    const got = await getAtt(EVIL_TYPE, 'Whatever');
    const warn = got.lines.find((l) => l.startsWith('Unknown attribute Whatever for resource type '));
    expect(warn, `no unknown-attribute warn: ${JSON.stringify(got)}`).toBeDefined();
    expectSanitized(warn ?? '', 'the unknown-attribute warn');

    const control = await getAtt('AWS::Example::Widget', 'Whatever');
    expect(control.lines).toContain(
      'Unknown attribute Whatever for resource type AWS::Example::Widget, returning physical ID'
    );
  });

  it('an unknown type no longer reaches the unknown-account refusal (issue #1730)', async () => {
    // The physical id carries `123456789012` on purpose: those digits must not trigger the
    // unknown-account guard.
    stsState.response = {};
    const got = await getAtt(EVIL_TYPE, 'Whatever', {
      over: { physicalId: 'thing-123456789012' },
    });
    expect(got.error ?? '').not.toContain('account id');

    resetAccountInfoCache();
    stsState.response = {};
    const control = await getAtt('AWS::SQS::Queue', 'Arn', {
      over: { physicalId: 'https://sqs.us-east-1.amazonaws.com/1/q' },
    });
    expect(control.error).toContain("for AWS::SQS::Queue: the value embeds this deploy's account id");
  });

  it("sanitizes refuseUnservedAttribute's own render, independent of what its callers gate on", async () => {
    const resolver = new IntrinsicFunctionResolver('us-east-1', { cfnFallback: false });
    const call = (resourceType: string): Promise<Captured> =>
      capture(() =>
        refuseUnservedAttribute(resolver, {
          logicalId: 'Thing',
          attributeName: 'PrivateIp',
          resourceType,
          physicalId: 'i-0123',
          context: { template: { Resources: {} }, resources: {} },
          observed: 'the instance is pending',
          remedy: 'Deploy again.',
        })
      );

    const got = await call(EVIL_TYPE);
    expect(got.error, `did not reach the arm: ${JSON.stringify(got)}`).toContain(
      'so cdkd refuses to substitute it'
    );
    expectSanitized(got.error ?? '', "refuseUnservedAttribute's render");

    const control = await call('AWS::EC2::Instance');
    expect(control.error).toContain('for AWS::EC2::Instance: the instance is pending.');
  });
});

describe('a malformed string-form Fn::GetAtt operand is sanitized (#3441)', () => {
  it('sanitizes the "Invalid Fn::GetAtt format" throw, which echoes raw template text', async () => {
    const resolver = new IntrinsicFunctionResolver('us-east-1', { cfnFallback: false });
    const template = { Resources: {} } as unknown as CloudFormationTemplate;
    const drive = (operand: string): Promise<Captured> =>
      capture(() =>
        resolver.resolve({ 'Fn::GetAtt': operand }, { template, resources: {} } as ResolverContext)
      );

    // `EVIL` has no dot, so the string form cannot be split.
    const got = await drive(EVIL);
    expect(got.error, `did not reach the arm: ${JSON.stringify(got)}`).toContain(
      'Invalid Fn::GetAtt format: '
    );
    expectSanitized(got.error ?? '', 'the invalid-format throw');

    const control = await drive('NoDotHere');
    expect(control.error).toBe('Invalid Fn::GetAtt format: NoDotHere');
  });

  it("sanitizes Fn::GetStackOutput's non-literal RoleArn echo, the same pre-resolution note one intrinsic over", async () => {
    // `JSON.stringify` already escapes ESC and CR; only U+2028 and the bidi override discriminate
    // here.
    const resolver = new IntrinsicFunctionResolver('us-east-1', { cfnFallback: false });
    const template = { Resources: {} } as unknown as CloudFormationTemplate;
    const drive = (roleArn: unknown): Promise<Captured> =>
      capture(() =>
        resolver.resolve(
          { 'Fn::GetStackOutput': { StackName: 'Producer', OutputName: 'Out', RoleArn: roleArn } },
          { template, resources: {} } as ResolverContext
        )
      );

    const got = await drive({ Ref: EVIL });
    expect(got.error, `did not reach the arm: ${JSON.stringify(got)}`).toContain(
      '(intrinsic shape: '
    );
    expectSanitized(got.error ?? '', 'the RoleArn shape echo');

    const control = await drive({ Ref: 'RoleParam' });
    expect(control.error).toContain('Got object (intrinsic shape: {"Ref":"RoleParam"}).');
  });
});

describe('a hostile PARAMETER type cannot reach the nested-stack secret-coercion refusal (#3441, go-to-k/cdkd#3950)', () => {
  const JSON_SECRET = '{"user":"root","pass":"hunter2"}';
  const JSON_EXPR = '{{resolve:secretsmanager:prod/db:SecretString:::}}';

  async function refuse(type: string): Promise<Captured> {
    const resolver = new IntrinsicFunctionResolver('us-east-1', { cfnFallback: false });
    const template = {
      Parameters: { Stage: { Type: type } },
      Resources: {},
    } as unknown as CloudFormationTemplate;
    return capture(() =>
      resolver.resolveParameters(template, { Stage: JSON_SECRET }, {
        inheritedSecrets: new Map([[JSON_SECRET, JSON_EXPR]]),
      })
    );
  }

  it('keeps a hostile declared type out of the refusal at BOTH places it appeared', async () => {
    const got = await refuse(`List<${EVIL}>`);
    expect(got.error, `did not reach the arm: ${JSON.stringify(got)}`).toContain(
      'but the parent stack resolved a SECRET dynamic reference into it'
    );
    expectClean(got.error ?? '', 'the coercion refusal');
    expect(got.error).toContain('is declared with a Type that is not a plain identifier, but the');
    expect(got.error).toContain('coercing this value to that Type destroys');
    expect(renders(got.error ?? '')).toBe(0);
    expect(got.error).not.toContain('hunter2');

    const control = await refuse('CommaDelimitedList');
    expect(control.error).toContain("is declared 'Type: CommaDelimitedList', but the");
    expect(control.error).toContain("coercing this value to 'CommaDelimitedList' destroys");
  });
});

describe('a hostile SSM-reported Type cannot reach the unrecognized-Type WARN (#3441, go-to-k/cdkd#3950)', () => {
  it('keeps a hostile reported type out of the warn, and it cannot reach the String/StringList refusal', async () => {
    mockSSMSend.mockResolvedValue({
      Parameter: { Value: 'unclassified-value', Type: `String${EVIL}` },
    });
    const resolver = new IntrinsicFunctionResolver();
    const got = await capture(() =>
      resolveDynamicReferences(resolver, '{{resolve:ssm-secure:/prod/db/password}}', {
        template: { Resources: {} },
        resources: {},
      } as ResolverContext)
    );

    expect(got.error, `the near-miss type reached a refusal: ${JSON.stringify(got)}`).toBeUndefined();
    const warn = got.lines.find((l) => l.includes('reported an unrecognized Type'));
    expect(warn, `no unrecognized-Type warn: ${JSON.stringify(got)}`).toBeDefined();
    expectClean(warn ?? '', 'the unrecognized-Type warn');
    expect(warn).toContain('unrecognized Type (not shown: it is not a plain identifier) — treating');

    mockSSMSend.mockResolvedValue({ Parameter: { Value: 'v', Type: 'StringList' } });
    const refused = await capture(() =>
      resolveDynamicReferences(new IntrinsicFunctionResolver(),
        '{{resolve:ssm-secure:/prod/db/other}}',
        { template: { Resources: {} }, resources: {} } as ResolverContext
      )
    );
    expect(refused.error).toContain('the parameter is a StringList parameter');

    mockSSMSend.mockResolvedValue({ Parameter: { Value: 'w', Type: 'FutureSecretType' } });
    const plain = await capture(() =>
      resolveDynamicReferences(new IntrinsicFunctionResolver(),
        '{{resolve:ssm-secure:/prod/db/third}}',
        { template: { Resources: {} }, resources: {} } as ResolverContext
      )
    );
    expect(plain.lines.some((l) => l.includes("unrecognized Type 'FutureSecretType' — treating"))).toBe(
      true
    );
  });
});

describe('a CONSTRAINED type render is reached only by an exact literal — driven, not asserted (#3441)', () => {
  it('the pre-#1681 placeholder-ARN refusal: a near-miss type misses the map and never reaches it', async () => {
    const placeholder = { attributes: { DataSourceArn: 'arn:aws:appsync:*:*:apis/x/datasources/y' } };

    const exact = await getAtt('AWS::AppSync::DataSource', 'DataSourceArn', { over: placeholder });
    expect(exact.error).toContain('for AWS::AppSync::DataSource: the recorded value');

    const near = await getAtt(`AWS::AppSync::DataSource${EVIL}`, 'DataSourceArn', {
      over: placeholder,
    });
    expect(near.error ?? '', `a near-miss type reached the placeholder refusal`).not.toContain(
      'is a placeholder'
    );
    expect(near.error, `the near miss threw: ${JSON.stringify(near)}`).toBeUndefined();
    expect(
      near.lines.some((l) => l.startsWith('Resolved Fn::GetAtt from attributes: Thing.DataSourceArn')),
      `the near miss did not serve the recorded attribute: ${JSON.stringify(near)}`
    ).toBe(true);
  });

  it('the RDS DBProxy VpcId refusal: a near-miss type lands on the sanitizing fallback instead', async () => {
    const exact = await getAtt('AWS::RDS::DBProxy', 'VpcId', { over: { physicalId: 'a-name' } });
    expect(exact.error).toContain('for AWS::RDS::DBProxy: the state record holds no VpcId');

    const near = await getAtt(`AWS::RDS::DBProxy${EVIL}`, 'VpcId', {
      over: { physicalId: 'a-name' },
    });
    const emitted = [...near.lines, near.error ?? ''].join('\n');
    expect(emitted, 'a near-miss type reached the DBProxy refusal').not.toContain(
      'the state record holds no VpcId'
    );
    const warn = near.lines.find((l) => l.startsWith('Unknown attribute VpcId for resource type '));
    expect(warn, `did not land on the fallback: ${JSON.stringify(near)}`).toBeDefined();
    expectSanitized(warn ?? '', 'the fallback warn a near-miss DBProxy type lands on');
  });
});
