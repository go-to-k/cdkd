/**
 * go-to-k/cdkd#9741: a rollback re-run acts on an earlier run's re-created copy only for a type
 * `crossRunVouchable` admits, trusting the provider's delete to compare the recorded identity with
 * the live copy. For every admitted type: its real create records the identity the create call
 * itself answered, not a later read; its real delete hands the record's identity to
 * `assertRecordedIdentity`, with only reads sent before it.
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
const guardContexts = vi.hoisted(() => [] as unknown[]);
vi.mock('../../../src/provisioning/recorded-identity.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/provisioning/recorded-identity.js')>();
  return {
    ...actual,
    assertRecordedIdentity: vi.fn(async (target: { context?: { recordedAttributes?: unknown } }) => {
      guardContexts.push(target.context?.recordedAttributes);
      throw REACHED;
    }),
  };
});

import { loadProviderRegistries } from '../_provider-registries.js';
import { crossRunVouchable } from '../../../src/deployment/rollback-executor/recreated-copy-vouch.js';
import {
  CREATE_RESPONSE_IDENTITY,
  SURVIVOR_IDENTITY_ATTRIBUTES,
} from '../../../src/deployment/recorded-identity-attributes.js';

/** What each identity field answers: the create call's value, or any other call's. */
const FROM_CREATE = 'IDENTITY-FROM-CREATE';
const FROM_READ = 'IDENTITY-FROM-READ';
const CREATE_DATE = new Date('2026-01-02T03:04:05.000Z');
const READ_DATE = new Date('2026-06-07T08:09:10.000Z');

/** Any AWS answer: every field another answer, no pages, no items; identity fields `fromCreate`. */
const answer = (fromCreate: boolean, identityKeys: ReadonlySet<string>): unknown =>
  new Proxy(function () {}, {
    get: (_t, key) => {
      if (key === 'then') return undefined;
      if (key === Symbol.iterator) return function* () {};
      if (key === Symbol.toPrimitive) return () => 'x';
      if (typeof key !== 'string') return undefined;
      if (/token|marker|truncated|next/i.test(key)) return undefined;
      if (identityKeys.has(key.toLowerCase())) {
        if (key === 'createdAt') return fromCreate ? CREATE_DATE : READ_DATE;
        return fromCreate ? FROM_CREATE : FROM_READ;
      }
      return answer(fromCreate, identityKeys);
    },
    apply: () => answer(fromCreate, identityKeys),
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
const READ_COMMAND = /^(Get|Describe|List)/;

function answering(identityKeys: ReadonlySet<string>, createCommand?: string) {
  const sent: string[] = [];
  const spy = vi.spyOn(Client.prototype, 'send').mockImplementation((async (command: object) => {
    const name = command.constructor.name;
    sent.push(name);
    return answer(name === createCommand, identityKeys);
  }) as never);
  return { sent, restore: () => spy.mockRestore() };
}

const admitted = Object.keys(SURVIVOR_IDENTITY_ATTRIBUTES).filter((type) =>
  crossRunVouchable({ resourceType: type, provisionedBy: 'sdk' })
);

describe('a type a re-run vouches for across runs (#9741)', () => {
  it('is a non-empty set', () => {
    expect(admitted.length).toBeGreaterThan(0);
  });

  it.each(admitted)('%s: the delete compares the record\'s identity, after reads only', async (type) => {
    const attribute = SURVIVOR_IDENTITY_ATTRIBUTES[type]!;
    const send = answering(new Set([attribute.toLowerCase()]));
    guardContexts.length = 0;
    try {
      const recorded = { [attribute]: '2026-01-02T03:04:05.000Z' };
      const error = await realAws
        .getProvider(type)
        .delete('T', 'name-t', type, {}, { recordedAttributes: recorded } as never)
        .then(
          () => undefined,
          (e: unknown) => e
        );
      expect(reached(error), String(error)).toBe(true);
      expect(guardContexts.at(-1)).toEqual(recorded);
      expect(send.sent.filter((name) => !READ_COMMAND.test(name)), 'a write before the guard').toEqual([]);
    } finally {
      send.restore();
    }
  });

  it.each(admitted)('%s: the create records the identity its create call answered', async (type) => {
    const attribute = SURVIVOR_IDENTITY_ATTRIBUTES[type]!;
    const send = answering(new Set([attribute.toLowerCase()]), CREATE_RESPONSE_IDENTITY[type]);
    try {
      const result = await realAws.getProvider(type).create('T', type, { RoleName: 'r', PolicyDocument: {}, AssumeRolePolicyDocument: {} });
      expect(send.sent).toContain(CREATE_RESPONSE_IDENTITY[type]);
      const value = result.attributes?.[attribute];
      expect([FROM_CREATE, CREATE_DATE.toISOString()].some((v) => String(value).startsWith(v.slice(0, 19))), String(value)).toBe(true);
    } finally {
      send.restore();
    }
  });

  // The log group delete deletes by name when the listing does not show the group (#9741).
  it('a log group delete an unlisted group passes is not admitted', async () => {
    const send = answering(new Set());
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
      send.restore();
    }
  });
});
