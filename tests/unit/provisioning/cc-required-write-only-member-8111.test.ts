/**
 * go-to-k/cdkd#8111, the class: a Cloud Control type whose schema marks a
 * nested member both `writeOnly` and `required`, inside an object the read
 * handler still returns (it holds a readable member). The read model then
 * holds that object without the member, so every Cloud Control update has to
 * carry it again: a patch that leaves the object out is refused on model
 * validation (measured on `AWS::IAM::User`: "#/LoginProfile: required key
 * [Password] not found"), and one that re-adds it makes the handler, which
 * compares against the read model, act on the credential as if it changed.
 * For an IAM user that re-set the password and put back
 * `PasswordResetRequired: true` on a Tags-only update; CloudFormation, which
 * compares against the previous template, kept it.
 *
 * The population is derived from the registry-wide fixtures
 * (`cfn-registry-secret-paths.json` writeOnly paths x
 * `cfn-registry-nested-required.json` x `cfn-registry-closed-objects.json`
 * members), never listed by hand. Each type in it is kept off Cloud Control
 * (checked below, not asserted by a row), carries a row of
 * `CC_UPDATE_REFUSED_MEMBERS` (go-to-k/cdkd#8140: the deploy refuses the
 * update or warns about the re-send), or carries a measured reason in
 * {@link REASONS}. A type a schema refresh adds to the population fails here
 * until someone decides which. A member that is also create-only needs a
 * `refused` row: no Cloud Control patch can update such a resource.
 */
import { readFileSync } from 'node:fs';
import { describe, it, expect } from 'vite-plus/test';
import {
  ProviderRegistry,
  STICKY_CC_MIGRATION_EXEMPT,
  wouldReturnToSdkProvider,
} from '../../../src/provisioning/provider-registry.js';
import { getPropertyCoverage } from '../../../src/provisioning/property-coverage.js';
import { SDK_UNMODELLED_NESTED_PATHS } from '../../../src/provisioning/sdk-unmodelled-nested-paths.js';
import { IAMUserGroupProvider } from '../../../src/provisioning/providers/iam-user-group-provider.js';
import { CC_UPDATE_REFUSED_MEMBERS } from '../../../src/provisioning/cc-update-refused-members.js';
import { WRITE_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/write-only-snapshot.generated.js';

type TypesOf<T> = { types: Record<string, T> };
const fixture = <T>(name: string): Record<string, T> =>
  (JSON.parse(readFileSync(`tests/fixtures/${name}`, 'utf8')) as TypesOf<T>).types;

const SECRET_PATHS = fixture<{ writeOnly?: string[][] }>('cfn-registry-secret-paths.json');
const NESTED_REQUIRED = fixture<Record<string, string[] | null> | null>(
  'cfn-registry-nested-required.json'
);
const CLOSED_MEMBERS = fixture<Record<string, string[]>>('cfn-registry-closed-objects.json');
const CREATE_ONLY = fixture<string[][]>('cfn-registry-create-only-paths.json');

/** Whether a create-only path of `type` equals or contains `path` (`a/b/c`). */
function createOnlyCovers(type: string, path: string): boolean {
  return (CREATE_ONLY[type] ?? []).some((createOnly) => {
    const joined = createOnly.join('/');
    return path === joined || path.startsWith(`${joined}/`);
  });
}

/** Each row of `CC_UPDATE_REFUSED_MEMBERS` as `type -> [path, kind]`. */
function tableRows(): Map<string, Array<[string, 'refused' | 'resent']>> {
  const out = new Map<string, Array<[string, 'refused' | 'resent']>>();
  for (const [type, rows] of CC_UPDATE_REFUSED_MEMBERS) {
    out.set(
      type,
      rows.flatMap((row) => row.paths.map((path) => [path.join('/'), row.kind] as [string, 'refused' | 'resent']))
    );
  }
  return out;
}

/** Each type's write-only paths that the mechanism above reaches. */
function population(): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const [type, { writeOnly = [] }] of Object.entries(SECRET_PATHS)) {
    const writeOnlySet = new Set(writeOnly.map((path) => path.join('/')));
    for (const path of writeOnly) {
      if (path.length < 2) continue;
      const parent = path.slice(0, -1);
      // A write-only ancestor keeps the whole object out of the read model.
      if (parent.some((_, i) => writeOnlySet.has(parent.slice(0, i + 1).join('/')))) continue;
      const label = parent.filter((segment) => segment !== '*').join('.');
      const required = NESTED_REQUIRED[type]?.[label] ?? [];
      if (!required.includes(path[path.length - 1]!)) continue;
      // An object of write-only members only is never read back. An open
      // object (no member list) may be, so it counts.
      const members = CLOSED_MEMBERS[type]?.[label];
      if (
        members !== undefined &&
        members.every((member) => writeOnlySet.has([...parent, member].join('/')))
      ) {
        continue;
      }
      out.set(type, [...(out.get(type) ?? []), path.join('/')]);
    }
  }
  return out;
}

