/** What the tests of held references put in the place of AWS and the logger. Imports no source. */
import { createHmac } from 'node:crypto';

import { currentLogLineMasker } from '../../../src/utils/log-line-masker.js';

/** `all` is what each call was given; `printed` is what the logger makes of it. */
export const logged = { warn: [] as string[], all: [] as string[], printed: [] as string[] };

export function loggerModule(): object {
  const line =
    (sink?: string[]) =>
    (...args: unknown[]): void => {
      const text = args.map(String).join(' ');
      logged.all.push(text);
      logged.printed.push(currentLogLineMasker()?.(text) ?? text);
      sink?.push(text);
    };
  const fns: Record<string, unknown> = {
    setLevel: () => undefined,
    debug: line(),
    info: line(),
    warn: line(logged.warn),
    error: line(),
    child: () => fns,
  };
  return { getLogger: () => fns };
}

export const aws = {
  /** Stands before each public parameter's value. */
  open: '',
  calls: 0,
  secretReads: 0,
  secret: { long: 'plain-secret-value', short: 'q7' },
  missing: false,
  /** Every value the secret has had; the index makes its VersionId. */
  versions: [] as string[],
  sm: async (command?: { input?: { VersionId?: string } }): Promise<unknown> => {
    aws.calls++;
    aws.secretReads++;
    if (aws.missing) {
      throw Object.assign(new Error("can't find the specified secret"), {
        name: 'ResourceNotFoundException',
      });
    }
    const now = JSON.stringify(aws.secret);
    if (!aws.versions.includes(now)) aws.versions.push(now);
    const idOf = (index: number): string => `${index + 1}`.repeat(8) + '-2222-3333-4444-555555555555';
    const pin = command?.input?.VersionId;
    const at =
      pin === undefined
        ? aws.versions.indexOf(now)
        : aws.versions.findIndex((_, index) => idOf(index) === pin);
    return { SecretString: aws.versions[at], VersionId: idOf(at) };
  },
  ssm: async (command: { input?: { Name?: string } }): Promise<unknown> => {
    aws.calls++;
    const name = command.input?.Name ?? '';
    if (name.includes('{{')) {
      throw Object.assign(new Error('Invalid parameter name'), { name: 'ValidationException' });
    }
    const other = (name.includes('other') ? 'other-' : '') + (name.includes('key') ? 'key-' : '');
    return {
      Parameter: name.startsWith('/app/secure')
        ? { Value: `${other}plain-secure-value`, Type: 'SecureString', Version: 1 }
        : { Value: `${aws.open}${other}public-text`, Type: 'String', Version: aws.open === '' ? 1 : 2 },
    };
  },
};

const config = { region: () => Promise.resolve('us-east-1') };

export function awsClientsModule(): object {
  return {
    getAwsClients: () => ({
      sts: { send: async () => ({ Account: '123456789012' }) },
      secretsManager: { send: aws.sm, config },
      ssm: { send: aws.ssm, config },
    }),
  };
}

const clientOf = (send: (command: never) => Promise<unknown>) =>
  class {
    config = config;
    send = send;
    destroy(): void {}
  };

export const cloudFormationModule = (actual: object): object => ({
  ...actual,
  CloudFormationClient: class {
    send = () => Promise.reject(new Error('DescribeType unavailable in this test'));
  },
});
export const secretsManagerModule = (actual: object): object => ({
  ...actual,
  SecretsManagerClient: clientOf(aws.sm),
});
export const ssmModule = (actual: object): object => ({ ...actual, SSMClient: clientOf(aws.ssm) });

export const kms = { usable: true, calls: 0 };
export const KEY_ARN = 'arn:aws:kms:us-east-1:123456789012:key/11111111-2222-3333-4444-555555555555';

export const kmsModule = (actual: object): object => ({
  ...actual,
  KMSClient: class {
    async send(command: { input: { Message: Uint8Array } }): Promise<unknown> {
      kms.calls++;
      if (!kms.usable) throw Object.assign(new Error('no'), { name: 'AccessDeniedException' });
      return {
        KeyId: KEY_ARN,
        Mac: new Uint8Array(createHmac('sha256', 'key').update(command.input.Message).digest()),
      };
    }
    destroy(): void {}
  },
});

export function resetDoubles(): void {
  aws.open = '';
  aws.calls = 0;
  aws.secret = { long: 'plain-secret-value', short: 'q7' };
  aws.missing = false;
  kms.usable = true;
  kms.calls = 0;
}
