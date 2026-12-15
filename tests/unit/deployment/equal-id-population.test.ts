import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it, expect } from 'vite-plus/test';
import { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import {
  loadProviderClasses,
  registerAllProviders,
} from '../../../src/provisioning/register-providers.js';
import { EQUAL_ID_HOOK_TYPES } from '../../../src/deployment/type-change-guard.js';
import { SDK_PHYSICAL_ID_CLASSES as ROWS } from '../../../src/deployment/physical-id-classes.js';

const registry = new ProviderRegistry();
registerAllProviders(registry, await loadProviderClasses());
const registered = registry.getRegisteredTypes().slice().sort();

/**
 * go-to-k/cdkd#7689: a `name` verdict is checked, not trusted. #7233's
 * `AWS::Scheduler::Schedule` row read "name" although its `GroupName` scopes
 * the name and is not in the id; the schema's `createOnlyProperties` lists
 * only `Name`, so a create-only scan would not have caught it. What does:
 * the provider's own delete call has to send the property beside the name
 * to address the resource. So, per `name` row, the derivation takes every
 * `Delete*` / `Deregister*` command of the type that the provider's modules
 * import, reads that command's input members from the SDK model, and keeps
 * each one the type's schema declares as a writable property (other than a
 * single-property primary identifier). Every such property is a scope,
 * which fails the `name` verdict unless {@link NOT_A_SCOPE} records why it
 * is not one. The verdict holds on every route — forward or rollback,
 * create-first or delete-first — because the check is on what the id
 * carries, not on the route that compares it.
 */
const NOT_A_SCOPE: ReadonlyMap<string, Readonly<Record<string, string>>> = new Map<
  string,
  Readonly<Record<string, string>>
>([
  ['AWS::DocDB::DBCluster', { DBClusterIdentifier: 'the physical id itself (primary identifier is the read-only Id)' }],
  ['AWS::GameLift::GameServerGroup', {
    GameServerGroupName: 'the name the id (group ARN) carries',
    DeleteOption: 'a delete option, not an address',
  }],
  ['AWS::Glue::Connection', { CatalogId: 'defaults to the account id; a move to another account is out of scope (one account)' }],
  ['AWS::Glue::Database', { CatalogId: 'defaults to the account id; a move to another account is out of scope (one account)' }],
  ['AWS::SSM::Document', { VersionName: 'a version selector DeleteDocument takes; the provider deletes every version and never sends it' }],
  ['AWS::RDS::DBCluster', { DeleteAutomatedBackups: 'a delete option, not an address' }],
  ['AWS::RDS::DBInstance', { DeleteAutomatedBackups: 'a delete option, not an address' }],
  ['AWS::S3Vectors::VectorBucket', { VectorBucketName: 'the name the id (bucket ARN) carries' }],
]);

/**
 * A delete-input member that matches no writable template property is either
 * a delete option or account scope ({@link DELETE_OPTION}) or the id under the
 * SDK's spelling ({@link ID_SPELLING}). Anything else fails: a scope spelled
 * differently in the SDK than in the template must not pass unseen.
 */
const DELETE_OPTION: ReadonlyMap<string, string> = new Map([
  ['ForceDelete', 'delete option'],
  ['force', 'delete option'],
  ['AllowForceDelete', 'delete option'],
  ['EnforceConsumerDeletion', 'delete option'],
  ['SkipFinalSnapshot', 'delete option'],
  ['DeleteDBInstances', 'delete option (RDS DeleteDBCluster: remove member instances too)'],
  ['FinalDBSnapshotIdentifier', 'delete option (the final snapshot to write)'],
  ['FinalSnapshotIdentifier', 'delete option (the final snapshot to write)'],
  ['ExpectedBucketOwner', 'a guard on the caller account, one account'],
  ['AccountId', 'the caller account, one account'],
  ['registryId', 'the caller account registry, one account'],
  ['Qualifier', 'a version selector; the id names the unqualified function'],
  ['Force', 'delete option (SSM DeleteDocument)'],
  ['DocumentVersion', 'a version selector; the id names the whole document (SSM DeleteDocument)'],
]);
const ID_SPELLING: ReadonlyMap<string, readonly string[]> = new Map([
  ['AWS::Budgets::Budget', ['BudgetName']],
  ['AWS::CloudTrail::Trail', ['Name']],
  ['AWS::CloudWatch::Alarm', ['AlarmNames']],
  ['AWS::ECS::Cluster', ['cluster']],
  ['AWS::ElastiCache::CacheCluster', ['CacheClusterId']],
  ['AWS::Glue::Connection', ['ConnectionName']],
  ['AWS::Glue::Database', ['Name']],
  ['AWS::Glue::Job', ['JobName']],
  ['AWS::IAM::ManagedPolicy', ['PolicyArn']],
  ['AWS::Kinesis::Stream', ['StreamName', 'StreamARN', 'StreamId']],
  ['AWS::Lambda::MicrovmImage', ['imageIdentifier']],
  ['AWS::S3::Bucket', ['Bucket']],
  ['AWS::S3Express::DirectoryBucket', ['Bucket']],
  ['AWS::S3Tables::TableBucket', ['tableBucketARN']],
  ['AWS::S3Vectors::VectorBucket', ['vectorBucketArn']],
  ['AWS::SNS::Topic', ['TopicArn']],
  ['AWS::SQS::Queue', ['QueueUrl']],
  ['AWS::StepFunctions::StateMachine', ['stateMachineArn']],
]);

/** A `name` row whose type the provider deletes with no AWS delete call of its own. */
const NO_DELETE_CALL: ReadonlyMap<string, string> = new Map([
  ['AWS::CloudFormation::Stack', 'a cdkd-managed nested stack: its delete removes the child resources, no stack API call'],
]);

const REPO = join(import.meta.dirname, '../../..');
const PROVIDER_MODULE: ReadonlyMap<string, string> = (() => {
  const source = readFileSync(join(REPO, 'src/provisioning/provider-classes.ts'), 'utf8');
  const out = new Map<string, string>();
  for (const m of source.matchAll(/export\s*\{([^}]*)\}\s*from\s*'\.\/(providers\/[^']+)\.js'/g)) {
    for (const name of m[1]!.match(/\w+/g) ?? []) out.set(name, `src/provisioning/${m[2]}.ts`);
  }
  return out;
})();

