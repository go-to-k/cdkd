import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  IntrinsicFunctionResolver,
  type ResolverContext,
  resetAccountInfoCache,
} from '../../../src/deployment/intrinsic-function-resolver.js';
import { isMarkedNonRetryable } from '../../../src/deployment/retryable-errors.js';
import type { StaleAttributeHealOutcome } from '../../../src/deployment/stale-attribute-heal.js';
import { attributesAfterUpdate } from '../../../src/deployment/recorded-identity-attributes.js';

vi.mock('../../../src/utils/logger.js', () => {
  const fns = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: () => fns };
  return { getLogger: () => fns };
});

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    sts: {
      send: vi.fn().mockResolvedValue({
        Account: '123456789012',
        Arn: 'arn:aws:iam::123456789012:user/test',
      }),
    },
  }),
}));

/**
 * Issue #3627: these arms ANSWERED without the record — `undefined` for
 * DynamoDB `StreamArn` / IAM `RoleId`, a path-less ARN for IAM — so a record
 * lacking the attribute (one `cdkd import` wrote before its read-back fixes)
 * never reached the #1852 heal. Each now heals first. When the heal finds
 * nothing or no healer is wired, an IAM arm falls back to its path-less ARN,
 * and an arm that answered `undefined` REFUSES instead (issue #4077: a
 * `Fn::Join` rendered that `undefined` as the text "undefined").
 */
const REFUSED = Symbol('refused');
const CASES: ReadonlyArray<{
  type: string;
  physicalId: string;
  attribute: string;
  healed: unknown;
  fallback: unknown;
}> = [
  {
    type: 'AWS::DynamoDB::Table',
    physicalId: 'orders',
    attribute: 'StreamArn',
    healed: 'arn:aws:dynamodb:us-east-1:123456789012:table/orders/stream/2026',
    fallback: REFUSED,
  },
  {
    type: 'AWS::DynamoDB::GlobalTable',
    physicalId: 'orders',
    attribute: 'StreamArn',
    healed: 'arn:aws:dynamodb:us-east-1:123456789012:table/orders/stream/2026',
    fallback: REFUSED,
  },
  {
    type: 'AWS::IAM::Role',
    physicalId: 'app-role',
    attribute: 'RoleId',
    healed: 'AROAEXAMPLE',
    fallback: REFUSED,
  },
  // go-to-k/cdkd#6232: these fell back to the policy ARN with a warning.
  {
    type: 'AWS::IAM::ManagedPolicy',
    physicalId: 'arn:aws:iam::123456789012:policy/app-policy',
    attribute: 'PolicyId',
    healed: 'ANPAEXAMPLE',
    fallback: REFUSED,
  },
  {
    type: 'AWS::IAM::ManagedPolicy',
    physicalId: 'arn:aws:iam::123456789012:policy/app-policy',
    attribute: 'DefaultVersionId',
    healed: 'v2',
    fallback: REFUSED,
  },
  // go-to-k/cdkd#6242: these fell back to the DB instance identifier.
  {
    type: 'AWS::RDS::DBInstance',
    physicalId: 'mydb',
    attribute: 'DbiResourceId',
    healed: 'db-ABCDEFGHIJKLMNOPQRSTUVWXYZ',
    fallback: REFUSED,
  },
  {
    type: 'AWS::RDS::DBInstance',
    physicalId: 'mydb',
    attribute: 'CertificateDetails.ValidTill',
    healed: '2027-11-14T12:34:56Z',
    fallback: REFUSED,
  },
  {
    type: 'AWS::IAM::Role',
    physicalId: 'app-role',
    attribute: 'Arn',
    healed: 'arn:aws:iam::123456789012:role/service/app-role',
    fallback: 'arn:aws:iam::123456789012:role/app-role',
  },
  {
    type: 'AWS::IAM::User',
    physicalId: 'alice',
    attribute: 'Arn',
    healed: 'arn:aws:iam::123456789012:user/team/alice',
    fallback: 'arn:aws:iam::123456789012:user/alice',
  },
  {
    type: 'AWS::IAM::Group',
    physicalId: 'devs',
    attribute: 'Arn',
    healed: 'arn:aws:iam::123456789012:group/team/devs',
    fallback: 'arn:aws:iam::123456789012:group/devs',
  },
  {
    type: 'AWS::IAM::InstanceProfile',
    physicalId: 'profile',
    attribute: 'Arn',
    healed: 'arn:aws:iam::123456789012:instance-profile/app/profile',
    fallback: 'arn:aws:iam::123456789012:instance-profile/profile',
  },
];

const resolveWith = (
  c: (typeof CASES)[number],
  healer?: ResolverContext['attributeHealer']
): Promise<unknown> => {
  const context: ResolverContext = {
    template: { Resources: { X: { Type: c.type, Properties: {} } } },
    resources: {
      X: {
        physicalId: c.physicalId,
        resourceType: c.type,
        properties: {},
        attributes: {},
        dependencies: [],
      },
    },
    ...(healer && { attributeHealer: healer }),
  };
  return new IntrinsicFunctionResolver('us-east-1').resolve(
    { 'Fn::GetAtt': ['X', c.attribute] },
    context
  );
};

