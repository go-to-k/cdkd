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

vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => {
    const child = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      child: vi.fn(() => child),
    };
    return { child: () => child, debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  },
}));

import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { clearWriteOnlyPropertiesCache } from '../../../src/provisioning/write-only-properties.js';
import { clearCreateOnlyPropertiesCache } from '../../../src/provisioning/create-only-properties.js';
import {
  CC_READ_MASKED_MEMBERS,
  keysHoldingMaskedMembers,
  withMaskedReadMembersResent,
} from '../../../src/provisioning/cloud-control/read-masked-members.js';
import { WRITE_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/write-only-snapshot.generated.js';
import { READ_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/read-only-snapshot.generated.js';
import { CREATE_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/create-only-snapshot.generated.js';
import { PROPERTY_SCALAR_TYPES } from '../../../src/provisioning/property-scalar-types.generated.js';
import type { JsonPatchOp } from '../../../src/provisioning/json-patch-generator.js';

/**
 * go-to-k/cdkd#8504: a readable member a type's Cloud Control read handler
 * returns as a placeholder (`REDACTED`) is sent whole on every update that
 * declares it, or Cloud Control sends the placeholder in its place.
 */

const VA = 'AWS::EC2::VerifiedAccessTrustProvider';
const SECRET = 'dummy-client-secret-8504';
const OIDC = {
  Issuer: 'https://issuer.example.com',
  AuthorizationEndpoint: 'https://issuer.example.com/auth',
  TokenEndpoint: 'https://issuer.example.com/token',
  UserInfoEndpoint: 'https://issuer.example.com/userinfo',
  ClientId: 'client',
  ClientSecret: SECRET,
  Scope: 'openid',
};

describe('CC_READ_MASKED_MEMBERS population (go-to-k/cdkd#8504)', () => {
  it('holds exactly the measured rows', () => {
    expect([...CC_READ_MASKED_MEMBERS.entries()]).toEqual([
      [VA, [{ path: ['OidcOptions', 'ClientSecret'], placeholder: 'REDACTED' }]],
    ]);
  });

  for (const [type, rows] of CC_READ_MASKED_MEMBERS) {
    for (const row of rows) {
      const label = `${type} ${row.path.join('.')}`;
      it(`${label} is readable in the schema snapshot: not write-only (the #809 replay would cover it), not read-only`, () => {
        const writeOnly = WRITE_ONLY_PATHS_SNAPSHOT.get(type);
        expect(writeOnly).toBeDefined();
        for (const path of writeOnly!) {
          // Neither the member nor an ancestor of it is write-only.
          expect(row.path.slice(0, path.length)).not.toEqual(path);
        }
        const readOnly = READ_ONLY_PATHS_SNAPSHOT.get(type) ?? [];
        for (const path of readOnly) expect(row.path.slice(0, path.length)).not.toEqual(path);
      });
      // The resend runs after every other patch correction and writes the
      // key whole from the template, so it would drop a correction's nested op
      // under it (a carried create-only or read-only member). A row on such a
      // key needs those ops merged into the value first.
      it(`${label}: no create-only or read-only path lies under its top-level key`, () => {
        const key = row.path[0];
        const underKey = (paths: readonly (readonly string[])[] | undefined): unknown[] =>
          (paths ?? []).filter((path) => path[0] === key);
        expect(underKey(CREATE_ONLY_PATHS_SNAPSHOT.get(type))).toEqual([]);
        expect(underKey(READ_ONLY_PATHS_SNAPSHOT.get(type))).toEqual([]);
      });
      it(`${label} walks objects only and names a non-empty placeholder`, () => {
        expect(row.path.length).toBeGreaterThan(1);
        expect(row.path).not.toContain('*');
        expect(row.placeholder.length).toBeGreaterThan(0);
      });
    }
  }
});

/**
 * Every readable (neither write-only nor read-only) string member whose name
 * reads as a secret, over the bundled registry schemas, carries a verdict. A
 * schema refresh adding one fails here until it is classified: measured
 * masked (a table row), unmeasured, or no secret value / not on the Cloud
 * Control route.
 */
const SECRET_NAMED_READABLE_MEMBERS: Readonly<Record<string, string>> = {
  'AWS::EC2::VerifiedAccessTrustProvider OidcOptions.ClientSecret': 'masked (table row)',
  'AWS::DirectConnect::PrivateVirtualInterface BgpPeers.AuthKey': 'unmeasured: needs a connection',
  'AWS::DirectConnect::PublicVirtualInterface BgpPeers.AuthKey': 'unmeasured: needs a connection',
  'AWS::DirectConnect::TransitVirtualInterface BgpPeers.AuthKey': 'unmeasured: needs a connection',
  'AWS::Invoicing::ProcurementPortalPreference TestEnvPreference.ProcurementPortalSharedSecret':
    'unmeasured: needs a procurement portal',
  'AWS::IoT::TopicRuleDestination InfluxDBProperties.SecretKey':
    'no secret: the key NAME inside the Secrets Manager secret SecretId names',
  'AWS::FSx::StorageVirtualMachine ActiveDirectoryConfiguration.SelfManagedActiveDirectoryConfiguration.DomainJoinServiceAccountSecret':
    'no secret: a Secrets Manager secret ARN',
  'AWS::MediaPackage::OriginEndpoint Authorization.CdnIdentifierSecret':
    'no secret: a Secrets Manager secret ARN',
  'AWS::MediaPackage::PackagingGroup Authorization.CdnIdentifierSecret':
    'no secret: a Secrets Manager secret ARN',
  'AWS::KinesisFirehose::DeliveryStream SplunkDestinationConfiguration.HECToken':
    'not on the Cloud Control route: SDK provider',
  'AWS::Lambda::Permission EventSourceToken': 'no secret: an Alexa skill event source id',
  'AWS::Cognito::UserPoolClient TokenValidityUnits.AccessToken': 'no secret: a time unit',
  'AWS::Cognito::UserPoolClient TokenValidityUnits.IdToken': 'no secret: a time unit',
  'AWS::Cognito::UserPoolClient TokenValidityUnits.RefreshToken': 'no secret: a time unit',
  'AWS::Connect::TaskTemplate ClientToken': 'no secret: an idempotency token',
  'AWS::EFS::AccessPoint ClientToken': 'no secret: an idempotency token',
  'AWS::S3Files::AccessPoint ClientToken': 'no secret: an idempotency token',
  'AWS::S3Files::FileSystem ClientToken': 'no secret: an idempotency token',
};

function secretNamedReadableMembers(): string[] {
  const name = /(Secret|Password|Passwd|Token|ApiKey|PrivateKey|AuthKey|Passphrase|SecretKey)$/;
  const out: string[] = [];
  for (const [type, json] of PROPERTY_SCALAR_TYPES) {
    const blocked = [
      ...(WRITE_ONLY_PATHS_SNAPSHOT.get(type) ?? []),
      ...(READ_ONLY_PATHS_SNAPSHOT.get(type) ?? []),
    ].map((path) => path.filter((segment) => segment !== '*').join('.'));
    const walk = (node: Record<string, unknown>, path: string): void => {
      for (const [key, value] of Object.entries(node)) {
        const at = key === '[]' ? path : path === '' ? key : `${path}.${key}`;
        if (typeof value !== 'string') {
          walk(value as Record<string, unknown>, at);
          continue;
        }
        if (value !== 's' || key === '[]' || !name.test(key)) continue;
        if (blocked.some((b) => at === b || at.startsWith(`${b}.`))) continue;
        out.push(`${type} ${at}`);
      }
    };
    walk(JSON.parse(json) as Record<string, unknown>, '');
  }
  return out.sort();
}

describe('secret-named readable members are each classified (go-to-k/cdkd#8504)', () => {
  it('the bundled schemas hold exactly the classified members', () => {
    expect(secretNamedReadableMembers()).toEqual(Object.keys(SECRET_NAMED_READABLE_MEMBERS).sort());
  });
  it('every member classified masked is a table row, and every row is classified masked', () => {
    const masked = Object.entries(SECRET_NAMED_READABLE_MEMBERS)
      .filter(([, verdict]) => verdict.startsWith('masked'))
      .map(([member]) => member)
      .sort();
    const rows = [...CC_READ_MASKED_MEMBERS].flatMap(([type, members]) =>
      members.map((row) => `${type} ${row.path.join('.')}`)
    );
    expect(rows.sort()).toEqual(masked);
  });
});

/**
 * The invariant over every row x patch shape x declaration: a patch that
 * writes anything carries the key whole, as declared, exactly once, beside
 * every op on other keys; with no real value declared at the member, or an
 * empty patch, the patch is unchanged.
 */
describe('withMaskedReadMembersResent invariant (go-to-k/cdkd#8504)', () => {
  const other: JsonPatchOp = { op: 'add', path: '/Tags', value: [{ Key: 'k', Value: 'b' }] };
  const removeOther: JsonPatchOp = { op: 'remove', path: '/Description' };
  for (const [type, rows] of CC_READ_MASKED_MEMBERS) {
    for (const row of rows) {
      const key = row.path[0]!;
      const declaredValue = (leaf: unknown): Record<string, unknown> => {
        const root: Record<string, unknown> = {};
        let node = root;
        for (const segment of row.path.slice(0, -1)) {
          node[segment] = { Sibling: 'kept' };
          node = node[segment] as Record<string, unknown>;
        }
        node[row.path[row.path.length - 1]!] = leaf;
        return root;
      };
      const desiredShapes: Array<[string, Record<string, unknown>, boolean]> = [
        ['declares a real value', { ...declaredValue('s3cr3t'), Tags: [] }, true],
        ['declares the placeholder (a read-back bag)', declaredValue(row.placeholder), false],
        ['lacks the key', { Tags: [] }, false],
        ['holds the key without the member', { [key]: { Sibling: 'kept' } }, false],
        ['holds a non-object at the key', { [key]: 'scalar' }, false],
      ];
      const patchShapes: Array<[string, JsonPatchOp[]]> = [
        ['empty', []],
        ['another key only', [other]],
        ['another key removed', [removeOther]],
        ['the key whole', [{ op: 'add', path: `/${key}`, value: { x: 1 } }, other]],
        ['a nested op under the key', [{ op: 'replace', path: `/${key}/Sibling`, value: 'n' }]],
        ['a key sharing the prefix', [{ op: 'add', path: `/${key}Extra`, value: 1 }]],
      ];
      for (const [dLabel, desired, real] of desiredShapes) {
        for (const [pLabel, patch] of patchShapes) {
          it(`${type} ${row.path.join('.')}: desired ${dLabel}, patch ${pLabel}`, () => {
            const out = withMaskedReadMembersResent(type, patch, desired);
            if (!real || patch.length === 0) {
              expect(out).toEqual(patch);
              return;
            }
            const onKey = out.filter(
              (op) => op.path === `/${key}` || op.path.startsWith(`/${key}/`)
            );
            expect(onKey).toEqual([{ op: 'add', path: `/${key}`, value: desired[key] }]);
            // A copy: the wire patch never aliases the desired bag.
            expect(onKey[0]!.value).not.toBe(desired[key]);
            expect(out.filter((op) => !onKey.includes(op))).toEqual(
              patch.filter((op) => op.path !== `/${key}` && !op.path.startsWith(`/${key}/`))
            );
          });
        }
      }
    }
  }

  it('leaves a type with no row alone', () => {
    const desired = { OidcOptions: OIDC };
    expect(keysHoldingMaskedMembers('AWS::S3::Bucket', desired)).toEqual([]);
    expect(withMaskedReadMembersResent('AWS::S3::Bucket', [other], desired)).toEqual([other]);
  });
});

type PatchOp = { op: string; path: string; value?: unknown };

function sentPatches(): PatchOp[][] {
  return mockCloudControlSend.mock.calls
    .filter((c) => c[0]?.constructor?.name === 'UpdateResourceCommand')
    .map(
      (c) => JSON.parse((c[0] as { input: { PatchDocument: string } }).input.PatchDocument) as PatchOp[]
    );
}

describe('CloudControlProvider update of a Verified Access trust provider (go-to-k/cdkd#8504)', () => {
  let provider: CloudControlProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    clearWriteOnlyPropertiesCache();
    clearCreateOnlyPropertiesCache();
    mockCloudFormationSend.mockResolvedValue({
      Schema: JSON.stringify({
        writeOnlyProperties: ['/properties/NativeApplicationOidcOptions/ClientSecret'],
      }),
    });
    mockCloudControlSend.mockImplementation((cmd: { constructor: { name: string } }) => {
      const name = cmd.constructor.name;
      if (name === 'UpdateResourceCommand') {
        return Promise.resolve({ ProgressEvent: { RequestToken: 'tok' } });
      }
      if (name === 'GetResourceRequestStatusCommand') {
        return Promise.resolve({ ProgressEvent: { OperationStatus: 'SUCCESS', Identifier: 'vatp-1' } });
      }
      if (name === 'GetResourceCommand') {
        return Promise.resolve({
          ResourceDescription: {
            Identifier: 'vatp-1',
            Properties: JSON.stringify({
              OidcOptions: { ...OIDC, ClientSecret: 'REDACTED' },
              Tags: [{ Key: 'Phase', Value: 'a' }],
            }),
          },
        });
      }
      return Promise.resolve({});
    });
    provider = new CloudControlProvider();
  });

  const base = {
    TrustProviderType: 'user',
    UserTrustProviderType: 'oidc',
    PolicyReferenceName: 'p',
    OidcOptions: OIDC,
  };

  it('re-adds the declared OidcOptions beside a Tags-only change', async () => {
    await provider.update(
      'Tp',
      'vatp-1',
      VA,
      { ...base, Tags: [{ Key: 'Phase', Value: 'b' }] },
      { ...base, Tags: [{ Key: 'Phase', Value: 'a' }] }
    );
    const [patch] = sentPatches();
    expect(patch).toContainEqual({ op: 'add', path: '/OidcOptions', value: OIDC });
    expect(patch).toContainEqual({ op: 'add', path: '/Tags', value: [{ Key: 'Phase', Value: 'b' }] });
    expect(JSON.stringify(patch)).not.toContain('REDACTED');
  });

  it('sends a changed OidcOptions once, whole', async () => {
    const changed = { ...OIDC, Scope: 'openid email' };
    await provider.update('Tp', 'vatp-1', VA, { ...base, OidcOptions: changed }, base);
    const [patch] = sentPatches();
    expect(patch!.filter((op) => op.path.startsWith('/OidcOptions'))).toEqual([
      { op: 'add', path: '/OidcOptions', value: changed },
    ]);
  });

  it('sends nothing when nothing changed', async () => {
    const result = await provider.update('Tp', 'vatp-1', VA, base, base);
    expect(sentPatches()).toEqual([]);
    expect(result.sentNothing).toBe(true);
  });

  // #8175: a sibling the update cleared is sent again in a second update,
  // which Cloud Control also applies onto its REDACTED read model.
  it('re-adds the declared OidcOptions to the cleared-sibling re-send too', async () => {
    let updates = 0;
    const model = (withDescription: boolean) => ({
      ...base,
      OidcOptions: { ...OIDC, ClientSecret: 'REDACTED' },
      ...(withDescription ? { Description: 'd' } : {}),
      Tags: [{ Key: 'Phase', Value: updates > 0 ? 'b' : 'a' }],
    });
    mockCloudControlSend.mockImplementation((cmd: { constructor: { name: string } }) => {
      const name = cmd.constructor.name;
      if (name === 'UpdateResourceCommand') {
        updates += 1;
        return Promise.resolve({ ProgressEvent: { RequestToken: `tok-${updates}` } });
      }
      if (name === 'GetResourceRequestStatusCommand') {
        return Promise.resolve({
          ProgressEvent: {
            OperationStatus: 'SUCCESS',
            Identifier: 'vatp-1',
            ResourceModel: JSON.stringify(model(updates !== 1)),
          },
        });
      }
      if (name === 'GetResourceCommand') {
        return Promise.resolve({
          ResourceDescription: {
            Identifier: 'vatp-1',
            Properties: JSON.stringify(model(updates !== 1)),
          },
        });
      }
      return Promise.resolve({});
    });
    const desired = { ...base, Description: 'd' };
    await provider.update(
      'Tp',
      'vatp-1',
      VA,
      { ...desired, Tags: [{ Key: 'Phase', Value: 'b' }] },
      { ...desired, Tags: [{ Key: 'Phase', Value: 'a' }] },
      { observedBeforeUpdate: { ...desired, Tags: [{ Key: 'Phase', Value: 'a' }] } }
    );
    const patches = sentPatches();
    expect(patches).toHaveLength(2);
    expect(patches[1]).toContainEqual({ op: 'add', path: '/Description', value: 'd' });
    expect(patches[1]).toContainEqual({ op: 'add', path: '/OidcOptions', value: OIDC });
    expect(JSON.stringify(patches)).not.toContain('REDACTED');
  });

  it('leaves a provider without OidcOptions alone', async () => {
    const device = { TrustProviderType: 'device', DeviceTrustProviderType: 'jamf' };
    await provider.update(
      'Tp',
      'vatp-1',
      VA,
      { ...device, Tags: [{ Key: 'Phase', Value: 'b' }] },
      { ...device, Tags: [{ Key: 'Phase', Value: 'a' }] }
    );
    const [patch] = sentPatches();
    expect(patch!.some((op) => op.path.startsWith('/OidcOptions'))).toBe(false);
  });
});
