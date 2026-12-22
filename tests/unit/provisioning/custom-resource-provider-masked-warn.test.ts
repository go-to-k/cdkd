import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

/**
 * The caller discards `parseLambdaPayload`'s error, so these tests read what `JSON.stringify`
 * renders during the invocation.
 */

const mockLambdaSend = vi.fn();
const mockSnsSend = vi.fn();
const mockS3Send = vi.fn();
const mockStsSend = vi.fn(() => Promise.resolve({ Account: '123456789012' }));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    lambda: { send: mockLambdaSend },
    sns: { send: mockSnsSend },
    s3: { send: mockS3Send },
    sts: { send: mockStsSend },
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

vi.mock('@aws-sdk/s3-request-presigner', () => ({
  getSignedUrl: vi.fn(async () => 'https://s3.example.com/presigned-url'),
}));

import { CustomResourceProvider } from '../../../src/provisioning/providers/custom-resource-provider.js';
import {
  createSecretMasker,
  SECRET_MASK,
  type RecordedSecretValues,
} from '../../../src/deployment/secret-redaction.js';

const SERVICE_TOKEN = 'arn:aws:lambda:us-east-1:123456789012:function:Stack-Handler';
const RESOURCE_TYPE = 'Custom::Issue2178';

const SECRET_PLAINTEXT = 'customres2178-payload-plaintext';

/**
 * Keep the payloads as literals: the recorder captures every `JSON.stringify`, so building them
 * that way would seed the transcript.
 */
const BAD_PAYLOAD = `{"PhysicalResourceId":{"nested":{"bad":"${SECRET_PLAINTEXT}"}}}`;
const BAD_PAYLOAD_NON_SECRET = `{"PhysicalResourceId":{"nested":{"bad":"ordinary-handler-junk"}}}`;

/** Must be computed before the `JSON.stringify` recorder is installed. */
const realStringify = JSON.stringify;
const MASKED_RENDERING = realStringify({ PhysicalResourceId: { nested: { bad: SECRET_MASK } } });
const RAW_RENDERING = realStringify({
  PhysicalResourceId: { nested: { bad: SECRET_PLAINTEXT } },
});

function maskSecrets(): (text: string) => string {
  const bag: RecordedSecretValues = new Map([
    [SECRET_PLAINTEXT, '{{resolve:secretsmanager:cr/data:SecretString:v::}}'],
  ]);
  return createSecretMasker(bag);
}

function wireFlow(payloadJson: string): void {
  mockS3Send.mockImplementation((command: { constructor: { name: string } }) => {
    if (command.constructor.name === 'GetObjectCommand') {
      return Promise.resolve({
        Body: {
          transformToString: () =>
            Promise.resolve(
              '{"Status":"SUCCESS","PhysicalResourceId":"phys-2178","Data":{"Out":"ok"}}'
            ),
        },
      });
    }
    return Promise.resolve({});
  });

  mockLambdaSend.mockImplementation((command: { constructor: { name: string } }) => {
    if (command.constructor.name === 'InvokeCommand') {
      return Promise.resolve({ Payload: Buffer.from(payloadJson, 'utf8') });
    }
    return Promise.resolve({ Configuration: { State: 'Active', LastUpdateStatus: 'Successful' } });
  });
}

function makeProvider(): CustomResourceProvider {
  return new CustomResourceProvider({
    responseBucket: 'test-bucket',
    asyncResponseTimeoutMs: 10_000,
  });
}

async function renderingsDuring(drive: () => Promise<unknown>): Promise<string> {
  const rendered: string[] = [];
  const spy = vi.spyOn(JSON, 'stringify');
  spy.mockImplementation(((value: unknown, replacer?: unknown, space?: unknown) => {
    const out = realStringify(value as never, replacer as never, space as never);
    if (typeof out === 'string') rendered.push(out);
    return out;
  }) as typeof JSON.stringify);

  try {
    await drive();
  } finally {
    spy.mockRestore();
  }
  return rendered.join('\n---\n');
}

