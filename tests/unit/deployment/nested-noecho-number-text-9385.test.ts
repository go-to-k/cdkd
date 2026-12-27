/**
 * go-to-k/cdkd#9385: a NoEcho Number parameter handed to a nested stack reaches it as its given
 * text (`1e3`), which no bag held while the child got `String(number)` (`1000`). Each route that
 * hands it on must mask the text in the child, as it masked the number. Uses the real logger.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vite-plus/test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.mock('@aws-sdk/client-cloudformation', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-cloudformation')>();
  return {
    ...actual,
    CloudFormationClient: vi.fn(() => ({
      send: async () => {
        throw Object.assign(new Error('not in this test'), { name: 'TypeNotFoundException' });
      },
    })),
  };
});

import { getLogger } from '../../../src/utils/logger.js';
import { buildDiffTree } from '../../../src/cli/commands/diff-recursive.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { scrubStack } from '../../../src/cli/commands/scrub.js';
import {
  handedOnCutParameters,
  withCutParameters,
} from '../../../src/deployment/secret-redaction/cut-parameter-scope.js';
import { IntrinsicFunctionResolver } from '../../../src/deployment/intrinsic-function-resolver.js';
import { coerceResolvedProperties } from '../../../src/deployment/deploy-engine/coerce-resolved.js';
import { printingCorpusOf, type RecordedSecretValues } from '../../../src/deployment/secret-redaction.js';
import type { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { StackState } from '../../../src/types/state.js';

/** Each binds to a number whose own spelling is not the text. */
const SECRETS = ['1e3', '1.2345e5', '0042', '1.50'] as const;

/** How the row passes N; the second hides the taken branch's keys from a reader without verdicts. */
const ROWS: Record<string, unknown> = {
  ref: { C: { Ref: 'N' } },
  resolverOnlyBranch: {
    'Fn::If': ['Always', { C: { Ref: 'N' } }, { 'Fn::Select': [0, [{ C: 'other' }]] }],
  },
};

const parentTemplate = (secret: string, row: unknown = ROWS['ref'], noEcho = true): CloudFormationTemplate =>
  ({
    Parameters: { N: { Type: 'Number', ...(noEcho && { NoEcho: true }), Default: secret } },
    Conditions: { Always: { 'Fn::Equals': ['a', 'a'] } },
    Resources: {
      Child: {
        Type: 'AWS::CloudFormation::Stack',
        Metadata: { 'aws:asset:path': 'child.json' },
        // A fresh copy: resolution keys side tables on template nodes.
        Properties: { TemplateURL: 'https://example.com/child.json', Parameters: structuredClone(row) },
      },
    },
  }) as unknown as CloudFormationTemplate;

/** Public texts of the same shapes as the secrets. */
const PUBLIC = ['2e3', '2.2345e5', '0043', '2.50'] as const;

const CASES = Object.keys(ROWS).flatMap((row) => [
  ...SECRETS.map((secret) => ({ secret: secret as string, row, noEcho: true })),
  ...PUBLIC.map((secret) => ({ secret: secret as string, row, noEcho: false })),
]);

const childTemplate = {
  Parameters: { C: { Type: 'String' } },
  Resources: {
    Read: { Type: 'AWS::SecretsManager::Secret', Properties: { SecretString: { Ref: 'C' } } },
  },
} as unknown as CloudFormationTemplate;

/** No secret-bearing reader: a public Number's text prints there. */
const plainChildTemplate = {
  Parameters: { C: { Type: 'String' } },
  Resources: {
    Read: { Type: 'AWS::SSM::Parameter', Properties: { Type: 'String', Value: { Ref: 'C' } } },
  },
} as unknown as CloudFormationTemplate;

