import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  IntrinsicFunctionResolver,
  resetAccountInfoCache,
  type RedactedAttributeRead,
  type ResolverContext,
} from '../../../src/deployment/intrinsic-function-resolver.js';
import { SECRET_MASK } from '../../../src/deployment/secret-redaction.js';
import { UNSHOWABLE_VALUE } from '../../../src/utils/pasteable-command.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import { PASTE_PAYLOADS, spansThatRun, withPasteDir } from '../utils/paste-harness.js';
import { readResolverFamily } from '../_resolver-family.js';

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

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    sts: { send: vi.fn().mockResolvedValue({ Account: '123456789012' }) },
  }),
}));

const ESC = String.fromCharCode(0x1b);
const CR = String.fromCharCode(0x0d);
/** U+2028, not a space. */
const LS = ' ';
/** U+202E, the Trojan-Source right-to-left override. */
const RLO = '‮';

/**
 * Keep U+2028: `displaySafe` removes it but `stripControlChars` does not, so it tells the two
 * apart.
 */
const EVIL = `Prod${ESC}[2K${CR}Ev${LS}il${RLO}X`;

const FORBIDDEN: ReadonlyArray<readonly [string, string]> = [
  [ESC, 'ESC'],
  [CR, 'CR'],
  [LS, 'U+2028'],
  [RLO, 'U+202E'],
];

function expectSanitized(text: string, what: string, tail = 'ilX'): void {
  for (const [ch, name] of FORBIDDEN) {
    expect(text.includes(ch), `${what} still carries ${name}: ${JSON.stringify(text)}`).toBe(false);
  }
  // U+2028 becomes a space, so the tail is `ilX` (`il X` under `displayIdent`); a bare `il`
  // matches static text.
  expect(text, `${what} lost the id's printable head`).toContain('Prod');
  expect(text, `${what} lost the id's printable tail`).toContain(tail);
}

function expectDescribed(text: string, what: string): void {
  for (const [ch, name] of FORBIDDEN) {
    expect(text.includes(ch), `${what} still carries ${name}: ${JSON.stringify(text)}`).toBe(false);
  }
  expect(text, `${what} printed part of the id`).not.toContain('Prod');
  expect(text, `${what} lost its description`).toContain(UNSHOWABLE_VALUE);
}

interface Captured {
  readonly lines: string[];
  readonly error?: string;
}

