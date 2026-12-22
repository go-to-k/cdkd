import { describe, it, expect, vi } from 'vite-plus/test';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { StackState } from '../../../src/types/state.js';
import { STATE_SCHEMA_VERSION_CURRENT } from '../../../src/types/state.js';

const SECRET_NAME = 'cdkd-2745-import-pin';
const SECRET_ARN = `arn:aws:secretsmanager:us-east-1:111111111111:secret:${SECRET_NAME}-AbCdEf`;
/** Two characters on purpose: below `MIN_NEEDLE_LENGTH`, so the value scan cannot catch it. */
const PIN = 'q7';

const askedSecretIds: string[] = [];

const warn = vi.fn();
vi.mock('../../../src/utils/logger.js', () => {
  const fns = {
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn,
    error: vi.fn(),
    child: () => fns,
  };
  return { getLogger: () => fns };
});

vi.mock('../../../src/provisioning/cloud-control-provider.js', () => ({
  CloudControlProvider: { isSupportedResourceType: vi.fn(() => true) },
}));

vi.mock('@aws-sdk/client-secrets-manager', async (importOriginal) => {
  const actual = (await importOriginal()) as object;
  class FakeSecretsManagerClient {
    readonly config = { region: () => Promise.resolve('us-east-1') };
    constructor(_config?: unknown) {}
    async send(command: { input?: { SecretId?: string } }): Promise<unknown> {
      const id = command.input?.SecretId;
      if (id !== undefined) askedSecretIds.push(id);
      if (id !== SECRET_NAME && id !== SECRET_ARN) {
        const notFound = new Error("Secrets Manager can't find the specified secret.");
        notFound.name = 'ResourceNotFoundException';
        throw notFound;
      }
      return { SecretString: JSON.stringify({ pin: PIN }) };
    }
    destroy(): void {}
  }
  return { ...actual, SecretsManagerClient: FakeSecretsManagerClient };
});

const { resolveImportedProperties } = await import('../../../src/cli/commands/import.js');
const { getLogger } = await import('../../../src/utils/logger.js');
const { isSameGenerationBag } = await import('../../../src/deployment/secret-redaction.js');

const LITERAL_LEAF = `port:{{resolve:secretsmanager:${SECRET_NAME}:SecretString:pin}}`;
const L2_JOIN = {
  'Fn::Join': ['', ['port:{{resolve:secretsmanager:', { Ref: 'Sec' }, ':SecretString:pin::}}']],
};
const L2_EXPRESSION = `port:{{resolve:secretsmanager:${SECRET_ARN}:SecretString:pin::}}`;

function stateWith(properties: Record<string, unknown>): StackState {
  return {
    version: STATE_SCHEMA_VERSION_CURRENT,
    stackName: 'import-2745',
    region: 'us-east-1',
    resources: {
      Sec: {
        physicalId: SECRET_ARN,
        resourceType: 'AWS::SecretsManager::Secret',
        properties: { Name: SECRET_NAME },
      },
      Param: {
        physicalId: 'param-phys',
        resourceType: 'AWS::SSM::Parameter',
        properties: structuredClone(properties),
      },
    },
    outputs: {},
    lastModified: 0,
  } satisfies StackState;
}

const TEMPLATE = {
  Resources: {
    Sec: { Type: 'AWS::SecretsManager::Secret', Properties: { Name: SECRET_NAME } },
    Param: { Type: 'AWS::SSM::Parameter', Properties: {} },
  },
} as CloudFormationTemplate;

async function runImport(properties: Record<string, unknown>): Promise<{
  properties: Record<string, unknown>;
  refused: Set<string>;
  asked: string[];
}> {
  askedSecretIds.length = 0;
  warn.mockClear();
  const state = stateWith(properties);
  const refused = await resolveImportedProperties(
    state,
    TEMPLATE,
    'us-east-1',
    {} as never,
    getLogger()
  );
  return { properties: state.resources['Param']!.properties, refused, asked: [...askedSecretIds] };
}

function expectResolved(
  run: { properties: Record<string, unknown>; refused: Set<string> },
  fetchedAs: string,
  asked: string[]
): void {
  expect(run.refused.has('Param')).toBe(false);
  expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('Failed to resolve intrinsics'));
  expect(asked).toContain(fetchedAs);
  expect(isSameGenerationBag(run.properties)).toBe(false);
}

describe('cdkd import persists a sub-floor embedded secret as its expression (issue #2745)', () => {
  it('for a LITERAL leaf embedding a 2-character reference', async () => {
    const run = await runImport({ Type: 'String', Value: LITERAL_LEAF });

    expect(run.properties).toEqual({ Type: 'String', Value: LITERAL_LEAF });
    expectResolved(run, SECRET_NAME, run.asked);
  });

  it('for the L2 Fn::Join shape, as the assembled ARN-form expression (the first site decides this)', async () => {
    const run = await runImport({ Type: 'String', Value: L2_JOIN });

    expect(run.properties).toEqual({ Type: 'String', Value: L2_EXPRESSION });
    expectResolved(run, SECRET_ARN, run.asked);
  });

  it('keeps the resolved bag as is when the resolver recorded nothing', async () => {
    const run = await runImport({ Type: 'String', Value: `port:${PIN}` });

    expect(run.properties).toEqual({ Type: 'String', Value: `port:${PIN}` });
    expect(run.refused.has('Param')).toBe(false);
    expect(run.asked).toEqual([]);
  });
});