describe('IntrinsicFunctionResolver - heal before constructing (issue #3627)', () => {
  beforeEach(() => resetAccountInfoCache());

  it.each(CASES)('$type $attribute is served from the heal read', async (c) => {
    const healer = vi.fn(
      async (): Promise<StaleAttributeHealOutcome> => ({
        kind: 'read',
        attributes: { [c.attribute]: c.healed },
      })
    );
    await expect(resolveWith(c, healer)).resolves.toBe(c.healed);
    expect(healer).toHaveBeenCalledTimes(1);
  });

  it.each(CASES)('$type $attribute falls back, or refuses, when the heal reads nothing', async (c) => {
    const healer = vi.fn(
      async (): Promise<StaleAttributeHealOutcome> => ({ kind: 'read', attributes: {} })
    );
    if (c.fallback === REFUSED) {
      // Worded from the heal's outcome: the read completed and reported none.
      // For StreamArn the likelier cause is a table with no stream (#4077).
      const error = await resolveWith(c, healer).then(
        () => undefined,
        (e: unknown) => e
      );
      expect((error as Error).message).toMatch(
        c.attribute === 'StreamArn'
          ? /the state record holds no value for it .*add a StreamSpecification to the table/
          : c.type === 'AWS::RDS::DBInstance'
            ? /the state record holds no value for it .*RDS does not report it for the instance yet/
            : /the state record holds no value for it .*nothing to heal the record with/
      );
      // Terminal: the heal's outcome is memoized per deploy (#1874 hazard).
      expect(isMarkedNonRetryable(error)).toBe(true);
      return;
    }
    await expect(resolveWith(c, healer)).resolves.toBe(c.fallback);
  });

  it('does not heal a record that already carries the attribute (the flat lookup answers)', async () => {
    const healer = vi.fn();
    const arn = 'arn:aws:iam::123456789012:role/service/app-role';
    const context: ResolverContext = {
      template: { Resources: { X: { Type: 'AWS::IAM::Role', Properties: {} } } },
      resources: {
        X: {
          physicalId: 'app-role',
          resourceType: 'AWS::IAM::Role',
          properties: {},
          attributes: { Arn: arn },
          dependencies: [],
        },
      },
      attributeHealer: healer,
    };
    await expect(
      new IntrinsicFunctionResolver('us-east-1').resolve({ 'Fn::GetAtt': ['X', 'Arn'] }, context)
    ).resolves.toBe(arn);
    expect(healer).not.toHaveBeenCalled();
  });

  // go-to-k/cdkd#6655: a legacy record (no DbiResourceId) updated in place in
  // this deploy acquires the id its update returned, so a GetAtt later in the
  // same deploy reads it from the record. A record the update rewrote is not
  // the one the deploy loaded, so the heal would not run for it.
  it('a legacy DBInstance record updated in place resolves DbiResourceId from the update result', async () => {
    const TYPE = 'AWS::RDS::DBInstance';
    const healer = vi.fn(async (): Promise<StaleAttributeHealOutcome> => ({ kind: 'not-attempted' }));
    const attributes = attributesAfterUpdate(TYPE, { 'Endpoint.Address': 'db.example' }, {
      attributes: { 'Endpoint.Address': 'db.example', DbiResourceId: 'db-ABCDEFG' },
    });
    const context: ResolverContext = {
      template: { Resources: { Db: { Type: TYPE, Properties: {} } } },
      resources: {
        Db: {
          physicalId: 'mydb',
          resourceType: TYPE,
          properties: {},
          attributes: attributes!,
          dependencies: [],
        },
      },
      attributeHealer: healer,
    };
    await expect(
      new IntrinsicFunctionResolver('us-east-1').resolve({ 'Fn::GetAtt': ['Db', 'DbiResourceId'] }, context)
    ).resolves.toBe('db-ABCDEFG');
    expect(healer).not.toHaveBeenCalled();
  });

  it.each(CASES.filter((c) => c.attribute === 'StreamArn'))(
    '$type StreamArn on a record this deploy wrote (heal not attempted) names the StreamSpecification',
    async (c) => {
      const healer = vi.fn(
        async (): Promise<StaleAttributeHealOutcome> => ({ kind: 'not-attempted' })
      );
      await expect(resolveWith(c, healer)).rejects.toThrow(
        /add a StreamSpecification to the table/
      );
    }
  );

  it.each(CASES)('$type $attribute falls back, or refuses, with no healer wired', async (c) => {
    if (c.fallback === REFUSED) {
      // No heal ran (`cdkd drift`, ...): `cdkd deploy` is the
      // remedy, since the record may only predate the read-back.
      await expect(resolveWith(c)).rejects.toThrow(/Run 'cdkd deploy': it re-reads/);
      return;
    }
    await expect(resolveWith(c)).resolves.toBe(c.fallback);
  });
});

describe('RDS DBInstance listener endpoint with none (go-to-k/cdkd#6242)', () => {
  beforeEach(() => resetAccountInfoCache());

  it('says the instance has no listener endpoint when the completed heal reports none', async () => {
    const healer = vi.fn(
      async (): Promise<StaleAttributeHealOutcome> => ({ kind: 'read', attributes: {} })
    );
    const error = await resolveWith(
      {
        type: 'AWS::RDS::DBInstance',
        physicalId: 'mydb',
        attribute: 'ListenerEndpoint.Address',
        healed: undefined,
        fallback: REFUSED,
      },
      healer
    ).then(
      () => undefined,
      (e: unknown) => e
    );
    expect((error as Error).message).toMatch(/This DB instance has no listener endpoint/);
    expect(isMarkedNonRetryable(error)).toBe(true);
  });

  it('leaves a DocDB / Neptune instance out of the RDS arm (their schemas lack these: refused, go-to-k/cdkd#8706)', async () => {
    for (const type of ['AWS::DocDB::DBInstance', 'AWS::Neptune::DBInstance']) {
      await expect(
        resolveWith({ type, physicalId: 'mydb', attribute: 'DbiResourceId', healed: undefined, fallback: 'mydb' })
      ).rejects.toThrow(/schema declares no property DbiResourceId/);
    }
  });
});