function stateOf(stackName: string): StackState {
  const resources =
    !stackName.endsWith('~Child')
      ? {
          Child: {
            physicalId: 'arn:aws:cloudformation:us-east-1:123456789012:stack/child/1',
            resourceType: 'AWS::CloudFormation::Stack',
            properties: { Parameters: { C: 'old' } },
            attributes: {},
            dependencies: [],
          },
        }
      : {
          Read: {
            physicalId: 'read',
            resourceType: 'AWS::SecretsManager::Secret',
            properties: { SecretString: 'old' },
            attributes: {},
            dependencies: [],
          },
        };
  return { stackName, region: 'us-east-1', version: 19, lastModified: 0, outputs: {}, resources } as never;
}

const logs: string[] = [];
let dir: string;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'cdkd-nested-noecho-9385-'));
  writeFileSync(join(dir, 'child.json'), JSON.stringify(childTemplate));
  writeFileSync(join(dir, 'child-plain.json'), JSON.stringify(plainChildTemplate));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));
afterEach(() => {
  vi.restoreAllMocks();
  getLogger().setLevel('info');
});

function captureLogs(): void {
  logs.length = 0;
  getLogger().setLevel('debug');
  for (const level of ['debug', 'info', 'warn', 'log', 'error'] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(' '));
    });
  }
}

/** The text and the number it binds to, in any line. */
function exposed(secret: string): string[] {
  // Past the timestamp and logger tag: a time like 12:42 would match `42`.
  return logs
    .map((line) => line.replace(/^[^[]*\[[^\]]*\] /, ''))
    .filter((line) => line.includes(secret) || line.includes(String(Number(secret))));
}

/** The child's own line printing C as the text: a public Number's text must not be masked there. */
const childPrints = (text: string): boolean =>
  logs.some(
    (line) =>
      line.includes(`parameter: C resolved to ${text}`) ||
      line.includes(`Parameter C: using user-provided value ${text}`)
  );

/** The child's lines only: the parent's own lines about N are its parent's to mask. */
const childExposed = (secret: string): string[] =>
  exposed(secret).filter((line) => /parameter:? C\b/i.test(line));

/** A child line that reads C, so a vacuous pass (the child never ran) fails. */
const readsC = (): boolean => logs.some((line) => /parameter:? C\b/i.test(line));

