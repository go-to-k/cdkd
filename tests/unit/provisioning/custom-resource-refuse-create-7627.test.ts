import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

/**
 * go-to-k/cdkd#7627: `CustomResourceProvider.refuseCreate` is `create()`'s
 * pre-flight, which a destroy-then-create replacement runs BEFORE deleting the
 * old resource. The provider is not in the SDK wire harness, so this pins its
 * three call-free refusals here: a missing ServiceToken, a ServiceToken that
 * is not a string, and a property that resolved to a secret's plaintext
 * (`refuseResolvedSecret`, go-to-k/cdkd#4009). Each must throw from
 * `refuseCreate` exactly what `create()` throws, with no call sent; a valid
 * bag must not throw.
 */

const send = vi.hoisted(() => vi.fn());
const stubClient = vi.hoisted(
  () => () => ({ send, config: { region: () => Promise.resolve('us-east-1') } })
);

vi.mock('@aws-sdk/client-lambda', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('@aws-sdk/client-lambda');
  return { ...actual, LambdaClient: vi.fn(stubClient) };
});
vi.mock('@aws-sdk/client-sns', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('@aws-sdk/client-sns');
  return { ...actual, SNSClient: vi.fn(stubClient) };
});
vi.mock('@aws-sdk/client-s3', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('@aws-sdk/client-s3');
  return { ...actual, S3Client: vi.fn(stubClient) };
});

import { CustomResourceProvider } from '../../../src/provisioning/providers/custom-resource-provider.js';
import { withCurrentResourceSecrets } from '../../../src/deployment/resource-secrets-scope.js';

const TYPE = 'Custom::Probe';
const TOKEN = 'arn:aws:lambda:us-east-1:123456789012:function:Probe-Handler';
const SECRET = 'p1aintext-secret-value';
const SECRETS = new Map<string, string>([[SECRET, '{{resolve:ssm:/app/pw}}']]);

/** The message `fn` throws, or `undefined` when it does not throw. */
async function thrownMessage(fn: () => unknown): Promise<string | undefined> {
  try {
    await fn();
    return undefined;
  } catch (error) {
    return (error as Error).message;
  }
}

describe('CustomResourceProvider.refuseCreate mirrors create() (go-to-k/cdkd#7627)', () => {
  beforeEach(() => {
    send.mockReset();
  });

  const cases: ReadonlyArray<readonly [string, Record<string, unknown>, RegExp]> = [
    ['a missing ServiceToken', { Size: '1' }, /ServiceToken is required for custom resource R/],
    [
      'a ServiceToken that is not a string',
      { ServiceToken: { Ref: 'Fn' } },
      /ServiceToken is not a resolved string ARN \(got object\)/,
    ],
    [
      'a property resolved to a secret',
      { ServiceToken: TOKEN, Password: SECRET },
      /Custom resource R: Password resolved to the value of a secret/,
    ],
  ];

  for (const [label, properties, pattern] of cases) {
    it(`refuses ${label} with create()'s message, sending nothing`, async () => {
      const provider = new CustomResourceProvider();
      const fromRefuse = await withCurrentResourceSecrets(SECRETS, () =>
        thrownMessage(() => provider.refuseCreate('R', TYPE, properties))
      );
      const fromCreate = await withCurrentResourceSecrets(SECRETS, () =>
        thrownMessage(() => provider.create('R', TYPE, properties))
      );
      expect(fromRefuse).toMatch(pattern);
      expect(fromRefuse).toBe(fromCreate);
      // The resolved-secret refusal quotes paths only, never the value.
      expect(fromRefuse).not.toContain(SECRET);
      expect(send).not.toHaveBeenCalled();
    });
  }

  it('does not throw for a valid bag, and returns synchronously with no call', () => {
    const provider = new CustomResourceProvider();
    // A bag bound for the resource that holds a resolved secret refuses the
    // whole bag (`carriesResolvedSecret`), so the valid case binds an empty one.
    const result = withCurrentResourceSecrets(new Map(), () =>
      provider.refuseCreate('R', TYPE, { ServiceToken: TOKEN, Size: '1' })
    );
    expect(result).toBe(TOKEN);
    expect(send).not.toHaveBeenCalled();
  });
});
