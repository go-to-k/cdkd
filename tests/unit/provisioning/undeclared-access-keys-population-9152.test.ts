/**
 * Every settable property whose name says it grants or opens access is one the type's SDK read
 * reports whenever AWS holds it, or is listed with the reason it is not.
 */
import { describe, expect, it } from 'vite-plus/test';
import { loadProviderRegistries } from '../_provider-registries.js';
import { TOP_LEVEL_PROPERTIES } from '../../../src/provisioning/top-level-required.generated.js';
import { READ_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/read-only-snapshot.generated.js';
import { WRITE_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/write-only-snapshot.generated.js';
import { siblingWrittenKeys } from '../../../src/provisioning/cc-unset-at-capture.js';

const ACCESS = /Polic|Public|Access|Permission|Grant|Auth|Cors|Principal|SecurityGroup|InternetAccess/;

const NOT_READ_BACK: Readonly<Record<string, string>> = {
  'AWS::ApiGateway::Method AuthorizationScopes':
    'read when AuthorizationType uses an authorizer; the type itself is always compared',
  'AWS::ApiGateway::Method AuthorizerId':
    'read when AuthorizationType uses an authorizer; the type itself is always compared',
  'AWS::Cognito::UserPool EmailAuthenticationMessage':
    'message text; EnabledMfas is what grants',
  'AWS::Cognito::UserPool EmailAuthenticationSubject':
    'message text; EnabledMfas is what grants',
  'AWS::Cognito::UserPool WebAuthnFactorConfiguration':
    'read on every MFA read AWS answers with it; absent until passkeys are set',
  'AWS::Cognito::UserPool WebAuthnRelyingPartyID':
    'read on every MFA read AWS answers with it; absent until passkeys are set',
  'AWS::Cognito::UserPool WebAuthnUserVerification':
    'read on every MFA read AWS answers with it; absent until passkeys are set',
  'AWS::DLM::LifecyclePolicy DefaultPolicy':
    'a snapshot schedule, not an access policy',
  'AWS::DLM::LifecyclePolicy PolicyClass':
    'a snapshot schedule, not an access policy',
  'AWS::DLM::LifecyclePolicy PolicyDetails':
    'a snapshot schedule, not an access policy',
  'AWS::EC2::Instance SecurityGroups':
    'the name spelling of SecurityGroupIds, which is read',
  'AWS::EC2::SecurityGroupIngress SourceSecurityGroupName':
    'the name spelling of SourceSecurityGroupId; create-only',
  'AWS::EC2::SecurityGroupIngress SourceSecurityGroupOwnerId':
    'beside SourceSecurityGroupId; create-only',
  'AWS::ECR::Repository RepositoryPolicyText':
    'Lambda writes it itself when a function pulls the image; documented in docs/cli-drift.md',
  'AWS::EMR::Cluster AutoTerminationPolicy':
    'a scaling setting, not an access policy; read when declared or already recorded',
  'AWS::EMR::Cluster ManagedScalingPolicy':
    'a scaling setting, not an access policy; read when declared or already recorded',
  'AWS::FSx::FileSystem SecurityGroupIds':
    'create-only; AWS never reports it',
  'AWS::RDS::DBCluster EnableInternetAccessGateway':
    'read whenever AWS reports it, which it does on Aurora PostgreSQL only',
  'AWS::RDS::DBInstance DBSecurityGroups':
    'EC2-Classic groups, which no account can create',
  'AWS::RDS::DBInstance DomainAuthSecretArn':
    'names a secret to join a domain; grants nothing',
  'AWS::SNS::Subscription FilterPolicyScope':
    'which part FilterPolicy matches; the filter itself is compared',
};

const { realAws } = loadProviderRegistries();
const topLevel = (snapshot: ReadonlyMap<string, ReadonlyArray<readonly string[]>>, type: string) =>
  new Set((snapshot.get(type) ?? []).filter((p) => p.length === 1).map((p) => p[0]!));

function omitted(): { rows: string[]; types: number } {
  const siblings = siblingWrittenKeys();
  const rows: string[] = [];
  let types = 0;
  for (const type of realAws.getRegisteredTypes()) {
    if (realAws.getProviderType(type) !== 'sdk') continue;
    const provider = realAws.getProvider(type);
    if (typeof provider.readCurrentState !== 'function') continue;
    types++;
    const skip = new Set([
      ...(provider.getDriftReadbackKeys?.(type) ?? []),
      ...topLevel(READ_ONLY_PATHS_SNAPSHOT, type),
      ...topLevel(WRITE_ONLY_PATHS_SNAPSHOT, type),
      ...(siblings.get(type) ?? []),
    ]);
    for (const key of new Set(TOP_LEVEL_PROPERTIES.get(type) ?? [])) {
      if (ACCESS.test(key) && !skip.has(key)) rows.push(`${type} ${key}`);
    }
  }
  return { rows: rows.sort(), types };
}

describe('an access property no read reports is a decision (#9152)', () => {
  const { rows, types } = omitted();

  it('covers the SDK types (floor)', () => {
    expect(types).toBeGreaterThan(130);
  });

  it('every omitted one is listed', () => {
    expect(rows).toEqual(Object.keys(NOT_READ_BACK).sort());
  });

  it('a VPC endpoint policy and a REST API policy are read back', () => {
    for (const row of ['AWS::EC2::VPCEndpoint PolicyDocument', 'AWS::ApiGateway::RestApi Policy']) {
      expect(rows).not.toContain(row);
    }
  });
});
