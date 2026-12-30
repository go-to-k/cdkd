/**
 * go-to-k/cdkd#9741: a rollback re-run acts on an earlier run's re-created copy only for a type
 * `crossRunVouchable` admits, trusting the provider's delete to compare the recorded identity with
 * the live copy. Every admitted SDK type's real provider delete reaches `assertRecordedIdentity`
 * when the record carries the identity; an admitted Cloud Control type is one the Cloud Control
 * delete compares.
 */
import { IAMClient } from '@aws-sdk/client-iam';
import { describe, expect, it, vi } from 'vite-plus/test';

vi.mock('../../../src/utils/logger.js', () => {
  const l = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: () => l };
  return { getLogger: () => l };
});
vi.mock('../../../src/deployment/retry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/deployment/retry.js')>();
  return { ...actual, withRetry: vi.fn((fn: () => Promise<unknown>) => fn()) };
});
const REACHED = vi.hoisted(() => new Error('test: reached assertRecordedIdentity'));
vi.mock('../../../src/provisioning/recorded-identity.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/provisioning/recorded-identity.js')>();
  return {
    ...actual,
    assertRecordedIdentity: vi.fn(async () => {
      throw REACHED;
    }),
  };
});

import { loadProviderRegistries } from '../_provider-registries.js';
import { crossRunVouchable } from '../../../src/deployment/rollback-executor/recreated-copy-vouch.js';
import { SURVIVOR_IDENTITY_ATTRIBUTES } from '../../../src/deployment/recorded-identity-attributes.js';
import { CC_DELETE_RECORDED_IDENTITY_ATTRIBUTES } from '../../../src/provisioning/cloud-control/delete-guards.js';

/** Any AWS answer: every field another answer, no pages, no items. */
const answer = (): unknown =>
  new Proxy(function () {}, {
    get: (_t, key) => {
      if (key === 'then') return undefined;
      if (key === Symbol.iterator) return function* () {};
      if (key === Symbol.toPrimitive) return () => 'x';
      if (typeof key === 'string' && /token|marker|truncated|next/i.test(key)) return undefined;
      return answer();
    },
    apply: () => answer(),
  });

const { realAws } = loadProviderRegistries();
/** The sentinel, or a provider error wrapping it. */
const reached = (error: unknown): boolean => {
  for (let e = error; e !== undefined && e !== null; e = (e as { cause?: unknown }).cause) {
    if (e === REACHED) return true;
  }
  return false;
};
/** The Smithy client every AWS SDK client extends. */
const Client = { prototype: Object.getPrototypeOf(IAMClient.prototype) as { send: () => Promise<unknown> } };

describe('a type a re-run vouches for across runs (#9741)', () => {
  const admitted = Object.keys(SURVIVOR_IDENTITY_ATTRIBUTES).filter((type) =>
    crossRunVouchable({ resourceType: type, provisionedBy: 'sdk' })
  );

  it.each(admitted)('%s: the SDK delete compares the recorded identity', async (type) => {
    const send = vi.spyOn(Client.prototype, 'send').mockImplementation(async () => answer() as never);
    try {
      const provider = realAws.getProvider(type);
      const attribute = SURVIVOR_IDENTITY_ATTRIBUTES[type]!;
      const error = await provider
        .delete('T', 'name-t', type, {}, { recordedAttributes: { [attribute]: '2026-01-02T03:04:05.000Z' } } as never)
        .then(
          () => undefined,
          (e: unknown) => e
        );
      expect(reached(error), String(error)).toBe(true);
    } finally {
      send.mockRestore();
    }
  });

  // The log group delete deletes by name when the listing does not show the group (#9741).
  it('a log group delete an unlisted group passes is not admitted', async () => {
    const send = vi.spyOn(Client.prototype, 'send').mockImplementation(async () => answer() as never);
    try {
      const type = 'AWS::Logs::LogGroup';
      const error = await realAws
        .getProvider(type)
        .delete('T', 'name-t', type, {}, { recordedAttributes: { LogGroupIdentity: 'x' } } as never)
        .then(
          () => undefined,
          (e: unknown) => e
        );
      expect(reached(error)).toBe(false);
      expect(crossRunVouchable({ resourceType: type, provisionedBy: 'sdk' })).toBe(false);
    } finally {
      send.mockRestore();
    }
  });

  it('on Cloud Control, only a type its delete compares', () => {
    for (const type of Object.keys(SURVIVOR_IDENTITY_ATTRIBUTES)) {
      if (crossRunVouchable({ resourceType: type, provisionedBy: 'cc-api' })) {
        expect(CC_DELETE_RECORDED_IDENTITY_ATTRIBUTES.has(type)).toBe(true);
      }
    }
  });
});
