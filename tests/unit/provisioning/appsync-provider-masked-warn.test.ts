import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const { mockSend } = vi.hoisted(() => ({ mockSend: vi.fn() }));

vi.mock('@aws-sdk/client-appsync', async () => {
  const actual = await vi.importActual<typeof import('@aws-sdk/client-appsync')>(
    '@aws-sdk/client-appsync'
  );
  return {
    ...actual,
    AppSyncClient: vi.fn(() => ({
      send: mockSend,
      config: { region: () => Promise.resolve('us-east-1') },
    })),
  };
});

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

vi.mock('../../../src/deployment/intrinsic-function-resolver.js', () => ({
  getAccountInfo: () =>
    Promise.resolve({ partition: 'aws', region: 'us-east-1', accountId: '123456789012' }),
}));

import { AppSyncProvider } from '../../../src/provisioning/providers/appsync-provider.js';
import {
  createSecretMasker,
  SECRET_MASK,
  type RecordedSecretValues,
} from '../../../src/deployment/secret-redaction.js';

const DATASOURCE_TYPE = 'AWS::AppSync::DataSource';

const SECRET_PLAINTEXT = 'appsync2178-deltasync-plaintext';

function maskSecrets(): (text: string) => string {
  const bag: RecordedSecretValues = new Map([
    [SECRET_PLAINTEXT, `{{resolve:secretsmanager:appsync/ttl:SecretString:v::}}`],
  ]);
  return createSecretMasker(bag);
}

/** Nested on purpose: a top-level scalar would not prove that `maskDeep` descends. */
function badTtl(): unknown {
  return { nested: { bad: SECRET_PLAINTEXT } };
}

const MASKED_RENDERING = JSON.stringify({ nested: { bad: SECRET_MASK } });
const RAW_RENDERING = JSON.stringify({ nested: { bad: SECRET_PLAINTEXT } });

function dataSourceProps(ttl: unknown): Record<string, unknown> {
  return {
    ApiId: 'api123',
    Name: 'MyDataSource',
    Type: 'AMAZON_DYNAMODB',
    DynamoDBConfig: {
      TableName: 'my-table',
      AwsRegion: 'us-east-1',
      DeltaSyncConfig: { BaseTableTTL: ttl },
    },
  };
}

async function refusalMessage(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error('expected the DeltaSync TTL refusal, but the call resolved');
}

describe('AppSyncProvider DeltaSync TTL refusal masks the resolved value (issue #2178)', () => {
  let provider: AppSyncProvider;

  beforeEach(() => {
    mockSend.mockReset();
    provider = new AppSyncProvider();
  });

  it('masks the resolved secret in the create() refusal', async () => {
    const message = await refusalMessage(
      provider.create('MyDataSource', DATASOURCE_TYPE, dataSourceProps(badTtl()), {
        maskSecrets: maskSecrets(),
      })
    );

    expect(message).toContain('must be a number of minutes');
    expect(message).toContain(MASKED_RENDERING);
    expect(message).toContain(SECRET_MASK);
    expect(message).not.toContain(SECRET_PLAINTEXT);
  });

  it('masks the resolved secret in the update() refusal', async () => {
    const message = await refusalMessage(
      provider.update(
        'MyDataSource',
        'api123|MyDataSource',
        DATASOURCE_TYPE,
        dataSourceProps(badTtl()),
        dataSourceProps(60),
        { maskSecrets: maskSecrets() }
      )
    );

    expect(message).toContain('must be a number of minutes');
    expect(message).toContain(MASKED_RENDERING);
    expect(message).toContain(SECRET_MASK);
    expect(message).not.toContain(SECRET_PLAINTEXT);
  });

  it('masks the DeltaSyncTableTTL refusal too — the second site the masker reaches', async () => {
    const props = dataSourceProps(30);
    (
      (props['DynamoDBConfig'] as Record<string, unknown>)['DeltaSyncConfig'] as Record<
        string,
        unknown
      >
    )['DeltaSyncTableTTL'] = badTtl();

    const message = await refusalMessage(
      provider.create('MyDataSource', DATASOURCE_TYPE, props, { maskSecrets: maskSecrets() })
    );

    expect(message).toContain('DeltaSyncTableTTL');
    expect(message).toContain(SECRET_MASK);
    expect(message).not.toContain(SECRET_PLAINTEXT);
  });

  it('leaves the plaintext INTACT when no context is supplied — the control', async () => {
    const message = await refusalMessage(
      provider.create('MyDataSource', DATASOURCE_TYPE, dataSourceProps(badTtl()))
    );

    expect(message).toContain('must be a number of minutes');
    expect(message).toContain(RAW_RENDERING);
    expect(message).toContain(SECRET_PLAINTEXT);
    expect(message).not.toContain(SECRET_MASK);
  });

  it('leaves the plaintext INTACT for a context that carries no masker', async () => {
    const message = await refusalMessage(
      provider.create('MyDataSource', DATASOURCE_TYPE, dataSourceProps(badTtl()), {
        replayingState: true,
      })
    );

    expect(message).toContain(SECRET_PLAINTEXT);
  });

  it('does not mangle a non-secret value when a masker IS supplied', async () => {
    const message = await refusalMessage(
      provider.create(
        'MyDataSource',
        DATASOURCE_TYPE,
        dataSourceProps({ nested: { bad: 'definitely-not-a-ttl' } }),
        { maskSecrets: maskSecrets() }
      )
    );

    expect(message).toContain('definitely-not-a-ttl');
    expect(message).not.toContain(SECRET_MASK);
  });
});
