import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { readFileSync } from 'node:fs';
import {
  IntrinsicFunctionResolver,
  type ResolverContext,
  resetAccountInfoCache,
} from '../../../src/deployment/intrinsic-function-resolver.js';
import {
  isMarkedNonRetryable,
  isRetryableTransientError,
} from '../../../src/deployment/retryable-errors.js';
import { IntrinsicResolutionRefusalError } from '../../../src/utils/error-handler.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import { readResolverFamily } from '../_resolver-family.js';

vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
  }),
}));

const stsSend = vi.hoisted(() =>
  vi.fn(async () => ({
    Account: '123456789012',
    Arn: 'arn:aws:iam::123456789012:user/test',
  }))
);

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    sts: { send: stsSend },
    ec2: { send: vi.fn() },
  }),
}));

// Must contain `DependencyViolation`, a retryable message pattern, so only the marker stops a
// retry.
const LOGICAL_ID = 'MyDependencyViolationHandler';

const mkContext = (
  resourceType: string,
  physicalId: string,
  attributes: Record<string, unknown> = {}
): ResolverContext => ({
  template: {
    Resources: { [LOGICAL_ID]: { Type: resourceType, Properties: {} } },
  } as unknown as CloudFormationTemplate,
  resources: {
    [LOGICAL_ID]: { physicalId, resourceType, properties: {}, attributes, dependencies: [] },
  },
});

const getAttError = async (
  resolver: IntrinsicFunctionResolver,
  attributeName: string,
  context: ResolverContext
): Promise<Error> => {
  try {
    await resolver.resolve({ 'Fn::GetAtt': [LOGICAL_ID, attributeName] }, context);
  } catch (error) {
    return error as Error;
  }
  throw new Error(`expected Fn::GetAtt [${LOGICAL_ID}, ${attributeName}] to throw`);
};

const expectTerminal = (error: Error): void => {
  expect(error).toBeInstanceOf(IntrinsicResolutionRefusalError);
  expect(error.message).toContain('DependencyViolation');
  expect(isMarkedNonRetryable(error)).toBe(true);
  expect(isRetryableTransientError(error, error.message)).toBe(false);
};

