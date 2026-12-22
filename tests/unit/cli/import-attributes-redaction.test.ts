/**
 * Assert the whole bag with `toEqual`: a bare "no plaintext" check also passes if the key is
 * dropped.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { StackState } from '../../../src/types/state.js';
import { STATE_SCHEMA_VERSION_CURRENT } from '../../../src/types/state.js';

const SECRET_ID = 'cdkd-2847-attrs';
const PLAINTEXT = 'attrs-decrypted-value-2847';
const SECRET_ID_2 = 'cdkd-2847-attrs-two';
const PLAINTEXT_2 = 'attrs-second-decrypted-2847';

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

vi.mock('../../../src/provisioning/cloud-control-provider.js', () => ({
  CloudControlProvider: { isSupportedResourceType: vi.fn(() => true) },
}));

vi.mock('@aws-sdk/client-secrets-manager', async (importOriginal) => {
  const actual = (await importOriginal()) as object;
  class FakeSecretsManagerClient {
    readonly config = { region: () => Promise.resolve('us-east-1') };
    constructor(_config?: unknown) {}
    async send(command: { input?: { SecretId?: string } }): Promise<unknown> {
      if (command.input?.SecretId === SECRET_ID_2) {
        return { SecretString: JSON.stringify({ pw: PLAINTEXT_2 }) };
      }
      if (command.input?.SecretId !== SECRET_ID) {
        const notFound = new Error("Secrets Manager can't find the specified secret.");
        notFound.name = 'ResourceNotFoundException';
        throw notFound;
      }
      return { SecretString: JSON.stringify({ pw: PLAINTEXT }) };
    }
    destroy(): void {}
  }
  return { ...actual, SecretsManagerClient: FakeSecretsManagerClient };
});

const { resolveImportedProperties } = await import('../../../src/cli/commands/import.js');
const { getLogger } = await import('../../../src/utils/logger.js');

const TOKEN = `{{resolve:secretsmanager:${SECRET_ID}:SecretString:pw::}}`;
const TOKEN_2 = `{{resolve:secretsmanager:${SECRET_ID_2}:SecretString:pw::}}`;
const MISSING_TOKEN = '{{resolve:secretsmanager:cdkd-2847-absent:SecretString:pw::}}';

function stateWith(
  properties: Record<string, unknown>,
  attributes: Record<string, unknown> | undefined
): StackState {
  return {
    version: STATE_SCHEMA_VERSION_CURRENT,
    stackName: 'attrs-stack',
    region: 'us-east-1',
    resources: {
      Res: {
        physicalId: 'res-phys',
        resourceType: 'AWS::SQS::Queue',
        properties: structuredClone(properties),
        ...(attributes !== undefined && { attributes: structuredClone(attributes) }),
      },
    },
    outputs: {},
    lastModified: 0,
  } satisfies StackState;
}

const TEMPLATE = {
  Resources: { Res: { Type: 'AWS::SQS::Queue', Properties: {} } },
} as CloudFormationTemplate;

async function run(state: StackState): Promise<void> {
  await resolveImportedProperties(
    state,
    TEMPLATE,
    'us-east-1',
    {} as never,
    getLogger()
  );
}

describe('cdkd import redacts ResourceState.attributes (issue #2847)', () => {
  it('persists the MASK, not a raw physical id, for a Ref whose recovery key is masked', async () => {
    const state: StackState = {
      version: STATE_SCHEMA_VERSION_CURRENT,
      stackName: 'attrs-stack',
      region: 'us-east-1',
      resources: {
        Sel: {
          physicalId: 'sel-2847_plan-2847',
          resourceType: 'AWS::Backup::BackupSelection',
          properties: {},
          attributes: { SelectionId: '***' },
        },
        Other: {
          physicalId: 'other-phys',
          resourceType: 'AWS::SQS::Queue',
          properties: { QueueName: { Ref: 'Sel' } },
        },
      },
      outputs: {},
      lastModified: 0,
    } satisfies StackState;

    await resolveImportedProperties(
      state,
      {
        Resources: {
          Sel: { Type: 'AWS::Backup::BackupSelection', Properties: {} },
          Other: { Type: 'AWS::SQS::Queue', Properties: { QueueName: { Ref: 'Sel' } } },
        },
      } as CloudFormationTemplate,
      'us-east-1',
      {} as never,
      getLogger()
    );

    expect(state.resources['Other']?.properties).toEqual({ QueueName: '***' });
    expect(JSON.stringify(state.resources['Other'])).not.toContain('sel-2847_plan-2847');
  });

  it('rewrites a decrypted secret AWS echoed into attributes back onto its expression', async () => {
    const state = stateWith(
      { Detail: { pw: TOKEN } },
      { QueueArn: 'arn:aws:sqs:us-east-1:111122223333:q', Password: PLAINTEXT }
    );

    await run(state);

    expect(state.resources['Res']?.attributes).toEqual({
      QueueArn: 'arn:aws:sqs:us-east-1:111122223333:q',
      Password: TOKEN,
    });
    expect(JSON.stringify(state.resources['Res'])).not.toContain(PLAINTEXT);
  });

  it('redacts on the THROW arm too — a resolve that recorded one needle before failing on the next', async () => {
    const state = stateWith(
      // Order matters: the first reference must record its secret before the second one throws.
      { Good: TOKEN_2, Bad: MISSING_TOKEN },
      { Password: PLAINTEXT_2 }
    );

    await run(state);

    expect(state.resources['Res']?.attributes).toEqual({ Password: TOKEN_2 });
    expect(JSON.stringify(state.resources['Res'])).not.toContain(PLAINTEXT_2);
  });

  it('leaves attributes untouched when the resource resolved no secret at all', async () => {
    const state = stateWith(
      { Detail: { name: 'plain' } },
      { QueueArn: 'arn:aws:sqs:us-east-1:111122223333:q', VisibilityTimeout: 30 }
    );

    await run(state);

    expect(state.resources['Res']?.attributes).toEqual({
      QueueArn: 'arn:aws:sqs:us-east-1:111122223333:q',
      VisibilityTimeout: 30,
    });
  });

  it('tolerates a resource with no attributes bag at all', async () => {
    const state = stateWith({ Detail: { pw: TOKEN } }, undefined);

    await run(state);

    expect(state.resources['Res']?.attributes).toBeUndefined();
    expect(state.resources['Res']?.properties).toEqual({ Detail: { pw: TOKEN } });
  });
});