async function capture(body: () => Promise<unknown>): Promise<Captured> {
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

function contextOf(
  template: CloudFormationTemplate,
  resources: ResolverContext['resources'] = {},
  extra: Partial<ResolverContext> = {}
): ResolverContext {
  return { template, resources, ...extra } as ResolverContext;
}

describe('a hostile logical id cannot redraw the terminal through a resolver render (#3432)', () => {
  let resolver: IntrinsicFunctionResolver;

  beforeEach(() => {
    resetAccountInfoCache();
    resolver = new IntrinsicFunctionResolver('us-east-1');
  });

  it('sanitizes the Ref-to-RESOURCE debug line', async () => {
    const template = {
      Resources: { [EVIL]: { Type: 'AWS::S3::Bucket' } },
    } as unknown as CloudFormationTemplate;
    const got = await capture(() =>
      resolver.resolve(
        { Ref: EVIL },
        contextOf(template, {
          [EVIL]: {
            physicalId: 'bucket-1',
            resourceType: 'AWS::S3::Bucket',
            properties: {},
            dependencies: [],
          },
        })
      )
    );

    expect(got.lines).toHaveLength(1);
    expect(got.lines[0]).toContain('Resolved Ref to resource:');
    expectDescribed(got.lines[0] ?? '', 'the Ref-to-resource debug line');
  });

  it('sanitizes the Ref-to-PARAMETER debug line', async () => {
    const template = {
      Parameters: { [EVIL]: { Type: 'String', Default: 'plain-value' } },
      Resources: {},
    } as unknown as CloudFormationTemplate;
    // `context.parameters` selects this arm; the template alone falls through to not-found.
    const got = await capture(() =>
      resolver.resolve(
        { Ref: EVIL },
        contextOf(template, {}, { parameters: { [EVIL]: 'plain-value' } })
      )
    );

    const line = got.lines.find((l) => l.startsWith('Resolved Ref to parameter:'));
    expect(line, `no parameter line in ${JSON.stringify(got)}`).toBeDefined();
    expectDescribed(line ?? '', 'the Ref-to-parameter debug line');
  });

  it('sanitizes the Fn::GetAtt-from-attributes debug line', async () => {
    const template = {
      Resources: { [EVIL]: { Type: 'AWS::S3::Bucket' } },
    } as unknown as CloudFormationTemplate;
    const got = await capture(() =>
      resolver.resolve(
        { 'Fn::GetAtt': [EVIL, 'Arn'] },
        contextOf(template, {
          [EVIL]: {
            physicalId: 'bucket-1',
            resourceType: 'AWS::S3::Bucket',
            properties: {},
            attributes: { Arn: 'arn:aws:s3:::bucket-1' },
            dependencies: [],
          },
        })
      )
    );

    const line = got.lines.find((l) => l.startsWith('Resolved Fn::GetAtt from attributes:'));
    expect(line, `no attributes line in ${JSON.stringify(got)}`).toBeDefined();
    expectDescribed(line ?? '', 'the Fn::GetAtt-from-attributes debug line');
  });

  it('sanitizes the resource-not-found THROW, which reaches the user at any verbosity', async () => {
    const template = { Resources: {} } as unknown as CloudFormationTemplate;
    const got = await capture(() =>
      resolver.resolve({ 'Fn::GetAtt': [EVIL, 'Arn'] }, contextOf(template))
    );

    expect(got.error).toContain('not found for Fn::GetAtt');
    expectSanitized(got.error ?? '', 'the resource-not-found throw');
  });

  it('sanitizes the attribute-name-type THROW', async () => {
    const template = { Resources: {} } as unknown as CloudFormationTemplate;
    const got = await capture(() =>
      resolver.resolve({ 'Fn::GetAtt': [EVIL, true] }, contextOf(template))
    );

    expect(got.error).toContain('must resolve to a string');
    expectSanitized(got.error ?? '', 'the attribute-name-type throw');
  });

  it('reaches the hostile id through Fn::Sub, the route the marker premise missed', async () => {
    const template = { Resources: {} } as unknown as CloudFormationTemplate;
    const got = await capture(() =>
      resolver.resolve({ 'Fn::Sub': `x\${${EVIL}.Arn}` }, contextOf(template))
    );

    const emitted = [...got.lines, got.error ?? ''].join('\n');
    expect(emitted).toContain('not found');
    expectSanitized(emitted, 'the Fn::Sub-routed refusal');
  });
});

describe('every remaining sanitized logicalId render, by its emitted bytes (#3432)', () => {
  interface Row {
    readonly label: string;
    readonly attribute: string;
    readonly record: ResolverContext['resources'][string];
    readonly reaches: string;
    readonly kind: 'throw' | 'log';
    readonly strictGetAtt?: boolean;
  }

  const record = (
    over: Partial<ResolverContext['resources'][string]> & { resourceType: string }
  ): ResolverContext['resources'][string] => ({
    physicalId: 'p',
    properties: {},
    dependencies: [],
    ...over,
  });

  const ROWS: readonly Row[] = [
    {
      label: 'the nested-stack no-output refusal (renders the id TWICE)',
      attribute: 'Outputs.Missing',
      record: record({
        resourceType: 'AWS::CloudFormation::Stack',
        attributes: { 'Outputs.Known': 'v' },
      }),
      reaches: 'declares no output named',
      kind: 'throw',
    },
    {
      label: 'the legacy NameServers normalization debug line',
      attribute: 'NameServers',
      record: record({
        resourceType: 'AWS::Route53::HostedZone',
        attributes: { NameServers: 'a,b' },
      }),
      reaches: 'Normalized legacy Fn::GetAtt attribute:',
      kind: 'log',
    },
    {
      label: 'the NESTED-attribute walk debug line',
      attribute: 'Endpoint.Port',
      record: record({
        resourceType: 'AWS::RDS::DBInstance',
        attributes: { Endpoint: { Port: '3306' } },
      }),
      reaches: 'Resolved Fn::GetAtt from nested attributes:',
      kind: 'log',
    },
    {
      label: 'the general Resolved Fn::GetAtt debug line',
      attribute: 'TotallyUnknown',
      // No committed schema: a schema's type refuses the name.
      record: record({ resourceType: 'AWS::Example::Widget' }),
      reaches: 'Resolved Fn::GetAtt:',
      kind: 'log',
    },
    {
      label: "the VPC DefaultSecurityGroup id-shape refusal",
      attribute: 'DefaultSecurityGroup',
      record: record({ resourceType: 'AWS::EC2::VPC', physicalId: 'not-a-vpc' }),
      reaches: 'is not a VPC id',
      kind: 'throw',
    },
    {
      label: 'the security-group VpcId id-shape refusal',
      attribute: 'VpcId',
      record: record({ resourceType: 'AWS::EC2::SecurityGroup', physicalId: 'nope' }),
      reaches: 'is not a security group id',
      kind: 'throw',
    },
    {
      label: 'the CloudFront DomainName id-shape refusal',
      attribute: 'DomainName',
      record: record({
        resourceType: 'AWS::CloudFront::Distribution',
        physicalId: 'lower-case',
      }),
      reaches: 'is not a distribution id',
      kind: 'throw',
    },
    {
      label: 'the RDS DBProxy VpcId refusal',
      attribute: 'VpcId',
      record: record({ resourceType: 'AWS::RDS::DBProxy', physicalId: 'a-name' }),
      reaches: 'the state record holds no VpcId for it',
      kind: 'throw',
    },
    {
      label: 'the pre-#1681 placeholder-ARN refusal',
      attribute: 'DataSourceArn',
      record: record({
        resourceType: 'AWS::AppSync::DataSource',
        attributes: { DataSourceArn: 'arn:aws:appsync:*:*:apis/x/datasources/y' },
      }),
      reaches: 'is a placeholder',
      kind: 'throw',
    },
    {
      label: "guardedPhysicalIdFallback's ARN-shape refusal",
      attribute: 'SomethingArn',
      record: record({ resourceType: 'AWS::SQS::Queue' }),
      reaches: 'is not an ARN',
      kind: 'throw',
    },
    {
      label: "guardedPhysicalIdFallback's --strict-getatt refusal",
      attribute: 'Whatever',
      record: record({ resourceType: 'AWS::SQS::Queue' }),
      reaches: '--strict-getatt rejects the physical ID fallback',
      kind: 'throw',
      strictGetAtt: true,
    },
  ];

  for (const row of ROWS) {
    it(`sanitizes ${row.label}`, async () => {
      resetAccountInfoCache();
      const resolver = new IntrinsicFunctionResolver('us-east-1', {
        cfnFallback: false,
        ...(row.strictGetAtt === true && { strictGetAtt: true }),
      });
      const template = {
        Resources: { [EVIL]: { Type: row.record.resourceType } },
      } as unknown as CloudFormationTemplate;
      const got = await capture(() =>
        resolver.resolve(
          { 'Fn::GetAtt': [EVIL, row.attribute] },
          contextOf(template, { [EVIL]: row.record })
        )
      );

      const text =
        row.kind === 'throw'
          ? (got.error ?? '')
          : (got.lines.find((l) => l.includes(row.reaches)) ?? '');
      expect(text, `did not reach the arm: ${JSON.stringify(got)}`).toContain(row.reaches);
      if (row.label.endsWith('debug line')) expectDescribed(text, row.label);
      else expectSanitized(text, row.label);
    });
  }

  it('sanitizes the UNKNOWN-ACCOUNT refusal, which STS reachability hid', async () => {
    vi.resetModules();
    vi.doMock('../../../src/utils/aws-clients.js', () => ({
      getAwsClients: () => ({ sts: { send: vi.fn().mockResolvedValue({}) } }),
    }));
    try {
      const mod = await import('../../../src/deployment/intrinsic-function-resolver.js');
      mod.resetAccountInfoCache();
      const resolver = new mod.IntrinsicFunctionResolver('us-east-1', { cfnFallback: false });
      const template = {
        Resources: { [EVIL]: { Type: 'AWS::SQS::Queue' } },
      } as unknown as CloudFormationTemplate;

      const got = await capture(() =>
        resolver.resolve({ 'Fn::GetAtt': [EVIL, 'Arn'] }, {
          template,
          resources: {
            [EVIL]: {
              physicalId: 'p',
              resourceType: 'AWS::SQS::Queue',
              properties: {},
              dependencies: [],
            },
          },
        } as unknown as ResolverContext)
      );

      expect(got.error, `did not reach the arm: ${JSON.stringify(got)}`).toContain(
        "embeds this deploy's account id"
      );
      expectSanitized(got.error ?? '', 'the unknown-account refusal');
    } finally {
      vi.doUnmock('../../../src/utils/aws-clients.js');
      vi.resetModules();
    }
  });

  it('sanitizes the unbound-parameter refusal, reached through resolveParameters', async () => {
    resetAccountInfoCache();
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    const template = {
      Parameters: { [EVIL]: { Type: 'String' } },
      Resources: {},
    } as unknown as CloudFormationTemplate;

    const got = await capture(() => resolver.resolveParameters(template, {}));

    expect(got.error, `did not reach the arm: ${JSON.stringify(got)}`).toContain(
      'is required but no value was provided'
    );
    expectSanitized(got.error ?? '', 'the unbound-parameter refusal');
  });
});

describe('a template-declared PARAMETER or CONDITION name is sanitized too (#3432)', () => {
  it('sanitizes the parameter debug lines, both the user-value and default arms', async () => {
    resetAccountInfoCache();
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    const template = {
      Parameters: { [EVIL]: { Type: 'String', Default: 'the-default' } },
      Resources: {},
    } as unknown as CloudFormationTemplate;

    const fromDefault = await capture(() => resolver.resolveParameters(template, {}));
    const defaultLine = fromDefault.lines.find((l) => l.includes('using default value'));
    expect(defaultLine, `no default line: ${JSON.stringify(fromDefault)}`).toBeDefined();
    expectSanitized(defaultLine ?? '', 'the parameter default-value debug line');

    const fromUser = await capture(() =>
      resolver.resolveParameters(template, { [EVIL]: 'supplied' })
    );
    const userLine = fromUser.lines.find((l) => l.includes('using user-provided value'));
    expect(userLine, `no user-value line: ${JSON.stringify(fromUser)}`).toBeDefined();
    expectSanitized(userLine ?? '', 'the parameter user-value debug line');
  });

  it('sanitizes the undeclared-condition WARN, which prints at default verbosity', async () => {
    resetAccountInfoCache();
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    const template = {
      Conditions: { Declared: { Condition: EVIL } },
      Resources: {},
    } as unknown as CloudFormationTemplate;

    const got = await capture(() =>
      resolver.evaluateConditions({ template, resources: {} } as unknown as ResolverContext)
    );

    const warn = got.lines.find((l) => l.includes('not found in template'));
    expect(warn, `no undeclared-condition warn: ${JSON.stringify(got)}`).toBeDefined();
    expectSanitized(warn ?? '', 'the undeclared-condition warn');
  });

  it('sanitizes the condition-evaluated debug line', async () => {
    resetAccountInfoCache();
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    const template = {
      Conditions: { [EVIL]: { 'Fn::Equals': ['a', 'a'] } },
      Resources: {},
    } as unknown as CloudFormationTemplate;

    const got = await capture(() =>
      resolver.evaluateConditions({ template, resources: {} } as unknown as ResolverContext)
    );

    const line = got.lines.find((l) => l.startsWith('Evaluated condition'));
    expect(line, `no evaluated-condition line: ${JSON.stringify(got)}`).toBeDefined();
    expectSanitized(line ?? '', 'the condition-evaluated debug line');
  });

  it("sanitizes Fn::If's not-in-context WARN, which prints at default verbosity", async () => {
    resetAccountInfoCache();
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    const template = { Conditions: {}, Resources: {} } as unknown as CloudFormationTemplate;

    const got = await capture(() =>
      resolver.resolve({ 'Fn::If': [EVIL, 'a', 'b'] }, {
        template,
        resources: {},
      } as unknown as ResolverContext)
    );

    const warn = got.lines.find((l) => l.includes('not found in context'));
    expect(warn, `no not-in-context warn: ${JSON.stringify(got)}`).toBeDefined();
    expectSanitized(warn ?? '', "Fn::If's not-in-context warn");
  });

  it("sanitizes Fn::If's selected-branch debug line", async () => {
    resetAccountInfoCache();
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    const template = { Conditions: {}, Resources: {} } as unknown as CloudFormationTemplate;

    const got = await capture(() =>
      resolver.resolve({ 'Fn::If': [EVIL, 'a', 'b'] }, {
        template,
        resources: {},
        conditions: { [EVIL]: true },
      } as unknown as ResolverContext)
    );

    const line = got.lines.find((l) => l.startsWith('Resolved Fn::If:'));
    expect(line, `no selected-branch line: ${JSON.stringify(got)}`).toBeDefined();
    expectDescribed(line ?? '', "Fn::If's selected-branch debug line");
  });

  it('sanitizes the unsupported-intrinsic THROW, whose id is the template key itself', async () => {
    resetAccountInfoCache();
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    const template = { Resources: {} } as unknown as CloudFormationTemplate;

    const got = await capture(() =>
      resolver.resolve({ [`Fn::${EVIL}`]: 'x' }, {
        template,
        resources: {},
      } as unknown as ResolverContext)
    );

    expect(got.error, `did not reach the arm: ${JSON.stringify(got)}`).toContain(
      'Unsupported CloudFormation intrinsic function'
    );
    // A non-identifier key is described, not rendered, so its sanitized skeleton is absent by
    // design.
    const text = got.error ?? '';
    for (const [ch, name] of FORBIDDEN) {
      expect(text.includes(ch), `the throw still carries ${name}`).toBe(false);
    }
    expect(text).toContain(
      'Unsupported CloudFormation intrinsic function whose name is not a plain identifier: '
    );
    expect(text).not.toContain('Fn::Prod');
    expect(text).toContain(encodeURIComponent(`Support intrinsic Fn::${EVIL}`));
  });

  it("sanitizes Fn::Split's source clause, which two THROWS carry", async () => {
    resetAccountInfoCache();
    const resolver = new IntrinsicFunctionResolver('us-east-1', { cfnFallback: false });
    const template = {
      Parameters: { [EVIL]: { Type: 'CommaDelimitedList', Default: 'a,b' } },
      Resources: {},
    } as unknown as CloudFormationTemplate;

    const got = await capture(() =>
      resolver.resolve({ 'Fn::Split': [',', { Ref: EVIL }] }, {
        template,
        resources: {},
        parameters: { [EVIL]: ['a', 'b'] },
      } as unknown as ResolverContext)
    );

    expect(got.error, `did not reach the arm: ${JSON.stringify(got)}`).toContain(
      'is ALREADY a list'
    );
    expect(got.error).toContain('(from Ref ');
    expectSanitized(got.error ?? '', "Fn::Split's source clause");
  });

  it('does not CRASH on a non-string Fn::If condition name', async () => {
    resetAccountInfoCache();
    const resolver = new IntrinsicFunctionResolver('us-east-1', { cfnFallback: false });
    const template = { Conditions: {}, Resources: {} } as unknown as CloudFormationTemplate;

    const got = await capture(() =>
      resolver.resolve({ 'Fn::If': [{ Ref: 'E' }, 'a', 'b'] }, {
        template,
        resources: {},
      } as unknown as ResolverContext)
    );

    expect(got.error, `it threw: ${JSON.stringify(got)}`).toBeUndefined();
    expect(got.lines.some((l) => l.includes('not found in context'))).toBe(true);
    expect(got.lines.join('\n')).not.toContain('is not a function');
  });

  it('sanitizes the AWS::NoValue property-omission debug line', async () => {
    resetAccountInfoCache();
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    const template = { Resources: {} } as unknown as CloudFormationTemplate;

    const got = await capture(() =>
      resolver.resolve({ [EVIL]: { Ref: 'AWS::NoValue' } }, {
        template,
        resources: {},
      } as unknown as ResolverContext)
    );

    const line = got.lines.find((l) => l.includes('resolved to AWS::NoValue'));
    expect(line, `no NoValue line: ${JSON.stringify(got)}`).toBeDefined();
    expectDescribed(line ?? '', 'the AWS::NoValue omission debug line');
  });
});

describe('a `Resolved …` line sanitizes BEFORE it judges inertness (go-to-k/cdkd#4161 review)', () => {
  // ESC and BEL are not in `PASTE_ARG_UNSAFE`; keep spaces out of this id so raw text looks inert.
  const SNEAKY = `Prod${ESC}cEvil${String.fromCharCode(0x07)}X`;

  beforeEach(() => {
    resetAccountInfoCache();
  });

  it.each([
    { intrinsic: { Ref: SNEAKY }, prefix: 'Resolved Ref to resource: ' },
    { intrinsic: { 'Fn::GetAtt': [SNEAKY, 'Arn'] }, prefix: 'Resolved Fn::GetAtt from attributes: ' },
  ])('$prefix', async ({ intrinsic, prefix }) => {
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    const template = {
      Resources: { [SNEAKY]: { Type: 'AWS::S3::Bucket' } },
    } as unknown as CloudFormationTemplate;
    const got = await capture(() =>
      resolver.resolve(
        intrinsic,
        contextOf(template, {
          [SNEAKY]: {
            physicalId: 'bucket-1',
            resourceType: 'AWS::S3::Bucket',
            properties: {},
            attributes: { Arn: 'arn:aws:s3:::bucket-1' },
            dependencies: [],
          },
        })
      )
    );
    const line = got.lines.find((l) => l.startsWith(prefix));
    expect(line, `no ${JSON.stringify(prefix)} line: ${JSON.stringify(got)}`).toBeDefined();
    expect(line!.includes(ESC), `ESC reached the line: ${JSON.stringify(line)}`).toBe(false);
    expect(line!.includes(String.fromCharCode(0x07)), `BEL reached the line: ${JSON.stringify(line)}`).toBe(
      false
    );
  });
});

describe('the pseudo-parameter render keeps its marker, and the premise is driven (#3432)', () => {
  function pseudoParameterCases(): string[] {
    // The deploy resolver takes every pseudo parameter's value from the entry point (#9324).
    const source = readFileSync(
      new URL('../../../src/deployment/intrinsic-resolver/pseudo-parameter-values.ts', import.meta.url),
      'utf8'
    );
    expect(readResolverFamily()).toMatch(/return resolvePseudoParameterValue\(name, \{/);
    const start = source.search(/export function pseudoParameterValue\(/);
    expect(start, 'pseudoParameterValue was renamed or removed').toBeGreaterThan(-1);
    const open = source.indexOf('{', source.indexOf(')', start));
    let depth = 0;
    let end = open;
    for (; end < source.length; end++) {
      const ch = source[end];
      if (ch === '{') depth++;
      else if (ch === '}') {
        depth--;
        if (depth === 0) break;
      }
    }
    const body = source.slice(open, end);
    // `default:` proves the brace walk was not cut short by braces in strings or comments.
    expect(body, 'the brace walk did not reach resolvePseudoParameter\'s end').toContain(
      'default:'
    );
    expect(body).toContain('return undefined;');
    return [...body.matchAll(/case '([^']+)':/g)].map((m) => m[1] as string);
  }

  it('drives EVERY case label the switch carries, and each renders byte-identically', async () => {
    const names = pseudoParameterCases();
    expect(names.length).toBeGreaterThanOrEqual(8);
    expect(names).toContain('AWS::Region');
    expect(names).toContain('AWS::NoValue');

    for (const name of names) {
      resetAccountInfoCache();
      const resolver = new IntrinsicFunctionResolver('us-east-1');
      const template = { Resources: {} } as unknown as CloudFormationTemplate;
      const got = await capture(() => resolver.resolve({ Ref: name }, contextOf(template)));

      const line = got.lines.find((l) => l.startsWith('Resolved Ref to pseudo parameter:'));
      expect(line, `${name} did not reach the pseudo-parameter render: ${JSON.stringify(got)}`)
        .toBeDefined();
      expect(line).toContain(`Resolved Ref to pseudo parameter: ${name} resolved to `);
    }
  });

  it('a NEAR-MISS spelling misses every case and lands on the sanitizing not-found arm', async () => {
    for (const name of ['AWS::Region', 'AWS::AccountId', 'AWS::NoValue']) {
      resetAccountInfoCache();
      const resolver = new IntrinsicFunctionResolver('us-east-1');
      const template = { Resources: {} } as unknown as CloudFormationTemplate;
      const hostile = `${name}${ESC}[2K${CR}`;
      const got = await capture(() => resolver.resolve({ Ref: hostile }, contextOf(template)));

      expect(
        got.lines.some((l) => l.startsWith('Resolved Ref to pseudo parameter:')),
        `${JSON.stringify(hostile)} reached the pseudo-parameter render`
      ).toBe(false);
      const emitted = [...got.lines, got.error ?? ''].join('\n');
      expect(emitted).toContain('not found');
      for (const [ch, label] of FORBIDDEN) {
        if (!hostile.includes(ch)) continue;
        expect(emitted.includes(ch), `the not-found arm let ${label} through`).toBe(false);
      }
    }
  });
});

describe('the two redacted-read DISPLAY builders sanitize their logical id (#3432)', () => {
  const TABLE_TYPE = 'AWS::S3Tables::Table';
  const TABLE_COMPOSITE = 'arn:aws:s3tables:us-east-1:123456789012:bucket/b|ns|zz2847zz';

  it('sanitizes noteRefStateMask\'s `Ref <id> (state key <Key>)` display', async () => {
    const redactedAttributeReads: RedactedAttributeRead[] = [];
    const template = {
      Resources: { [EVIL]: { Type: TABLE_TYPE, Properties: {} } },
    } as unknown as CloudFormationTemplate;
    const resolver = new IntrinsicFunctionResolver('us-east-1');

    await resolver.resolve(
      { Ref: EVIL },
      contextOf(
        template,
        {
          [EVIL]: {
            physicalId: TABLE_COMPOSITE,
            resourceType: TABLE_TYPE,
            properties: {},
            attributes: { TableARN: SECRET_MASK },
            dependencies: [],
          },
        },
        { redactedAttributeReads }
      )
    );

    expect(redactedAttributeReads).toHaveLength(1);
    const read = redactedAttributeReads[0]!;
    expectSanitized(read.display, 'the ref-state-key display');
    expect(read.display.startsWith('Ref ')).toBe(true);
    expect(read.display).toContain('(state key TableARN)');
    // `logicalId` must stay raw: it is the routing key and the `--resource <id>=` value.
    expect(read.logicalId).toBe(EVIL);
  });

  it('sanitizes noteAttributeSecrecy\'s `<id>.<attr>` display', async () => {
    const redactedAttributeReads: RedactedAttributeRead[] = [];
    const template = {
      Resources: { [EVIL]: { Type: 'Custom::Thing', Properties: {} } },
    } as unknown as CloudFormationTemplate;
    const resolver = new IntrinsicFunctionResolver('us-east-1');

    await resolver.resolve(
      { 'Fn::GetAtt': [EVIL, 'Secret'] },
      contextOf(
        template,
        {
          [EVIL]: {
            physicalId: 'cr-phys',
            resourceType: 'Custom::Thing',
            properties: {},
            attributes: { Secret: SECRET_MASK },
            dependencies: [],
          },
        },
        { redactedAttributeReads }
      )
    );

    expect(redactedAttributeReads).toHaveLength(1);
    const read = redactedAttributeReads[0]!;
    expectSanitized(read.display, 'the attribute display');
    expect(read.display.endsWith('.Secret')).toBe(true);
    expect(read.logicalId).toBe(EVIL);
  });
});

/**
 * The nested-output row also prints the id bare in `Fn::GetAtt [<id>, ...]`, so spans that run
 * there must carry it bare; other rows must run nothing.
 */
describe('go-to-k/cdkd#3950: the hand-quoted ids of the resolver are described', () => {
  const NOT_SHOWN = '(not shown: it is not a plain identifier)';
  const at = (resourceType: string, physicalId: string, attributes: Record<string, unknown> = {}) => ({
    physicalId,
    resourceType,
    properties: {},
    attributes,
    dependencies: [],
  });
  const ROWS = [
    { label: 'VPC DefaultSecurityGroup', type: 'AWS::EC2::VPC', attribute: 'DefaultSecurityGroup', described: `state record's physical id ${NOT_SHOWN} is not a VPC id` },
    { label: 'SecurityGroup VpcId', type: 'AWS::EC2::SecurityGroup', attribute: 'VpcId', described: `state record's physical id ${NOT_SHOWN} is not a security group id` },
    { label: 'CloudFront DomainName', type: 'AWS::CloudFront::Distribution', attribute: 'DomainName', described: `state record's physical id ${NOT_SHOWN} is not a distribution id` },
    { label: 'DBProxy VpcId', type: 'AWS::RDS::DBProxy', attribute: 'VpcId', described: `and the physical id ${NOT_SHOWN} is a name, not a VPC id` },
    { label: 'ARN-shape fallback', type: 'AWS::SQS::Queue', attribute: 'SomethingArn', described: `fallback ${NOT_SHOWN} is not an ARN` },
    { label: '--strict-getatt fallback', type: 'AWS::SQS::Queue', attribute: 'Whatever', described: `rejects the physical ID fallback ${NOT_SHOWN} (which`, strict: true },
  ] as const;

  async function thrown(
    logicalId: string,
    attribute: string,
    record: ReturnType<typeof at>,
    strict = false
  ): Promise<string> {
    resetAccountInfoCache();
    const resolver = new IntrinsicFunctionResolver('us-east-1', {
      cfnFallback: false,
      ...(strict && { strictGetAtt: true }),
    });
    const template = { Resources: { [logicalId]: { Type: record.resourceType } } } as unknown as CloudFormationTemplate;
    const got = await capture(() =>
      resolver.resolve({ 'Fn::GetAtt': [logicalId, attribute] }, contextOf(template, { [logicalId]: record }))
    );
    expect(got.error, `no refusal for ${logicalId}.${attribute}`).toBeDefined();
    return got.error!;
  }

  it('keeps a plain physical id quoted, byte-identical to before', async () => {
    for (const row of ROWS) {
      const message = await thrown('R', row.attribute, at(row.type, 'Plain-1'), 'strict' in row);
      expect(message, row.label).toContain('"Plain-1"');
      expect(message, row.label).not.toContain(NOT_SHOWN);
    }
    const nested = await thrown('Child', 'Outputs.Missing', at('AWS::CloudFormation::Stack', 'p', { 'Outputs.Known': 'v' }));
    expect(nested).toContain("the nested stack 'Child' declares no output named 'Missing'");
  });

  it('describes every payload, and no pasted span runs through the rewritten site', async () => {
    const rendered: Array<{ label: string; value: string; message: string; described: string; bare: boolean }> = [];
    for (const { value } of PASTE_PAYLOADS) {
      for (const row of ROWS) {
        rendered.push({
          label: `${row.label}: ${value}`,
          value,
          message: await thrown('R', row.attribute, at(row.type, value), 'strict' in row),
          described: row.described,
          bare: false,
        });
      }
      rendered.push({
        label: `nested output logical id: ${value}`,
        value,
        message: await thrown(value, 'Outputs.Missing', at('AWS::CloudFormation::Stack', 'p', { 'Outputs.Known': 'v' })),
        described: `the nested stack ${NOT_SHOWN} declares no output named 'Missing'`,
        bare: true,
      });
    }
    expect(rendered).toHaveLength(PASTE_PAYLOADS.length * (ROWS.length + 1));
    withPasteDir((dir) => {
      for (const { label, value, message, described, bare } of rendered) {
        expect(message, label).toContain(described);
        expect(message, label).not.toContain(JSON.stringify(value));
        const ran = spansThatRun(message, dir);
        if (bare) {
          for (const span of ran) expect(span, `${label}: a span ran without the bare render`).toContain(value);
        } else {
          expect(message, label).not.toContain(value);
          expect(ran, label).toEqual([]);
        }
      }
    });
  }, 240_000);
});