describe('a NoEcho Number handed to a nested stack as its text stays masked there (#9385)', () => {
  // The diff hands a child nothing from a block it cannot split by name.
  it.each(CASES.filter((c) => c.row === 'ref'))('diff --recursive --verbose: $secret via $row, NoEcho $noEcho', async ({ secret, row, noEcho }) => {
    captureLogs();
    await buildDiffTree({
      stackName: 'Parent',
      displayName: 'Parent',
      region: 'us-east-1',
      template: parentTemplate(secret, ROWS[row], noEcho),
      nestedTemplates: { Child: join(dir, noEcho ? 'child.json' : 'child-plain.json') },
      recursive: true,
      stateBackend: { getState: async (name: string) => ({ state: stateOf(name), etag: 'e' }) } as never,
      diffCalculator: new DiffCalculator(),
      isNestedChild: false,
      cfnFallback: false,
    } as never);
    expect(readsC()).toBe(true);
    // A public Number's text prints: the mask is by the NoEcho source, not by value.
    expect(exposed(secret).length === 0).toBe(noEcho);
    expect(childPrints(secret)).toBe(!noEcho);
  });

  async function scrubParentThenChild(
    parentName: string,
    template: CloudFormationTemplate,
    childOf: CloudFormationTemplate,
    asNested?: unknown
  ): Promise<Record<string, string> | undefined> {
    const backend = {
      getState: async (name: string) => ({ state: stateOf(name), etag: 'e' }),
      saveState: async () => 'etag',
      listStacks: async () => [],
      purgeNoncurrentVersions: async () => undefined,
    };
    const locks = {
      acquireLockWithRetry: async () => undefined,
      releaseLock: async () => undefined,
      listRetiringExports: async () => [],
    };
    const run = (stackName: string, template: CloudFormationTemplate, nestedChild?: unknown) =>
      withCutParameters(
        handedOnCutParameters(
          (nestedChild as { input?: { inheritedSecrets?: RecordedSecretValues } } | undefined)?.input
            ?.inheritedSecrets
        ),
        () =>
          scrubStack({ stackName, template } as never, 'us-east-1', backend as never, locks as never, {
            dryRun: true,
            logger: getLogger(),
            ...(nestedChild !== undefined && { nestedChild }),
          } as never)
      );
    const parent = await run(parentName, template, asNested);
    const child = parent.nestedChildren.find((c) => c.logicalId === 'Child');
    await run(`${parentName}~Child`, childOf, child);
    return child?.input?.parameters;
  }

  it.each(CASES)('scrub --verbose, parent then child: $secret via $row, NoEcho $noEcho', async ({ secret, row, noEcho }) => {
    captureLogs();
    const passed = await scrubParentThenChild(
      'Parent',
      parentTemplate(secret, ROWS[row], noEcho),
      noEcho ? childTemplate : plainChildTemplate
    );
    // A block only the resolver can read keeps the number, which the masks hold.
    const handed = row === 'ref' ? secret : String(Number(secret));
    expect(passed?.['C']).toBe(handed);
    expect(readsC()).toBe(true);
    expect(exposed(secret).length === 0).toBe(noEcho);
    expect(childPrints(handed)).toBe(!noEcho);
  });

  it.each(SECRETS)('scrub of a nested parent its own parent fed N from NoEcho: %s', async (secret) => {
    captureLogs();
    const passed = await scrubParentThenChild(
      'Top~Parent',
      parentTemplate(secret, ROWS['ref'], false),
      childTemplate,
      {
        logicalId: 'Parent',
        stackName: 'Top~Parent',
        input: { parameters: { N: secret }, inheritedSecrets: new Map(), noEchoParameters: ['N'] },
      }
    );
    expect(passed?.['C']).toBe(secret);
    expect(readsC()).toBe(true);
    expect(childExposed(secret)).toEqual([]);
  });

  it.each(SECRETS)('diff of a nested parent its own parent fed N from NoEcho: %s', async (secret) => {
    captureLogs();
    await buildDiffTree({
      stackName: 'Top~Parent',
      displayName: 'Top~Parent',
      region: 'us-east-1',
      template: parentTemplate(secret, ROWS['ref'], false),
      nestedTemplates: { Child: join(dir, 'child.json') },
      recursive: true,
      stateBackend: { getState: async (name: string) => ({ state: stateOf(name), etag: 'e' }) } as never,
      diffCalculator: new DiffCalculator(),
      isNestedChild: true,
      parameters: { N: secret },
      inheritedNoEchoParameters: new Set(['N']),
      cfnFallback: false,
    } as never);
    expect(readsC()).toBe(true);
    expect(childExposed(secret)).toEqual([]);
  });

  it.each(SECRETS)("deploy: a plain Number's text is no needle in the row's bag: %s", async (text) => {
    const t = parentTemplate(text);
    delete (t.Parameters!['N'] as { NoEcho?: boolean }).NoEcho;
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    const rowSecrets: RecordedSecretValues = new Map();
    const desiredProps = t.Resources['Child']!.Properties as Record<string, unknown>;
    const resolvedProps = (await resolver.resolve(desiredProps, {
      template: t,
      resources: {},
      parameters: await resolver.resolveParameters(t, undefined),
      recordedSecretValues: rowSecrets,
    })) as Record<string, unknown>;
    const converted = await coerceResolvedProperties(
      {
        options: {},
        secretsRun: {},
        noEchoRun: { noEchoConditions: {} },
        logger: { debug: vi.fn() },
      } as unknown as DeployEngine,
      'Child',
      'AWS::CloudFormation::Stack',
      resolvedProps,
      rowSecrets,
      { template: t, desiredProps }
    );
    expect((converted['Parameters'] as Record<string, unknown>)['C']).toBe(text);
    expect(printingCorpusOf(rowSecrets).has(text)).toBe(false);
  });

  it('deploy: a Number its own parent fed from a NoEcho source hands its text on masked', async () => {
    const t = parentTemplate('1e3');
    delete (t.Parameters!['N'] as { NoEcho?: boolean }).NoEcho;
    const rowSecrets: RecordedSecretValues = new Map();
    const desiredProps = t.Resources['Child']!.Properties as Record<string, unknown>;
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    const resolvedProps = (await resolver.resolve(desiredProps, {
      template: t,
      resources: {},
      parameters: await resolver.resolveParameters(t, undefined),
    })) as Record<string, unknown>;
    await coerceResolvedProperties(
      {
        options: { passedNoEchoParameters: new Set(['N']) },
        secretsRun: {},
        noEchoRun: { noEchoConditions: {} },
        logger: { debug: vi.fn() },
      } as unknown as DeployEngine,
      'Child',
      'AWS::CloudFormation::Stack',
      resolvedProps,
      rowSecrets,
      { template: t, desiredProps }
    );
    expect(printingCorpusOf(rowSecrets).has('1e3')).toBe(true);
  });

  it("deploy: a public Number equal in value to a NoEcho one keeps its text out of the bag", async () => {
    const t = {
      Parameters: {
        S: { Type: 'Number', NoEcho: true, Default: '123450' },
        P: { Type: 'Number', Default: '1.2345e5' },
      },
      Resources: {
        Child: {
          Type: 'AWS::CloudFormation::Stack',
          Properties: {
            TemplateURL: 'https://example.com/child.json',
            Parameters: { CS: { Ref: 'S' }, CP: { Ref: 'P' } },
          },
        },
      },
    } as unknown as CloudFormationTemplate;
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    const rowSecrets: RecordedSecretValues = new Map();
    const desiredProps = t.Resources['Child']!.Properties as Record<string, unknown>;
    const resolvedProps = (await resolver.resolve(desiredProps, {
      template: t,
      resources: {},
      parameters: await resolver.resolveParameters(t, undefined),
      recordedSecretValues: rowSecrets,
    })) as Record<string, unknown>;
    const converted = await coerceResolvedProperties(
      {
        options: {},
        secretsRun: {},
        noEchoRun: { noEchoConditions: {} },
        logger: { debug: vi.fn() },
      } as unknown as DeployEngine,
      'Child',
      'AWS::CloudFormation::Stack',
      resolvedProps,
      rowSecrets,
      { template: t, desiredProps }
    );
    expect(converted['Parameters']).toEqual({ CS: '123450', CP: '1.2345e5' });
    expect(printingCorpusOf(rowSecrets).has('123450')).toBe(true);
    expect(printingCorpusOf(rowSecrets).has('1.2345e5')).toBe(false);
  });

  it.each(SECRETS)("deploy: the row's bag, which the child inherits, masks the text: %s", async (secret) => {
    const t = parentTemplate(secret);
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    const parameters = await resolver.resolveParameters(t, undefined);
    const rowSecrets: RecordedSecretValues = new Map();
    const desiredProps = t.Resources['Child']!.Properties as Record<string, unknown>;
    const resolvedProps = (await resolver.resolve(desiredProps, {
      template: t,
      resources: {},
      parameters,
      recordedSecretValues: rowSecrets,
    })) as Record<string, unknown>;
    expect(printingCorpusOf(rowSecrets).has(String(Number(secret)))).toBe(true);
    const converted = await coerceResolvedProperties(
      {
        options: {},
        secretsRun: {},
        noEchoRun: { noEchoConditions: {} },
        logger: { debug: vi.fn() },
      } as unknown as DeployEngine,
      'Child',
      'AWS::CloudFormation::Stack',
      resolvedProps,
      rowSecrets,
      { template: t, desiredProps }
    );
    expect((converted['Parameters'] as Record<string, unknown>)['C']).toBe(secret);
    expect(printingCorpusOf(rowSecrets).has(secret)).toBe(true);
  });
});
