import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const mockCloudControlSend = vi.fn();
const mockCloudFormationSend = vi.fn();

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: { send: mockCloudControlSend, config: { region: vi.fn() } },
    cloudFormation: { send: mockCloudFormationSend },
    dynamoDB: { send: vi.fn() },
    apiGateway: { send: vi.fn() },
    cloudFront: { send: vi.fn() },
    lambda: { send: vi.fn() },
    eventBridge: { send: vi.fn() },
  }),
}));

vi.mock('../../../src/utils/logger.js', () => {
  const make = (): Record<string, unknown> => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => make(),
  });
  return { getLogger: () => make() };
});

import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { clearWriteOnlyPropertiesCache } from '../../../src/provisioning/write-only-properties.js';
import { clearCreateOnlyPropertiesCache } from '../../../src/provisioning/create-only-properties.js';
import {
  CC_READ_MASKED_MEMBERS,
  isMaskedPlaceholderAt,
  maskedMemberPaths,
  withDeclaredAtMaskedPlaceholders,
  withoutMaskedPlaceholders,
} from '../../../src/provisioning/cloud-control/read-masked-members.js';
import { substituteMarkedNoEchoLeaves } from '../../../src/deployment/rollback-executor/replay-noecho.js';
import { reconcileImportedProperties } from '../../../src/cli/commands/import/pending-changes.js';

/**
 * go-to-k/cdkd#8506: every reader of a Cloud Control read model treats a
 * masked member's placeholder as no value. One table
 * (`CC_READ_MASKED_MEMBERS`) feeds each reader; these cases walk every row.
 */

const VA = 'AWS::EC2::VerifiedAccessTrustProvider';
const SECRET = 'dummy-client-secret-8506';
const OIDC = {
  Issuer: 'https://issuer.example.com',
  AuthorizationEndpoint: 'https://issuer.example.com/auth',
  TokenEndpoint: 'https://issuer.example.com/token',
  UserInfoEndpoint: 'https://issuer.example.com/userinfo',
  ClientId: 'client',
  ClientSecret: SECRET,
  Scope: 'openid',
};

/** `value` placed at `path` in a fresh bag, with a sibling on the way. */
function bagWith(path: readonly string[], value: unknown): Record<string, unknown> {
  const root: Record<string, unknown> = { Other: 'kept' };
  let node = root;
  for (const segment of path.slice(0, -1)) {
    node[segment] = { Sibling: 'kept' };
    node = node[segment] as Record<string, unknown>;
  }
  node[path[path.length - 1]!] = value;
  return root;
}

describe('masked-member readers: the shared helpers, per row (go-to-k/cdkd#8506)', () => {
  const provider = new CloudControlProvider();
  for (const [type, rows] of CC_READ_MASKED_MEMBERS) {
    it(`${type}: drift leaves every masked member uncompared`, () => {
      expect(provider.getDriftUnknownPaths(type)).toEqual(rows.map((row) => row.path.join('.')));
      expect(maskedMemberPaths(type)).toEqual(rows.map((row) => row.path));
    });
    for (const row of rows) {
      const label = `${type} ${row.path.join('.')}`;
      it(`${label}: the placeholder is no value, any other value is one`, () => {
        expect(isMaskedPlaceholderAt(type, row.path, row.placeholder)).toBe(true);
        expect(isMaskedPlaceholderAt(type, row.path, 'real')).toBe(false);
        expect(isMaskedPlaceholderAt(type, row.path.slice(1), row.placeholder)).toBe(false);
        expect(isMaskedPlaceholderAt('AWS::S3::Bucket', row.path, row.placeholder)).toBe(false);
      });
      it(`${label}: a read model drops the placeholder only, copying the way`, () => {
        const live = bagWith(row.path, row.placeholder);
        const snapshot = structuredClone(live);
        const out = withoutMaskedPlaceholders(type, live);
        expect(live).toEqual(snapshot);
        const expected = structuredClone(snapshot);
        let node = expected;
        for (const segment of row.path.slice(0, -1)) node = node[segment] as Record<string, unknown>;
        delete node[row.path[row.path.length - 1]!];
        expect(out).toEqual(expected);
      });
      it(`${label}: a read model holding a real value is returned by identity`, () => {
        const live = bagWith(row.path, 'real');
        expect(withoutMaskedPlaceholders(type, live)).toBe(live);
        const absent = { Other: 'kept' };
        expect(withoutMaskedPlaceholders(type, absent)).toBe(absent);
      });
    }
  }
  it('a type with no row declares no unknown path', () => {
    expect(provider.getDriftUnknownPaths('AWS::S3::Bucket')).toEqual([]);
    expect(withoutMaskedPlaceholders('AWS::S3::Bucket', undefined)).toBeUndefined();
  });
});

