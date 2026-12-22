import { describe, it, expect } from 'vite-plus/test';
import {
  acquireIdempotencyToken,
  resetIdempotencyTokensForTests,
} from '../../../src/provisioning/providers/idempotency-token.js';
import { injectiveKey, injectiveKeyPrefix } from '../../../src/state/record-keys.js';
import { extractLambdaVpcDeleteDeps } from '../../../src/analyzer/lambda-vpc-deps.js';
import { withStackScope } from '../../../src/provisioning/resource-name.js';
import { deleteBudgetKey } from '../../../src/provisioning/providers/dynamodb-delete-budget.js';
import { RDSDBProxyProvider } from '../../../src/provisioning/providers/rds-dbproxy-provider.js';

const NUL = String.fromCharCode(0);

const separated = (...parts: ReadonlyArray<string | number>): string => parts.join(NUL);

describe('injectiveKey is injective where a separator is not', () => {
  it('separates a pair a NUL separator merges', () => {
    const a = [`Evil${NUL}b`, 'c'] as const;
    const b = ['Evil', `b${NUL}c`] as const;
    expect(separated(...a), 'precondition: the pair collides under a separator').toBe(
      separated(...b)
    );
    expect(injectiveKey(...a)).not.toBe(injectiveKey(...b));
  });

  it('holds for a tuple of more than two, which is what several sites build', () => {
    const a = ['s', `r${NUL}x`, 'o'] as const;
    const b = ['s', 'r', `x${NUL}o`] as const;
    expect(separated(...a), 'precondition: the triple collides under a separator').toBe(
      separated(...b)
    );
    expect(injectiveKey(...a)).not.toBe(injectiveKey(...b));
  });

  it('keeps a NUMBER apart from its own spelling as a string', () => {
    expect(injectiveKey('a', 32)).not.toBe(injectiveKey('a', '32'));
  });

  it('COLLAPSES NaN / Infinity, which is a recorded hole rather than a guard', () => {
    expect(injectiveKey('a', Number.NaN)).toBe(injectiveKey('a', Number.POSITIVE_INFINITY));
    expect(injectiveKey('a', Number.NaN)).toBe(injectiveKey('a', Number.NEGATIVE_INFINITY));
  });

  it('emits no raw control character, so a DIGEST over it stays injective too', () => {
    const encoded = injectiveKey(`a${NUL}b`, 'c');
    expect(encoded.includes(NUL)).toBe(false);
    expect(encoded).toContain(String.raw`\u0000`);
  });
});

describe('lambda-vpc-deps keeps two edges whose ids straddle the separator', () => {
  it('does not drop a delete-dependency edge to a colliding pair', () => {
    const lambdaA = `Fn${NUL}Subnet`;
    const targetA = 'A';
    const lambdaB = 'Fn';
    const targetB = `Subnet${NUL}A`;
    expect(
      separated(lambdaA, targetA),
      'precondition: the two edges collide under a separator'
    ).toBe(separated(lambdaB, targetB));

    const resources = {
      [lambdaA]: {
        Type: 'AWS::Lambda::Function',
        Properties: { VpcConfig: { SubnetIds: [{ Ref: targetA }] } },
      },
      [lambdaB]: {
        Type: 'AWS::Lambda::Function',
        Properties: { VpcConfig: { SubnetIds: [{ Ref: targetB }] } },
      },
      [targetA]: { Type: 'AWS::EC2::Subnet', Properties: {} },
      [targetB]: { Type: 'AWS::EC2::Subnet', Properties: {} },
    };

    const edges = extractLambdaVpcDeleteDeps(resources as never);
    const pairs = edges.map((e) => `${e.before}|${e.after}`);
    expect(pairs).toContain(`${lambdaA}|${targetA}`);
    expect(pairs).toContain(`${lambdaB}|${targetB}`);
  });
});

describe('deleteBudgetKey keeps two records whose halves straddle the separator', () => {
  it('does not put two tables in one budget slot', () => {
    const a = [`us-east-1${NUL}T`, 'X'] as const;
    const b = ['us-east-1', `T${NUL}X`] as const;
    expect(separated(...a), 'precondition: the pair collides under a separator').toBe(
      separated(...b)
    );
    // `deleteBudgetKey(physicalId, region)` puts region first in the key.
    expect(deleteBudgetKey(a[1], a[0])).not.toBe(deleteBudgetKey(b[1], b[0]));
  });
});

