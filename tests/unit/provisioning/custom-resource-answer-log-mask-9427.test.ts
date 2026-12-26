import { beforeEach, afterEach, describe, expect, it, vi } from 'vite-plus/test';

/**
 * go-to-k/cdkd#9427: a handler can put a NoEcho value, whole or encoded, into the id and the `Data`
 * keys of its answer. No line a create, update or delete logs may show either form, on the Lambda
 * and the SNS route, on SUCCESS and on FAILED.
 */
const mockLambdaSend = vi.fn();
const mockS3Send = vi.fn();
const mockStsSend = vi.fn(() => Promise.resolve({ Account: '123456789012' }));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    lambda: { send: mockLambdaSend },
    sns: { send: vi.fn(() => Promise.resolve({ MessageId: 'm' })) },
    s3: { send: mockS3Send },
    sts: { send: mockStsSend },
  }),
}));

const logged = vi.hoisted(() => [] as string[]);
vi.mock('../../../src/utils/logger.js', () => {
  const record = (...args: unknown[]): void => void logged.push(args.map(String).join(' '));
  const child = {
    debug: record,
    info: record,
    warn: record,
    error: record,
    child: (): unknown => child,
  };
  return { getLogger: () => ({ ...child, child: () => child }) };
});

vi.mock('@aws-sdk/s3-request-presigner', () => ({
  getSignedUrl: () => Promise.resolve('https://s3.example.com/presigned-url'),
}));

import { CustomResourceProvider } from '../../../src/provisioning/providers/custom-resource-provider.js';
import { SECRET_MASK, createSecretMasker } from '../../../src/deployment/secret-redaction.js';
import { resetAccountInfoCache } from '../../../src/deployment/intrinsic-function-resolver.js';

const VALUE = 'noecho "value" 9427';
const ENCODED = Buffer.from(VALUE).toString('base64');
const TYPE = 'Custom::Seed';
const TOKENS = {
  Lambda: 'arn:aws:lambda:us-east-1:123456789012:function:Handler',
  SNS: 'arn:aws:sns:us-east-1:123456789012:Handler',
};
const maskSecrets = (text: string): string =>
  text.split(VALUE).join(SECRET_MASK).split(ENCODED).join(SECRET_MASK);

function answerWith(status: string, id: string, reason = 'because', tail?: string): void {
  mockS3Send.mockImplementation((cmd: { constructor: { name: string } }) =>
    Promise.resolve(
      cmd.constructor.name === 'GetObjectCommand'
        ? {
            Body: {
              transformToString: () =>
                Promise.resolve(
                  JSON.stringify({
                    Status: status,
                    Reason: reason,
                    PhysicalResourceId: id,
                    Data: { [`k-${id}`]: 'v' },
                  })
                ),
            },
          }
        : {}
    )
  );
  mockLambdaSend.mockImplementation(() =>
    Promise.resolve({
      Configuration: { State: 'Active', LastUpdateStatus: 'Successful' },
      ...(tail !== undefined && { LogResult: Buffer.from(tail).toString('base64') }),
    })
  );
}

const cases = (['Lambda', 'SNS'] as const).flatMap((route) =>
  (['create', 'update', 'delete'] as const).flatMap((operation) =>
    (['SUCCESS', 'FAILED'] as const).flatMap((status) =>
      (
        [
          ['whole', VALUE],
          ['encoded', ENCODED],
        ] as const
      ).map(([form, text]) => [route, operation, status, form, text] as const)
    )
  )
);

describe('a custom resource answer that repeats a NoEcho value', () => {
  beforeEach(() => {
    logged.length = 0;
    resetAccountInfoCache();
    process.env['CDKD_CR_AUTHZ_MAX_RETRIES'] = '0';
  });
  afterEach(() => {
    delete process.env['CDKD_CR_AUTHZ_MAX_RETRIES'];
  });

  it.each(cases)('%s, %s, %s: logs no %s form', async (route, operation, status, _form, text) => {
    // Past the 200-character cap of one field, so a cut value is covered too.
    for (const id of [`id-${text}`, `${'x'.repeat(190)}${text}`]) {
      logged.length = 0;
      answerWith(status, id);
      const provider = new CustomResourceProvider({ responseBucket: 'test-bucket' });
      const properties = { ServiceToken: TOKENS[route], A: 'b' };
      const run =
        operation === 'create'
          ? provider.create('Cr', TYPE, properties, { maskSecrets })
          : operation === 'update'
            ? provider.update('Cr', id, TYPE, properties, { ...properties, A: 'a' }, { maskSecrets })
            : provider.delete('Cr', id, TYPE, properties, { maskSecrets, stackDestroy: true });
      await Promise.resolve(run).catch(() => undefined);

      const all = logged.join('\n');
      expect(all).toContain('Got S3 response for Cr');
      expect(all).toContain(SECRET_MASK);
      expect(all).not.toContain(text);
      expect(all).not.toContain(JSON.stringify(text).slice(1, -1));
      // What a cut leaves of the value.
      expect(all).not.toContain(`x${text.slice(0, 6)}`);
    }
  });

  const short = (['Lambda', 'SNS'] as const).flatMap((route) =>
    (['create', 'update', 'delete'] as const).flatMap((operation) =>
      (
        [
          ['SUCCESS', undefined],
          ['FAILED', undefined],
          // cdkd adds its own words to the reason of this one.
          ['FAILED', 'User: x is not authorized to perform: s3:GetObject'],
        ] as const
      ).map(([status, tail]) => [route, operation, status, tail] as const)
    )
  );
  it.each(short)(
    '%s, %s, %s, log tail %s: shows no value under the masker floor that is the whole id or reason',
    async (route, operation, status, tail) => {
      const text = '~9Q';
      const bag = new Map([[text, 'the parameter']]);
      const mask = createSecretMasker(bag);
      expect(mask(`a sentence with ${text} in it`)).toContain(text);
      answerWith(status, text, text, tail);
      const provider = new CustomResourceProvider({ responseBucket: 'test-bucket' });
      const properties = { ServiceToken: TOKENS[route], A: 'b' };
      const context = { maskSecrets: mask };
      const run =
        operation === 'create'
          ? provider.create('Cr', TYPE, properties, context)
          : operation === 'update'
            ? provider.update('Cr', text, TYPE, properties, { ...properties, A: 'a' }, context)
            : provider.delete('Cr', text, TYPE, properties, { ...context, stackDestroy: true });
      const failure = await Promise.resolve(run).then(
        () => undefined,
        (error: unknown) => (error as Error).message
      );
      expect(failure !== undefined).toBe(status === 'FAILED' && operation !== 'delete');

      const all = [...logged, failure ?? ''].filter((l) => !l.includes('Data keys')).join('\n');
      expect(all).toContain(SECRET_MASK);
      expect(all).not.toContain(text);
      if (tail !== undefined && route === 'Lambda') {
        expect(all).toContain(`${SECRET_MASK} [cdkd: the reason carried no authorization wording`);
      }
      const answer = logged.find((l) => l.includes('Got S3 response for Cr'));
      expect(answer).toContain(`PhysicalResourceId="${SECRET_MASK}"`);
    }
  );
});