describe('cdkd import records the template value at a masked member (go-to-k/cdkd#8506)', () => {
  const provider = new CloudControlProvider();
  for (const [type, rows] of CC_READ_MASKED_MEMBERS) {
    for (const row of rows) {
      const label = `${type} ${row.path.join('.')}`;
      const record = (properties: Record<string, unknown>) =>
        ({
          physicalId: 'id-1',
          resourceType: type,
          properties,
          attributes: {},
          dependencies: [],
        }) as never;
      it(`${label}: the placeholder alone is no pending change`, async () => {
        const declared = bagWith(row.path, 'declared');
        const outcome = await reconcileImportedProperties({
          logicalId: 'Res',
          resource: record(declared),
          provider,
          observed: bagWith(row.path, row.placeholder),
        });
        expect(outcome.recorded).toEqual([]);
        expect(outcome.properties).toEqual(declared);
      });
      it(`${label}: a differing sibling is recorded, never the placeholder`, async () => {
        const declared = bagWith(row.path, 'declared');
        const observed = bagWith(row.path, row.placeholder);
        let node = observed;
        for (const segment of row.path.slice(0, -1)) node = node[segment] as Record<string, unknown>;
        node['Sibling'] = 'changed';
        const outcome = await reconcileImportedProperties({
          logicalId: 'Res',
          resource: record(declared),
          provider,
          observed,
        });
        expect(outcome.recorded).toEqual([row.path[0]]);
        expect(JSON.stringify(outcome.properties)).not.toContain(row.placeholder);
        expect(JSON.stringify(outcome.properties)).toContain('changed');
        expect(JSON.stringify(outcome.properties)).toContain('declared');
      });
      it(`${label}: no declared value drops the placeholder from the record`, () => {
        const observed = bagWith(row.path, row.placeholder);
        const out = withDeclaredAtMaskedPlaceholders(type, observed, {});
        expect(JSON.stringify(out)).not.toContain(row.placeholder);
        expect(observed).toEqual(bagWith(row.path, row.placeholder));
        const real = bagWith(row.path, 'real');
        expect(withDeclaredAtMaskedPlaceholders(type, real, {})).toBe(real);
      });
    }
  }
});

type PatchOp = { op: string; path: string; value?: unknown };

describe('a drift --revert update is not judged unapplied over the placeholder (go-to-k/cdkd#8506)', () => {
  let provider: CloudControlProvider;
  const base = {
    TrustProviderType: 'user',
    UserTrustProviderType: 'oidc',
    PolicyReferenceName: 'p',
  };

  beforeEach(() => {
    vi.clearAllMocks();
    clearWriteOnlyPropertiesCache();
    clearCreateOnlyPropertiesCache();
    mockCloudFormationSend.mockResolvedValue({
      Schema: JSON.stringify({
        writeOnlyProperties: ['/properties/NativeApplicationOidcOptions/ClientSecret'],
      }),
    });
    const model = JSON.stringify({
      ...base,
      Description: 'v1',
      OidcOptions: { ...OIDC, ClientSecret: 'REDACTED' },
    });
    mockCloudControlSend.mockImplementation((cmd: { constructor: { name: string } }) => {
      const name = cmd.constructor.name;
      if (name === 'UpdateResourceCommand') {
        return Promise.resolve({ ProgressEvent: { RequestToken: 'tok' } });
      }
      if (name === 'GetResourceRequestStatusCommand') {
        return Promise.resolve({
          ProgressEvent: { OperationStatus: 'SUCCESS', Identifier: 'vatp-1', ResourceModel: model },
        });
      }
      if (name === 'GetResourceCommand') {
        return Promise.resolve({ ResourceDescription: { Identifier: 'vatp-1', Properties: model } });
      }
      return Promise.resolve({});
    });
    provider = new CloudControlProvider();
  });

  it('succeeds, and sends the template secret whole beside the reverted member', async () => {
    // The revert's previous side is the read (placeholder), its desired side
    // the read with the template's secret grafted in (revert-outcome.ts).
    await provider.update(
      'Tp',
      'vatp-1',
      VA,
      { ...base, Description: 'v1', OidcOptions: OIDC },
      { ...base, Description: 'oob', OidcOptions: { ...OIDC, ClientSecret: 'REDACTED' } },
      { desiredFromAwsReadback: true }
    );
    const call = mockCloudControlSend.mock.calls.find(
      (c) => c[0]?.constructor?.name === 'UpdateResourceCommand'
    );
    const patch = JSON.parse(
      (call![0] as { input: { PatchDocument: string } }).input.PatchDocument
    ) as PatchOp[];
    expect(patch).toContainEqual({ op: 'add', path: '/OidcOptions', value: OIDC });
    expect(JSON.stringify(patch)).not.toContain('REDACTED');
  });

  it('still fails a revert whose readable member stayed at its previous value', async () => {
    await expect(
      provider.update(
        'Tp',
        'vatp-1',
        VA,
        { ...base, Description: 'v2', OidcOptions: OIDC },
        { ...base, Description: 'v1', OidcOptions: { ...OIDC, ClientSecret: 'REDACTED' } },
        { desiredFromAwsReadback: true }
      )
    ).rejects.toThrow(/Description still holds its previous value/);
  });
});

describe('a NoEcho rollback replay never substitutes the placeholder (go-to-k/cdkd#8506)', () => {
  for (const [type, rows] of CC_READ_MASKED_MEMBERS) {
    for (const row of rows) {
      it(`${type} ${row.path.join('.')}: refuses before any write`, async () => {
        const record = {
          physicalId: 'id-1',
          resourceType: type,
          properties: bagWith(row.path, '***'),
          attributes: {},
          dependencies: [],
          provisionedBy: 'cc-api',
          noEchoLeaves: [[...row.path]],
        } as never;
        const readCurrentState = vi.fn(async () => bagWith(row.path, row.placeholder));
        await expect(
          substituteMarkedNoEchoLeaves({
            op: {},
            desired: bagWith(row.path, '***'),
            baseline: record,
            live: record,
            logicalId: 'Res',
            ctx: {
              region: 'us-east-1',
              providerRegistry: { getProviderFor: () => ({ provider: { readCurrentState } }) },
            } as never,
            secrets: new Map(),
            routedVia: ['cc-api'],
            stackName: 'App',
          })
        ).rejects.toThrow(/AWS does not return it/);
        expect(readCurrentState).toHaveBeenCalled();
      });
    }
  }
});
