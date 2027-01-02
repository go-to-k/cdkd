import { KMSClient } from '@aws-sdk/client-kms';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

import { kmsKeyManager } from '../../../src/provisioning/providers/dynamodb-globaltable/clients.js';
import { completeLegacyReadbackBaseline } from '../../../src/provisioning/providers/lambda-function/legacy-baseline.js';
import { canonicalizeMicrovmDriftPair } from '../../../src/provisioning/providers/lambda-microvm-image-read.js';
import { type SharedLookups, sharedLookup } from '../../../src/provisioning/shared-lookup.js';
import { withCallNotes } from '../../../src/utils/accepted-writes.js';
import { type CollectedWarning, withWarningSink } from '../../../src/utils/log-warning-sink.js';

const KEY = 'arn:aws:kms:us-east-1:123456789012:key/k';
const ALIAS = 'arn:aws:kms:us-east-1:123456789012:alias/a';
const failures: readonly (readonly [string, Error, boolean])[] = [
  ['a throttle', Object.assign(new Error('x'), { name: 'ThrottlingException' }), true],
  ['a cut connection', Object.assign(new Error('x'), { code: 'ECONNRESET' }), true],
  ['a refusal', Object.assign(new Error('x'), { name: 'AccessDeniedException' }), false],
];

const globalTable = {
  kmsKeyManagerCache: new Map(),
  kmsClientFor: () => new KMSClient({ region: 'us-east-1' }),
  logger: { debug: () => {} },
};

const sites: Record<string, (owner: object) => Promise<unknown>> = {
  'Lambda DurableConfig alias': async (owner) =>
    (
      await completeLegacyReadbackBaseline.call(
        owner as never,
        'AWS::Lambda::Function',
        { DurableConfig: {} },
        { DurableConfig: { KMSKeyArn: KEY } },
        { DurableConfig: { KMSKeyArn: ALIAS } }
      )
    ).baseline['DurableConfig'],
  'MicroVM image alias': async (owner) =>
    (
      await canonicalizeMicrovmDriftPair(
        owner,
        'AWS::Lambda::MicrovmImage',
        { KmsKeyIdentifier: ALIAS },
        { KmsKeyIdentifier: KEY },
        { KmsKeyIdentifier: ALIAS }
      )
    ).baseline['KmsKeyIdentifier'],
  'GlobalTable key manager': (owner) => kmsKeyManager.call(owner as never, KEY),
};

afterEach(() => vi.restoreAllMocks());

describe('a lookup shared between reads (#10020)', () => {
  for (const [site, look] of Object.entries(sites)) {
    it.each(failures)(`${site}: looks again after %s only when it can pass`, async (_, error, passes) => {
      const owner = { ...globalTable, kmsKeyManagerCache: new Map() };
      const send = vi
        .spyOn(KMSClient.prototype, 'send')
        .mockRejectedValueOnce(error as never)
        .mockResolvedValue({ KeyMetadata: { Arn: KEY, KeyManager: 'AWS' } } as never);
      const first = await look(owner);
      const second = await look(owner);
      expect(send).toHaveBeenCalledTimes(passes ? 2 : 1);
      if (passes) expect(second).not.toEqual(first);
      else expect(second).toEqual(first);
    });
  }

  for (const site of ['Lambda DurableConfig alias', 'MicroVM image alias']) {
    it.each(failures)(`${site}: marks the warning about %s as said once unless it can pass`, async (_, error, passes) => {
      vi.spyOn(KMSClient.prototype, 'send').mockRejectedValue(error as never);
      const warnings: CollectedWarning[] = [];
      await withWarningSink(
        (warning) => warnings.push(warning),
        () => sites[site]!({})
      );
      expect(warnings.map(({ oncePerRun }) => oncePerRun === true)).toEqual([!passes]);
    });
  }

  it.each(failures)('tells every reader that waited about %s', async (_, error) => {
    const lookups: SharedLookups<string> = new Map();
    const told: unknown[] = [];
    const look = vi.fn(async () => {
      await new Promise((done) => setTimeout(done, 5));
      throw error;
    });
    const read = () =>
      withCallNotes({ failed: (e) => told.push(e) }, () =>
        sharedLookup(lookups, 'k', look, () => 'unknown')
      );
    expect(await Promise.all([read(), read(), read()])).toEqual(['unknown', 'unknown', 'unknown']);
    expect(look).toHaveBeenCalledTimes(1);
    // The SDK's own logger tells the reader that sent the call.
    expect(told).toEqual([error, error]);
  });
});