describe('IntrinsicResolutionRefusalError throw sites are non-retryable (#1874 review)', () => {
  beforeEach(() => {
    stsSend.mockReset();
    resetAccountInfoCache();
  });

  it('guardedPhysicalIdFallback ARN-shape hard-fail (#1103) is terminal', async () => {
    const resolver = new IntrinsicFunctionResolver();
    const error = await getAttError(
      resolver,
      'WidgetArn',
      mkContext('AWS::Example::Widget', 'my-widget-name')
    );
    expect(error.message).toContain('is not an ARN');
    expectTerminal(error);
  });

  it('guardedPhysicalIdFallback URL-shape hard-fail is terminal too', async () => {
    const resolver = new IntrinsicFunctionResolver();
    const error = await getAttError(
      resolver,
      'WidgetUrl',
      mkContext('AWS::Example::Widget', 'my-widget-name')
    );
    expect(error.message).toContain('is not a URL');
    expectTerminal(error);
  });

  it('the --strict-getatt rejection is terminal', async () => {
    const resolver = new IntrinsicFunctionResolver(undefined, { strictGetAtt: true });
    const error = await getAttError(
      resolver,
      'SomeAttribute',
      mkContext('AWS::Example::Widget', 'my-widget-name')
    );
    expect(error.message).toContain('--strict-getatt');
    expectTerminal(error);
  });

  it('rejectPlaceholderArnAttribute (#1729) is terminal', async () => {
    const resolver = new IntrinsicFunctionResolver();
    const context = mkContext('AWS::AppSync::DataSource', 'ds-physical-id', {
      DataSourceArn: 'arn:aws:appsync:*:*:apis/abc/datasources/ds',
    });
    const error = await getAttError(resolver, 'DataSourceArn', context);
    expect(error.message).toContain('is a placeholder');
    expectTerminal(error);
  });

  it('leaves the #1730 unknown-account SITE unmarked, so it can still heal', async () => {
    stsSend.mockRejectedValue(new Error('STS unreachable'));
    resetAccountInfoCache();

    const resolver = new IntrinsicFunctionResolver();
    const context = mkContext('AWS::SQS::Queue', 'https://sqs.us-east-1.amazonaws.com/1/q');
    const error = await getAttError(resolver, 'Arn', context);

    expect(error).toBeInstanceOf(IntrinsicResolutionRefusalError);
    expect(error.message).toContain("embeds this deploy's account id");
    expect(isMarkedNonRetryable(error)).toBe(false);
  });

  it('still does not mark in the constructor (the mechanism behind the site split)', async () => {
    const bare = new IntrinsicResolutionRefusalError('a refusal that may heal');
    expect(isMarkedNonRetryable(bare)).toBe(false);
  });

  it('classifies EVERY refusal site in the resolver, so a new one cannot arrive unclassified', () => {
    const source = readResolverFamily();
    const lines = source.split('\n');

    // Must also match subclasses, or a refusal site using one silently leaves the census.
    const REFUSAL_CONSTRUCTION = /new [A-Za-z]*RefusalError\(/;
    const marked: number[] = [];
    const unmarked: number[] = [];
    lines.forEach((line, i) => {
      if (!REFUSAL_CONSTRUCTION.test(line)) return;
      const previous = lines[i - 1] ?? '';
      if (line.includes('markNonRetryable(') || previous.includes('markNonRetryable(')) {
        marked.push(i + 1);
      } else {
        unmarked.push(i + 1);
      }
    });

    expect(marked.length).toBeGreaterThanOrEqual(6);

    expect(unmarked).toHaveLength(2);
    const windows = unmarked.map((line) => lines.slice(line - 1, line + 6).join('\n'));
    expect(windows.some((w) => w.includes("embeds this deploy's account id"))).toBe(true);
    expect(windows.some((w) => w.includes('so cdkd refuses to substitute it'))).toBe(true);
  });

  it('the four live-read caches are null-prototype objects, so a prototype-keyed physical id can never read a function out of them (#3096 / #3097)', () => {
    // Pinned at source: shape guards run before the cache reads, so no behavioural case can reach
    // a plain `{}`.
    const source = readResolverFamily();
    for (const cache of [
      'cachedEc2InstanceAttributes',
      'cachedVpcDefaultSecurityGroups',
      'cachedCloudFrontDomainNames',
      'cachedSecurityGroupVpcIds',
    ]) {
      const decl = new RegExp(
        `const ${cache}: Record<string, string> = Object\\.create\\(null\\) as Record<\\s*string,\\s*string\\s*>;`
      );
      expect(decl.test(source), `${cache} is not declared null-prototype`).toBe(true);
    }
  });

  it('every `observed:` clause handed to refuseUnservedAttribute is built from a literal, an error class or a masked name (#3096)', () => {
    const source = readResolverFamily();
    const observedArgs = [...source.matchAll(/^\s*observed:\s*(.+?),?\n/gm)]
      .map((m) => m[1]!)
      // Drops the helper's own `observed: string;` parameter type, which is not a call site.
      .filter((arg) => !arg.endsWith(';'));
    expect(observedArgs.length).toBeGreaterThanOrEqual(6);
    // Anchor the WHOLE expression, never a prefix, or concatenating a raw value passes.
    const LITERAL = /^'[^'+`]*'$/;
    const DESCRIBE_FAILURE = /^describeFailureObserved\(resolver, '[A-Za-z]+', err, context\)$/;
    // Only `attributeName`, not any identifier: a masked resolved value must not pass.
    const MASKED_HOLE = /^displayMasked\(resolver, attributeName, context\)$/;
    for (const arg of observedArgs) {
      if (LITERAL.test(arg) || DESCRIBE_FAILURE.test(arg)) continue;
      const holes = [...arg.matchAll(/\$\{([^}]*)\}/g)].map((m) => m[1]!.trim());
      expect(holes.length, arg).toBeGreaterThan(0);
      for (const hole of holes) {
        expect(
          hole === 'observedState' || MASKED_HOLE.test(hole),
          `unmasked hole in observed clause: ${hole}`
        ).toBe(true);
      }
      // With holes removed, require exactly one template literal; a deny-list of operators lets
      // some through.
      expect(arg.replace(/\$\{[^}]*\}/g, ''), arg).toMatch(/^`[^`]*`$/);
    }
    const initializers = [...source.matchAll(/const observedState =\s*([^;]*);/g)].map((m) =>
      m[1]!.replace(/\s+/g, ' ').trim()
    );
    expect(initializers).toEqual([
      "stateName === undefined ? 'no instance state' : `state ${stateName}`",
    ]);
  });
});
