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

const parentTemplate = (secret: string): CloudFormationTemplate =>
  ({
    Parameters: { N: { Type: 'Number', NoEcho: true, Default: secret } },
    Resources: {
      Child: {
        Type: 'AWS::CloudFormation::Stack',
        Metadata: { 'aws:asset:path': 'child.json' },
        Properties: { TemplateURL: 'https://example.com/child.json', Parameters: { C: { Ref: 'N' } } },
      },
    },
  }) as unknown as CloudFormationTemplate;

const childTemplate = {
  Parameters: { C: { Type: 'String' } },
  Resources: {
    Read: { Type: 'AWS::SecretsManager::Secret', Properties: { SecretString: { Ref: 'C' } } },
  },
} as unknown as CloudFormationTemplate;

function stateOf(stackName: string): StackState {
  const resources =
    stackName === 'Parent'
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

/** A child line that reads C, so a vacuous pass (the child never ran) fails. */
const readsC = (): boolean => logs.some((line) => line.includes('parameter: C'));

describe('a NoEcho Number handed to a nested stack as its text stays masked there (#9385)', () => {
  it.each(SECRETS)('diff --recursive --verbose: %s', async (secret) => {
    captureLogs();
    await buildDiffTree({
      stackName: 'Parent',
      displayName: 'Parent',
      region: 'us-east-1',
      template: parentTemplate(secret),
      nestedTemplates: { Child: join(dir, 'child.json') },
      recursive: true,
      stateBackend: { getState: async (name: string) => ({ state: stateOf(name), etag: 'e' }) } as never,
      diffCalculator: new DiffCalculator(),
      isNestedChild: false,
      cfnFallback: false,
    } as never);
    expect(readsC()).toBe(true);
    expect(exposed(secret)).toEqual([]);
  });

  it.each(SECRETS)('scrub --verbose of the parent, then of its child: %s', async (secret) => {
    captureLogs();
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
    const parent = await run('Parent', parentTemplate(secret));
    const child = parent.nestedChildren.find((c) => c.logicalId === 'Child');
    expect(child?.input?.parameters['C']).toBe(secret);
    await run('Parent~Child', childTemplate, child);
    expect(readsC()).toBe(true);
    expect(exposed(secret)).toEqual([]);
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
