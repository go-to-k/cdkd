/**
 * go-to-k/cdkd#9600: a policy a service returns in its own spelling is no drift on any type, by
 * the document's shape rather than a list of types. A changed grant stays drift.
 */
import { describe, it, expect } from 'vite-plus/test';
import { calculateResourceDrift } from '../../../src/analyzer/drift-calculator.js';
import { verbatimEchoDriftKeys } from '../../../src/analyzer/drift-verbatim-paths.js';

type Bag = Record<string, unknown>;
const ACCOUNT = '111111111111';
const ROOT = `arn:aws:iam::${ACCOUNT}:root`;

const sent = (over: Bag = {}): Bag => ({
  Statement: [
    {
      Effect: 'Allow',
      Principal: { AWS: [ACCOUNT] },
      Action: ['a:Get'],
      Resource: ['*'],
      Condition: { StringEquals: { 'aws:PrincipalAccount': [ACCOUNT] } },
      ...over,
    },
  ],
});
const read = (over: Bag = {}, top: Bag = {}): Bag => ({
  Version: '2008-10-17',
  Statement: [
    {
      Effect: 'Allow',
      Principal: { AWS: ROOT },
      Action: 'a:Get',
      Resource: '*',
      Condition: { StringEquals: { 'aws:PrincipalAccount': ACCOUNT } },
      ...over,
    },
  ],
  ...top,
});

/** Every place a policy sits: a top-level key, listed or not, a nested block and a Region's entry. */
const PLACES: Array<[string, string, (policy: Bag) => Bag]> = [
  ['a listed type', 'AWS::SQS::QueuePolicy', (p) => ({ PolicyDocument: p })],
  ['a type measured later', 'AWS::Backup::BackupVault', (p) => ({ AccessPolicy: p })],
  ['a type nobody listed', 'AWS::New::Thing', (p) => ({ SomePolicy: p })],
  [
    'a replica',
    'AWS::DynamoDB::GlobalTable',
    (p) => ({ Replicas: [{ Region: 'us-east-1', ResourcePolicy: { PolicyDocument: p } }] }),
  ],
];

describe.each(PLACES)('a policy in %s', (_label, type, at) => {
  const paths = (own: Bag, live: Bag, observed = false): string[] =>
    calculateResourceDrift(own, live, {
      resourceType: type,
      unionWalkObjects: observed,
      unionWalkPaths: verbatimEchoDriftKeys(type),
    }).map((change) => change.path);

  it.each([true, false])('is no drift in the spelling AWS returns (snapshot: %s)', (observed) => {
    expect(paths(at(sent()), at(read()), observed)).toEqual([]);
  });

  it.each<[string, Bag, Bag?]>([
    ['another principal', { Principal: { AWS: 'arn:aws:iam::222222222222:root' } }],
    ['one more principal', { Principal: { AWS: [ROOT, 'arn:aws:iam::222222222222:root'] } }],
    ['another action', { Action: 'a:*' }],
    ['one more action', { Action: ['a:Get', 'a:Put'] }],
    ['another condition value', { Condition: { StringEquals: { 'aws:PrincipalAccount': '2' } } }],
    ['no condition', { Condition: undefined }],
    ['the other effect', { Effect: 'Deny' }],
    ['policy variables', {}, { Version: '2012-10-17' }],
    ['a member of the document', {}, { Id: 'x' }],
  ])('still differs from a read with %s', (_title, over, top) => {
    expect(paths(at(sent()), at(read(over, top)), true)).not.toEqual([]);
  });

  it('still differs from a read with one more statement', () => {
    const live = read();
    const more = { ...live, Statement: [...(live['Statement'] as Bag[]), { Effect: 'Allow' }] };
    expect(paths(at(sent()), at(more))).not.toEqual([]);
  });
});

it('pairs a replica with its own Region', () => {
  const replica = (Region: string, p: Bag): Bag => ({ Region, ResourcePolicy: { PolicyDocument: p } });
  const drift = (live: Bag[]): number =>
    calculateResourceDrift(
      { Replicas: [replica('us-east-1', sent()), replica('us-west-2', sent({ Action: ['a:Put'] }))] },
      { Replicas: live },
      { resourceType: 'AWS::DynamoDB::GlobalTable', unorderedPaths: ['Replicas'] }
    ).length;
  const west = replica('us-west-2', read({ Action: 'a:Put' }));
  expect(drift([west, replica('us-east-1', read())])).toBe(0);
  expect(drift([replica('us-east-1', read({ Action: 'a:Put' })), west])).toBe(1);
});

describe('what is no policy is compared as written (#9600)', () => {
  const drifted = (type: string, own: Bag, live: Bag): string[] =>
    calculateResourceDrift(own, live, { resourceType: type }).map((change) => change.path);
  const result = (Action: unknown, key = 'Result'): Bag => ({
    States: { Make: { Type: 'Pass', [key]: { Statement: { Effect: 'Allow', Action } } } },
  });

  it.each(['Result', 'Policy'])('a state that returns the shape of a policy under %s', (key) => {
    const [own, live] = [result(['read'], key), result('read', key)];
    expect(
      drifted('AWS::StepFunctions::StateMachine', { Definition: own }, { Definition: live })
    ).not.toEqual([]);
  });

  it('a value that is no plain object is left as read', () => {
    const at = (): Bag => ({ PolicyDates: { Created: new Date(0) } });
    expect(drifted('AWS::New::Thing', at(), at())).toEqual([]);
  });
});

const MEASURED: Array<[string, string]> = [
  ['AWS::S3::AccessPoint', 'Policy'],
  ['AWS::S3Express::BucketPolicy', 'PolicyDocument'],
  ['AWS::S3Tables::TableBucketPolicy', 'ResourcePolicy'],
  ['AWS::S3Vectors::VectorBucketPolicy', 'Policy'],
  ['AWS::Backup::BackupVault', 'AccessPolicy'],
  ['AWS::CodeArtifact::Domain', 'PermissionsPolicyDocument'],
  ['AWS::CodeArtifact::Repository', 'PermissionsPolicyDocument'],
  ['AWS::EventSchemas::RegistryPolicy', 'Policy'],
  ['AWS::Kinesis::ResourcePolicy', 'ResourcePolicy'],
  ['AWS::VpcLattice::AuthPolicy', 'Policy'],
  ['AWS::ApiGateway::RestApi', 'Policy'],
];

it.each(MEASURED)('%s reports a key only AWS holds, without a snapshot (#9600)', (type, key) => {
  const own = { Statement: { Effect: 'Allow', Principal: '*', Action: 'a:Get' } };
  const drift = (added: Bag): string[] =>
    calculateResourceDrift(
      { [key]: own },
      { [key]: { Version: '2008-10-17', Statement: [{ ...own.Statement, ...added }] } },
      { resourceType: type, unionWalkPaths: verbatimEchoDriftKeys(type) }
    ).map((change) => change.path);
  expect(drift({})).toEqual([]);
  expect(drift({ Condition: { Bool: { 'aws:SecureTransport': 'true' } } })).not.toEqual([]);
});
