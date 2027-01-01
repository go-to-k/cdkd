/**
 * go-to-k/cdkd#9955: a delete call can answer not-found for a resource that still exists, and a
 * record dropped on that answer leaves it in AWS with nothing that names it (#8713 on the Cloud
 * Control route, #9951 in an SDK provider).
 *
 * Every registered type states in `delete-miss-verdicts.ts` why its delete's not-found can be
 * trusted. A new provider fails here until it does.
 *
 * `complete` is checked only against creates classified in `async-operation-waits.ts`: measure a type
 * before giving it that verdict.
 */
import { beforeAll, describe, expect, it } from 'vite-plus/test';
import { ASYNC_OPERATION_CLASSIFICATION } from '../../../src/provisioning/async-operation-waits.js';
import { loadProviderRegistries } from '../_provider-registries.js';
import { reachedWaits, type Fn, type Reached } from './_provider-wait-walk.js';
import { MISS_VERDICTS } from './delete-miss-verdicts.js';

const typesOf = (kind: string): string[] =>
  Object.entries(MISS_VERDICTS)
    .filter(([, v]) => v.kind === kind)
    .map(([type]) => type);

/** The creates, by `service:Operation`, that start work AWS goes on with after the call returns. */
const SETTLES_LATER = new Set(
  Object.entries(ASYNC_OPERATION_CLASSIFICATION)
    .map(([key]) => key)
    .filter((key) => !/:(Delete|Deregister|Modify|Update)/.test(key))
);

/** Of those, the ones whose resource is there to delete at once; the work is on a part of it. */
const THERE_AT_ONCE = new Set([
  'api-gateway:CreateRestApi',
  'api-gateway:ImportRestApi',
  'api-gateway:PutRestApi',
  'appconfig:CreateEnvironment',
  'cloudtrail:StartLogging',
  'codebuild:CreateProject',
  'codebuild:CreateWebhook',
  'docdb:CreateDBSubnetGroup',
  'ec2:AssociateRouteTable',
  'ec2:AuthorizeSecurityGroupEgress',
  'ec2:AuthorizeSecurityGroupIngress',
  'ec2:CreateInternetGateway',
  'ec2:RevokeSecurityGroupEgress',
  'ecs:RegisterTaskDefinition',
  'kms:CreateKey',
  'neptune:CreateDBSubnetGroup',
  'rds:CreateDBSubnetGroup',
  'route-53:ChangeResourceRecordSets',
  'secrets-manager:CreateSecret',
]);

/** The AWS operations a function sends, by the SDK client its file imports each command from. */
function sentBy(fn: Fn): string[] {
  const file = fn.getSourceFile().text;
  return [...fn.getText().matchAll(/new (\w+)Command\(/g)].map(([, operation]) => {
    const from = [...file.matchAll(/import\s*(?:type\s*)?\{([^}]*)\}\s*from '@aws-sdk\/client-([\w-]+)'/g)];
    const service = from.find(([, names]) => names!.includes(`${operation}Command`))?.[2];
    return `${service}:${operation}`;
  });
}

const OWN_DESTROY = new Set(['AWS::CloudFormation::Stack']);

describe("a not-found from a type's own delete (go-to-k/cdkd#9955)", () => {
  let deletes: Map<string, Reached>;
  let creates: Map<string, Reached>;

  beforeAll(() => {
    deletes = reachedWaits(['delete'], OWN_DESTROY);
    creates = reachedWaits(['create'], OWN_DESTROY);
  }, 180_000);

  it('gives every registered type a verdict, and no other', () => {
    // Real AWS only: an emulator's extra types leave nothing in AWS.
    const registered = new Set(loadProviderRegistries().realAws.getRegisteredTypes());
    expect(registered.size).toBeGreaterThan(140);
    expect(Object.keys(MISS_VERDICTS).sort()).toEqual([...registered].sort());
  });

  it('a type said to confirm reaches the function that reads', () => {
    const missing = Object.entries(MISS_VERDICTS).flatMap(([type, v]) =>
      v.kind === 'confirmed' && !deletes.get(type)!.calls.has(v.via) ? [type] : []
    );
    expect(typesOf('confirmed').length).toBeGreaterThan(8);
    expect(missing).toEqual([]);
  });

  it('no type said to be complete at once has a create that settles later', () => {
    const later = (type: string): string[] => {
      const sent = new Set([...creates.get(type)!.seen].flatMap(sentBy));
      return [...sent].filter((op) => SETTLES_LATER.has(op) && !THERE_AT_ONCE.has(op));
    };
    expect(SETTLES_LATER.size).toBeGreaterThan(20);
    expect(later('AWS::RDS::DBInstance')).toContain('rds:CreateDBInstance');
    expect(
      typesOf('complete').flatMap((type) => later(type).map((operation) => `${type} ${operation}`))
    ).toEqual([]);
  });
});