/** The provider module and every module under `providers/` it reaches by relative import. */
function providerModules(entry: string): string[] {
  const seen = new Set<string>();
  const stack = [entry];
  while (stack.length > 0) {
    const file = stack.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    for (const m of readFileSync(join(REPO, file), 'utf8').matchAll(/from\s+'(\.[^']+)\.js'/g)) {
      const next = join(dirname(file), `${m[1]}.ts`);
      if (next.startsWith('src/provisioning/providers/') && existsSync(join(REPO, next))) {
        stack.push(next);
      }
    }
  }
  return [...seen];
}

interface DeleteCall {
  op: string;
  members: string[];
}

/** The type's delete calls the provider imports, with each one's SDK input members. */
async function deleteCallsOf(type: string): Promise<DeleteCall[]> {
  const entry = PROVIDER_MODULE.get(registry.getProvider(type).constructor.name);
  if (entry === undefined) throw new Error(`no provider module for ${type}`);
  const segment = type.split('::')[2]!;
  const found = new Map<string, string>();
  for (const file of providerModules(entry)) {
    const text = readFileSync(join(REPO, file), 'utf8');
    for (const m of text.matchAll(
      /import\s*(?:type\s*)?\{([^}]*)\}\s*from\s*'(@aws-sdk\/client-[\w-]+)'/g
    )) {
      for (const c of m[1]!.matchAll(/\b((?:Delete|Deregister)(\w+))Command\b/g)) {
        const object = c[2]!;
        // `DeleteAlarms` for `Alarm`, `DeleteCacheSubnetGroup` for `SubnetGroup`,
        // `DeletePolicy` for `ManagedPolicy`; never `DeleteRolePolicy` for `Role`.
        const singular = object.endsWith('s') ? object.slice(0, -1) : object;
        if ([object, singular].some((o) => segment.endsWith(o) || o.endsWith(segment))) {
          found.set(`${m[2]}:${c[1]}`, m[2]!);
        }
      }
    }
  }
  const calls: DeleteCall[] = [];
  for (const [key, pkg] of found) {
    const op = key.split(':')[1]!;
    const sdk = (await import(pkg)) as Record<string, unknown>;
    const schema = sdk[`${op}$`] as [number, string, string, unknown, () => unknown[]] | undefined;
    // [9, namespace, name, traits, () => input, () => output]; the input is
    // [3, namespace, name, traits, memberNames, memberSchemas, ...].
    if (!Array.isArray(schema) || schema[0] !== 9) throw new Error(`${pkg} exports no ${op}$`);
    const input = schema[4]();
    if (input[0] !== 3 || !Array.isArray(input[4])) throw new Error(`${pkg} ${op}: no input`);
    calls.push({ op: `${pkg}:${op}`, members: input[4] as string[] });
  }
  return calls;
}

interface Schema {
  properties: string[];
  readOnlyProperties: string[];
  primaryIdentifier: string[];
}
function schemaOf(type: string): Schema {
  const path = join(REPO, 'tests/fixtures/cfn-schemas', `${type.replaceAll('::', '-')}.json`);
  return JSON.parse(readFileSync(path, 'utf8')) as Schema;
}