/**
 * A type its SDK provider keeps off Cloud Control: the provider handles every
 * top-level property and every nested path (no SDK-unwired row, no
 * `SDK_UNMODELLED_NESTED_PATHS` entry), and a resource Cloud Control already
 * recorded returns to it through the sticky exemption.
 */
function keptOffCloudControl(type: string): boolean {
  const coverage = getPropertyCoverage(type);
  return (
    coverage !== undefined &&
    coverage.sdkUnwired.size === 0 &&
    SDK_UNMODELLED_NESTED_PATHS[type] === undefined &&
    STICKY_CC_MIGRATION_EXEMPT.has(type)
  );
}

/**
 * Why each type of the population with no row of `CC_UPDATE_REFUSED_MEMBERS`
 * may stay on Cloud Control and re-send the member: each measured (us-east-1).
 */
const REASONS: ReadonlyMap<string, string> = new Map([
  [
    'AWS::AppStream::DirectoryConfig',
    "no SDK provider; measured 2026-12-12 (#8140): a patch without ServiceAccountCredentials is refused, and re-adding it made UpdateDirectoryConfig carry the credentials, as CloudFormation's own update changing only the OU names did (CloudTrail): CloudFormation parity",
  ],
  [
    'AWS::Events::Connection',
    'no SDK provider; measured 2026-12-12 on BASIC auth (#8111): a patch without AuthParameters is refused, and re-adding the same credentials succeeded with the connection AUTHORIZED and its secret on one version',
  ],
]);

/** Measured top-level rows of the table (go-to-k/cdkd#8543), outside the nested shape. */
// The DocDB RotateMasterUserPassword row left the table with go-to-k/cdkd#8759.
const TOP_LEVEL_MEASURED: ReadonlyMap<string, readonly string[]> = new Map<string, readonly string[]>();

function topLevelWriteOnly(type: string, key: string): boolean {
  return (WRITE_ONLY_PATHS_SNAPSHOT.get(type) ?? []).some((p) => p.length === 1 && p[0] === key);
}

describe('Cloud Control types whose read model omits a required write-only member (go-to-k/cdkd#8111)', () => {
  const POPULATION = population();

  it('derives the measured case', () => {
    expect(POPULATION.get('AWS::IAM::User')).toEqual(['LoginProfile/Password']);
  });

  it('every type is kept off Cloud Control, carries a #8140 row, or a measured reason, and no row is stale', () => {
    const rows = tableRows();
    const unclassified = [...POPULATION.keys()].filter(
      (type) => !keptOffCloudControl(type) && !REASONS.has(type) && !rows.has(type)
    );
    expect(unclassified).toEqual([]);
    const stale = [...REASONS.keys()].filter((type) => !POPULATION.has(type));
    expect(stale).toEqual([]);
    // A reason never stands in for a type the SDK provider does keep off.
    expect([...REASONS.keys()].filter(keptOffCloudControl)).toEqual([]);
    // One classification per type.
    expect([...REASONS.keys()].filter((type) => rows.has(type))).toEqual([]);
  });

  it('each #8140 row names a member of the population', () => {
    // go-to-k/cdkd#8543: a measured top-level write-only key is outside the
    // nested shape; it must still be write-only.
    const offPopulation = [...tableRows()].flatMap(([type, paths]) =>
      paths
        .filter(([path]) => POPULATION.get(type)?.includes(path) !== true)
        .filter(([path]) => !(TOP_LEVEL_MEASURED.get(type)?.includes(path) === true && topLevelWriteOnly(type, path)))
        .map(([path]) => `${type}:${path}`)
    );
    expect(offPopulation).toEqual([]);
  });

  it('a member that is also create-only carries a refused row (#8140: no patch can update it)', () => {
    const rows = tableRows();
    const missing = [...POPULATION].flatMap(([type, paths]) =>
      paths
        .filter((path) => createOnlyCovers(type, path))
        .filter((path) => !rows.get(type)?.some(([p, kind]) => p === path && kind === 'refused'))
        .map((path) => `${type}:${path}`)
    );
    expect(missing).toEqual([]);
    // The shape holds the two types measured and derived in #8140.
    const shaped = [...POPULATION]
      .filter(([type, paths]) => paths.some((path) => createOnlyCovers(type, path)))
      .map(([type]) => type);
    expect(shaped.sort()).toEqual(['AWS::AmplifyGen3::App', 'AWS::EMR::Cluster']);
  });

  it('keeps an IAM user with every login profile member on its SDK provider', () => {
    expect(keptOffCloudControl('AWS::IAM::User')).toBe(true);
    const bag = {
      UserName: 'u',
      LoginProfile: { Password: 'pw', PasswordResetRequired: true, MaxSigninSessionDuration: 7200 },
    };
    const registry = new ProviderRegistry();
    registry.register('AWS::IAM::User', new IAMUserGroupProvider());
    expect(registry.getProviderFor({ resourceType: 'AWS::IAM::User', properties: bag }).provisionedBy).toBe(
      'sdk'
    );
    expect(
      wouldReturnToSdkProvider({
        resourceType: 'AWS::IAM::User',
        desiredProperties: bag,
        previousProperties: bag,
      })
    ).toBe(true);
  });
});
