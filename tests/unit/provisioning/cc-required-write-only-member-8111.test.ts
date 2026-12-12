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
 * members), never listed by hand. Each type in it is either kept off Cloud
 * Control (checked below, not asserted by a row) or carries a reason in
 * {@link REASONS}. A type a schema refresh adds to the population fails here
 * until someone decides which.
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

type TypesOf<T> = { types: Record<string, T> };
const fixture = <T>(name: string): Record<string, T> =>
  (JSON.parse(readFileSync(`tests/fixtures/${name}`, 'utf8')) as TypesOf<T>).types;

const SECRET_PATHS = fixture<{ writeOnly?: string[][] }>('cfn-registry-secret-paths.json');
const NESTED_REQUIRED = fixture<Record<string, string[] | null> | null>(
  'cfn-registry-nested-required.json'
);
const CLOSED_MEMBERS = fixture<Record<string, string[]>>('cfn-registry-closed-objects.json');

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
 * Why each other type of the population may stay on Cloud Control. Not
 * measured unless the reason says so; go-to-k/cdkd#8140 carries the
 * measurement each needs.
 */
const REASONS: ReadonlyMap<string, string> = new Map([
  [
    'AWS::AmplifyGen3::App',
    'the member (ProductionBranch) is also create-only, so it is never re-added unchanged; whether a patch without it is refused is unmeasured (#8140)',
  ],
  [
    'AWS::AppStream::DirectoryConfig',
    'no SDK provider; re-sends the same service account password, effect unmeasured (#8140)',
  ],
  [
    'AWS::DevOpsAgent::AgentSpace',
    'no SDK provider; re-sends the same identity provider client secret, effect unmeasured (#8140)',
  ],
  [
    'AWS::EC2::ClientVpnEndpoint',
    'not a credential: re-sends the declared DevicePostureOptions.Enabled (#8140)',
  ],
  [
    'AWS::EMR::Cluster',
    'kept on its SDK provider unless an SDK-unwired property routes it; KerberosAttributes is create-only, so whether a patch without it is refused is unmeasured (#8140)',
  ],
  [
    'AWS::Events::Connection',
    'no SDK provider; measured on BASIC auth (#8140): a patch without AuthParameters is refused, and re-adding the same credentials succeeded with the connection AUTHORIZED and its secret on one version',
  ],
  [
    'AWS::Wisdom::MessageTemplate',
    'not a credential: re-sends the declared attachment presigned URL; whether the attachment is re-uploaded is unmeasured (#8140)',
  ],
]);

describe('Cloud Control types whose read model omits a required write-only member (go-to-k/cdkd#8111)', () => {
  const POPULATION = population();

  it('derives the measured case', () => {
    expect(POPULATION.get('AWS::IAM::User')).toEqual(['LoginProfile/Password']);
  });

  it('every type is kept off Cloud Control or carries a reason, and no row is stale', () => {
    const unclassified = [...POPULATION.keys()].filter(
      (type) => !keptOffCloudControl(type) && !REASONS.has(type)
    );
    expect(unclassified).toEqual([]);
    const stale = [...REASONS.keys()].filter((type) => !POPULATION.has(type));
    expect(stale).toEqual([]);
    // A reason never stands in for a type the SDK provider does keep off.
    expect([...REASONS.keys()].filter(keptOffCloudControl)).toEqual([]);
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