/** Writable template properties a delete call of the type sends beside the name. */
async function scopesOf(
  type: string
): Promise<{ calls: DeleteCall[]; scopes: string[]; unmatched: string[] }> {
  const calls = await deleteCallsOf(type);
  const schema = schemaOf(type);
  const writable = new Map(
    schema.properties
      .filter((p) => !schema.readOnlyProperties.includes(p))
      .map((p) => [p.toLowerCase(), p] as const)
  );
  const name = schema.primaryIdentifier.length === 1 ? schema.primaryIdentifier[0] : undefined;
  const scopes = new Set<string>();
  const unmatched = new Set<string>();
  for (const call of calls) {
    for (const member of call.members) {
      const property = writable.get(member.toLowerCase());
      if (property === undefined) unmatched.add(member);
      else if (property !== name) scopes.add(property);
    }
  }
  return { calls, scopes: [...scopes].sort(), unmatched: [...unmatched].sort() };
}

describe('equal physical ids across a replacement: every SDK type classified (go-to-k/cdkd#7072)', () => {
  it('classifies every registered SDK type exactly once', () => {
    const types = ROWS.map(([type]) => type);
    expect(new Set(types).size).toBe(types.length);
    expect(types.slice().sort()).toEqual(registered);
    // A literal, so a dropped registration cannot pass as a smaller table.
    expect(registered.length).toBeGreaterThanOrEqual(149);
  });

  it('lets the hook decide exactly the types whose id can name two resources', () => {
    const hookRows = ROWS.filter(([, cls]) => cls === 'hook').map(([type]) => type).sort();
    expect(hookRows).toEqual([...EQUAL_ID_HOOK_TYPES].sort());
  });

  it('derives the scope each hook type is known for (a floor: the derivation must not go blind)', async () => {
    const derived: Record<string, string[]> = {};
    for (const type of [
      'AWS::Scheduler::Schedule',
      'AWS::ApiGateway::Stage',
      'AWS::ApiGatewayV2::Stage',
      'AWS::Glue::Table',
    ]) {
      derived[type] = (await scopesOf(type)).scopes;
    }
    expect(derived).toEqual({
      'AWS::Scheduler::Schedule': ['GroupName'],
      'AWS::ApiGateway::Stage': ['RestApiId', 'StageName'],
      'AWS::ApiGatewayV2::Stage': ['ApiId', 'StageName'],
      'AWS::Glue::Table': ['CatalogId', 'DatabaseName', 'Name'],
    });
  });

  it('gives no `name` row a scope outside its id that is not recorded (go-to-k/cdkd#7689)', async () => {
    const nameRows = ROWS.filter(([, cls]) => cls === 'name').map(([type]) => type);
    // A literal, so a reclassification cannot shrink the population unseen.
    expect(nameRows.length).toBeGreaterThanOrEqual(56);
    const unrecorded: string[] = [];
    const stale: string[] = [];
    const unknownMembers: string[] = [];
    const usedOptions = new Set<string>();
    for (const type of nameRows) {
      const { calls, scopes, unmatched } = await scopesOf(type);
      const spellings = ID_SPELLING.get(type) ?? [];
      for (const member of unmatched) {
        if (DELETE_OPTION.has(member)) usedOptions.add(member);
        else if (!spellings.includes(member)) unknownMembers.push(`${type} ${member}`);
      }
      for (const spelling of spellings) {
        if (!unmatched.includes(spelling)) stale.push(`${type} id spelling ${spelling}`);
      }
      if (NO_DELETE_CALL.has(type)) {
        expect({ type, calls: calls.map((c) => c.op) }).toEqual({ type, calls: [] });
        continue;
      }
      expect({ type, resolved: calls.length > 0 }).toEqual({ type, resolved: true });
      const recorded = NOT_A_SCOPE.get(type) ?? {};
      for (const scope of scopes) {
        if (recorded[scope] === undefined) unrecorded.push(`${type} ${scope}`);
      }
      for (const key of Object.keys(recorded)) {
        if (!scopes.includes(key)) stale.push(`${type} ${key}`);
      }
    }
    expect(unrecorded).toEqual([]);
    expect(unknownMembers).toEqual([]);
    expect(stale).toEqual([]);
    expect([...DELETE_OPTION.keys()].filter((m) => !usedOptions.has(m))).toEqual([]);
    for (const type of [...NOT_A_SCOPE.keys(), ...NO_DELETE_CALL.keys(), ...ID_SPELLING.keys()]) {
      expect({ type, row: nameRows.includes(type) }).toEqual({ type, row: true });
    }
  });
});