describe('CustomResourceProvider masks the invalid-payload refusal (issue #2178)', () => {
  let provider: CustomResourceProvider;

  beforeEach(() => {
    mockLambdaSend.mockReset();
    mockSnsSend.mockReset();
    mockS3Send.mockReset();
    provider = makeProvider();
  });

  it('masks the resolved secret in the payload the create() refusal renders', async () => {
    wireFlow(BAD_PAYLOAD);

    const rendered = await renderingsDuring(() =>
      provider.create('MyCR', RESOURCE_TYPE, { ServiceToken: SERVICE_TOKEN }, {
        maskSecrets: maskSecrets(),
      })
    );

    expect(rendered).toContain(MASKED_RENDERING);
    expect(rendered).not.toContain(SECRET_PLAINTEXT);
  });

  it('masks the resolved secret in the payload the update() refusal renders', async () => {
    wireFlow(BAD_PAYLOAD);

    const rendered = await renderingsDuring(() =>
      provider.update(
        'MyCR',
        'phys-2178',
        RESOURCE_TYPE,
        { ServiceToken: SERVICE_TOKEN, Changed: 'yes' },
        { ServiceToken: SERVICE_TOKEN, Changed: 'no' },
        { maskSecrets: maskSecrets() }
      )
    );

    expect(rendered).toContain(MASKED_RENDERING);
    expect(rendered).not.toContain(SECRET_PLAINTEXT);
  });

  it('hands the threaded masker the raw leaf and takes back the marker', async () => {
    wireFlow(BAD_PAYLOAD);

    const real = maskSecrets();
    const maskSpy = vi.fn((text: string) => real(text));

    await provider.create('MyCR', RESOURCE_TYPE, { ServiceToken: SERVICE_TOKEN }, {
      maskSecrets: maskSpy,
    });

    const call = maskSpy.mock.calls.findIndex(([text]) => text === SECRET_PLAINTEXT);
    expect(call).toBeGreaterThanOrEqual(0);
    expect(maskSpy.mock.results[call]?.value).toBe(SECRET_MASK);
  });

  it('leaves the plaintext INTACT when no context is supplied — the control', async () => {
    wireFlow(BAD_PAYLOAD);

    const rendered = await renderingsDuring(() =>
      provider.create('MyCR', RESOURCE_TYPE, { ServiceToken: SERVICE_TOKEN })
    );

    expect(rendered).toContain(RAW_RENDERING);
    expect(rendered).toContain(SECRET_PLAINTEXT);
  });

  it('masks the resolved secret in the payload the delete() refusal renders', async () => {
    wireFlow(BAD_PAYLOAD);

    const rendered = await renderingsDuring(() =>
      provider.delete('MyCR', 'phys-2178', RESOURCE_TYPE, { ServiceToken: SERVICE_TOKEN }, {
        maskSecrets: maskSecrets(),
      })
    );

    expect(rendered).toContain(MASKED_RENDERING);
    expect(rendered).not.toContain(SECRET_PLAINTEXT);
  });

  it('masks both the caller secret and a re-resolved NoEcho value on a delete', async () => {
    const NOECHO = 'customres2007-noecho-plaintext';
    wireFlow(
      `{"PhysicalResourceId":{"nested":{"bad":"${SECRET_PLAINTEXT}","echo":"${NOECHO}"}}}`
    );

    const rendered = await renderingsDuring(() =>
      provider.delete(
        'MyCR',
        'phys-2178',
        RESOURCE_TYPE,
        { ServiceToken: SERVICE_TOKEN, Pw: SECRET_MASK },
        {
          maskSecrets: maskSecrets(),
          recordedNoEchoLeaves: [['Pw']],
          noEchoDeleteValues: {
            leaves: [{ coordinate: ['Pw'], value: NOECHO }],
            maskSecrets: (text) => text.split(NOECHO).join(SECRET_MASK),
          },
        }
      )
    );

    // Filter to the refusal: the request to the handler is stringified too and legitimately
    // carries the NoEcho value.
    const refusal = rendered.split('\n---\n').filter((r) => r.includes('"nested"'));
    expect(refusal.length).toBeGreaterThan(0);
    expect(refusal.join('\n')).toContain('"echo":');
    expect(refusal.join('\n')).not.toContain(SECRET_PLAINTEXT);
    expect(refusal.join('\n')).not.toContain(NOECHO);
  });

  it('masks a re-resolved NoEcho value that CONTAINS a caller secret whole', async () => {
    const NOECHO = `noechohead-${SECRET_PLAINTEXT}-noechotail`;
    wireFlow(`{"PhysicalResourceId":{"nested":{"echo":"${NOECHO}"}}}`);

    const rendered = await renderingsDuring(() =>
      provider.delete(
        'MyCR',
        'phys-2178',
        RESOURCE_TYPE,
        { ServiceToken: SERVICE_TOKEN, Pw: SECRET_MASK },
        {
          maskSecrets: maskSecrets(),
          recordedNoEchoLeaves: [['Pw']],
          noEchoDeleteValues: {
            leaves: [{ coordinate: ['Pw'], value: NOECHO }],
            maskSecrets: (text) => text.split(NOECHO).join(SECRET_MASK),
          },
        }
      )
    );

    const refusal = rendered
      .split('\n---\n')
      .filter((r) => r.includes('"nested"'))
      .join('\n');
    expect(refusal).toContain(`"echo":"${SECRET_MASK}"`);
    expect(refusal).not.toContain('noechohead');
    expect(refusal).not.toContain('noechotail');
  });

  it('leaves the delete() rendering INTACT when the caller passes no masker — the control', async () => {
    wireFlow(BAD_PAYLOAD);

    const rendered = await renderingsDuring(() =>
      provider.delete('MyCR', 'phys-2178', RESOURCE_TYPE, { ServiceToken: SERVICE_TOKEN })
    );

    expect(rendered).toContain(RAW_RENDERING);
  });

  it('does not mangle a non-secret payload when a masker IS supplied', async () => {
    wireFlow(BAD_PAYLOAD_NON_SECRET);

    const rendered = await renderingsDuring(() =>
      provider.create('MyCR', RESOURCE_TYPE, { ServiceToken: SERVICE_TOKEN }, {
        maskSecrets: maskSecrets(),
      })
    );

    expect(rendered).toContain('ordinary-handler-junk');
    expect(rendered).not.toContain(SECRET_MASK);
  });
});