describe('the idempotency-token memo keys on the whole tuple', () => {
  /** The straddle must use `stackName` and `logicalId`: they are adjacent in the six-part key. */
  const keyOf = (stackName: string, logicalId: string): string =>
    separated('s', process.env['AWS_REGION'] ?? '', stackName, logicalId, 64, 'default');

  it('two straddling call sites get DIFFERENT tokens', () => {
    const a = { stack: `t${NUL}x`, logicalId: 'y' } as const;
    const b = { stack: 't', logicalId: `x${NUL}y` } as const;
    expect(
      keyOf(a.stack, a.logicalId),
      'precondition: the pair collides under the six-part separated key'
    ).toBe(keyOf(b.stack, b.logicalId));

    resetIdempotencyTokensForTests();
    const first = withStackScope({ stackName: a.stack, stackInstanceId: undefined, nameGenerations: new Map() }, () =>
      acquireIdempotencyToken({ scope: 's', logicalId: a.logicalId })
    );
    const second = withStackScope({ stackName: b.stack, stackInstanceId: undefined, nameGenerations: new Map() }, () =>
      acquireIdempotencyToken({ scope: 's', logicalId: b.logicalId })
    );
    expect(first.value).not.toBe(second.value);
  });

  it('an identical repeat still shares a token, so the memo still memoizes', () => {
    resetIdempotencyTokensForTests();
    const once = (): string =>
      withStackScope({ stackName: 'Stack', stackInstanceId: undefined, nameGenerations: new Map() }, () =>
        acquireIdempotencyToken({ scope: 'RunInstances', logicalId: 'Instance' })
      ).value;
    expect(once()).toBe(once());
  });
});

describe('a cache whose key is encoded still INVALIDATES — go-to-k/cdkd#3496', () => {
  const cacheOf = (p: RDSDBProxyProvider): Map<string, unknown> =>
    (p as unknown as { attributeCache: Map<string, unknown> }).attributeCache;
  const invalidate = (p: RDSDBProxyProvider, id: string): void =>
    (p as unknown as { invalidateAttributeCache: (id: string) => void }).invalidateAttributeCache(
      id
    );

  it('clears an entry written under the encoded key', () => {
    const provider = new RDSDBProxyProvider();
    const cache = cacheOf(provider);
    cache.set(injectiveKey('proxy-1', 'Endpoint'), 'old.endpoint');
    cache.set(injectiveKey('proxy-1', 'DBProxyArn'), 'arn:old');
    cache.set(injectiveKey('proxy-2', 'Endpoint'), 'other.endpoint');

    invalidate(provider, 'proxy-1');

    expect(cache.has(injectiveKey('proxy-1', 'Endpoint'))).toBe(false);
    expect(cache.has(injectiveKey('proxy-1', 'DBProxyArn'))).toBe(false);
    expect(cache.get(injectiveKey('proxy-2', 'Endpoint'))).toBe('other.endpoint');
  });

  it('does not clear an id that merely SHARES A PREFIX', () => {
    const provider = new RDSDBProxyProvider();
    const cache = cacheOf(provider);
    cache.set(injectiveKey('proxy-10', 'Endpoint'), 'ten.endpoint');
    invalidate(provider, 'proxy-1');
    expect(cache.get(injectiveKey('proxy-10', 'Endpoint'))).toBe('ten.endpoint');
  });
});

describe('injectiveKeyPrefix AGREES with injectiveKey — go-to-k/cdkd#3496', () => {
  it('prefixes every key sharing the first part, and no other', () => {
    for (const id of ['proxy-1', 'a,b', 'q"uote', 'proxy-1-extra']) {
      expect(injectiveKey(id, 'Endpoint').startsWith(injectiveKeyPrefix(id))).toBe(true);
      expect(injectiveKey(id, 'DBProxyArn').startsWith(injectiveKeyPrefix(id))).toBe(true);
    }
    expect(injectiveKey('proxy-1-extra', 'Endpoint').startsWith(injectiveKeyPrefix('proxy-1'))).toBe(
      false
    );
    expect(injectiveKey('a,b', 'X').startsWith(injectiveKeyPrefix('a'))).toBe(false);
  });

  it('a prefix taken at the first comma would be WRONG, which is why it is derived', () => {
    const encoded = injectiveKey('a,b', 'X');
    const naive = encoded.slice(0, encoded.indexOf(',') + 1);
    expect(naive).not.toBe(injectiveKeyPrefix('a,b'));
    expect(injectiveKey('a,c', 'X').startsWith(naive)).toBe(true);
  });
});
