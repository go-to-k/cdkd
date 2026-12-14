/**
 * go-to-k/cdkd#8283: drives a provider's `readCurrentState` against AWS
 * responses GENERATED from each SDK command's own output schema (every member
 * set), so a read can be compared with and without `afterOwnWrite` without a
 * hand-written mock per type. {@link RESPONSE_OVERRIDES} fills in what a reader
 * needs beyond "every member set": the physical id it parses, identities the
 * response must echo, attribute maps and enum values it gates on.
 */
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  recordOwnWriteRemoval,
  takeOwnWriteRemovals,
} from '../../../src/provisioning/own-write-removals.js';
import { recordTagWrite, takeTagWrite } from '../../../src/provisioning/tags-own-write-baseline.js';

const REPO = join(import.meta.dirname, '..', '..', '..');
const require = createRequire(join(REPO, 'package.json'));

/** Pagination members, left unset so every list call ends on its first page. */
const PAGE_MEMBERS = new Set([
  'NextToken',
  'nextToken',
  'Marker',
  'NextMarker',
  'nextMarker',
  'ContinuationToken',
  'NextContinuationToken',
  'PaginationToken',
  'NextPageToken',
  'position',
  'NextKeyMarker',
  'NextVersionIdMarker',
  'NextUploadIdMarker',
  'KeyMarker',
  'LastEvaluatedKey',
  'LastEvaluatedTableName',
  'LastEvaluatedStreamArn',
  'LastEvaluatedShardId',
  'NextRecordName',
  'IsTruncated',
  'Truncated',
]);

const MAX_DEPTH = 7;

type Thunk = () => unknown;
const deref = (schema: unknown): unknown =>
  typeof schema === 'function' ? (schema as Thunk)() : schema;

/** A value for a string member, shaped by its name. */
function stringFor(name: string): string {
  if (/arn$/i.test(name)) return 'arn:aws:svc:us-east-1:123456789012:thing/fence';
  if (/Policy|Document|Pattern|Definition|Json/i.test(name)) {
    return '{"Version":"2012-10-17","Statement":[]}';
  }
  return `fence-${name}`;
}

/** A value with every member set, for one schema (smithy's array encoding). */
export function generateFromSchema(schema: unknown, name = '', depth = 0): unknown {
  const s = deref(schema);
  if (typeof s === 'number') {
    if (s & 64) return depth > MAX_DEPTH ? [] : [generateFromSchema(s & ~64, name, depth + 1)];
    if (s & 128) {
      return depth > MAX_DEPTH ? {} : { fence: generateFromSchema(s & ~128, name, depth + 1) };
    }
    if (s === 1 || s === 17 || s === 19) return 1;
    if (s === 2) return true;
    if (s >= 4 && s <= 7) return new Date(0);
    if (s === 21 || s === 42) return new Uint8Array([1]);
    if (s === 15) return {};
    return stringFor(name);
  }
  if (!Array.isArray(s)) return undefined;
  // A member with traits: `[schema, traits]`.
  if (s.length === 2) return generateFromSchema(s[0], name, depth);
  const kind = s[0];
  if (kind === 3 || kind === -3) {
    if (depth > MAX_DEPTH) return {};
    const names = (s[4] ?? []) as string[];
    const members = (s[5] ?? []) as unknown[];
    const out: Record<string, unknown> = {};
    names.forEach((member, i) => {
      if (!PAGE_MEMBERS.has(member)) out[member] = generateFromSchema(members[i], member, depth + 1);
    });
    return out;
  }
  if (kind === 1) return depth > MAX_DEPTH ? [] : [generateFromSchema(s[4], name, depth + 1)];
  if (kind === 2) {
    return depth > MAX_DEPTH ? {} : { fence: generateFromSchema(s[5], name, depth + 1) };
  }
  if (kind === 0) return generateFromSchema(s[4], name, depth);
  return undefined;
}

/** A command as the SDK builds it: its name, input and operation schema. */
export interface SentCommand {
  constructor: { name: string };
  input: Record<string, unknown>;
  schema?: unknown[];
}

/** The generated response to `command`. */
export function generatedResponse(command: SentCommand): Record<string, unknown> {
  const output = command.schema?.[5];
  const value = output === undefined ? undefined : generateFromSchema(output);
  return (value ?? {}) as Record<string, unknown>;
}

/**
 * Replace `send` on every SDK client's base class (each smithy version the
 * installed `@aws-sdk/client-*` packages use) with `respond`; returns the undo.
 */
export function patchAllSdkClients(
  respond: (command: SentCommand) => Promise<unknown>
): () => void {
  const pkg = JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8')) as {
    dependencies?: Record<string, string>;
  };
  const restore: Array<() => void> = [];
  const seen = new Set<object>();
  for (const dep of Object.keys(pkg.dependencies ?? {})) {
    if (!dep.startsWith('@aws-sdk/client-')) continue;
    const mod = require(dep) as Record<string, unknown>;
    for (const [exported, value] of Object.entries(mod)) {
      if (!exported.endsWith('Client') || typeof value !== 'function') continue;
      let proto = (value as { prototype: object }).prototype as object | null;
      while (proto !== null && !Object.prototype.hasOwnProperty.call(proto, 'send')) {
        proto = Object.getPrototypeOf(proto) as object | null;
      }
      if (proto === null || seen.has(proto)) continue;
      seen.add(proto);
      const target = proto as { send: unknown };
      const original = target.send;
      target.send = function (command: SentCommand) {
        return respond(command);
      };
      restore.push(() => {
        target.send = original;
      });
    }
  }
  return () => restore.forEach((undo) => undo());
}

/** What a reader needs beyond the generated responses. */
export interface ReadScenario {
  /** The physical id the read is given (default `fence-id`). */
  physicalId?: string;
  /** The recorded properties: identity only, never the keys under test. */
  properties?: Record<string, unknown>;
  /** Per command name, a change to the generated response. */
  respond?: Readonly<
    Record<string, (generated: Record<string, unknown>, input: Record<string, unknown>) => unknown>
  >;  /**
   * Further scenarios read the same way, for keys one resource cannot hold at
   * once (a rule's one source); a key reached by any of them counts.
   */
  variants?: readonly ReadScenario[];
}

const POLICY =
  '{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Action":"*","Resource":"*"}]}';
const ARN = 'arn:aws:svc:us-east-1:123456789012:thing/fence';
const QUEUE_URL = 'https://sqs.us-east-1.amazonaws.com/123456789012/fence';

/** `generated[listKey]` with `change` applied to each entry. */
function withEach(
  generated: Record<string, unknown>,
  listKey: string,
  change: (entry: Record<string, unknown>) => Record<string, unknown>
): Record<string, unknown> {
  const list = generated[listKey];
  return {
    ...generated,
    [listKey]: Array.isArray(list) ? list.map((e) => change(e as Record<string, unknown>)) : list,
  };
}

/** A DynamoDB table with every optional feature on (status members the reader gates on). */
const DYNAMODB_ENABLED: ReadScenario['respond'] = {
  DescribeTableCommand: (g) => {
    const table = (g['Table'] ?? {}) as Record<string, unknown>;
    return {
      Table: {
        ...table,
        TableStatus: 'ACTIVE',
        SSEDescription: { Status: 'ENABLED', SSEType: 'KMS', KMSMasterKeyArn: ARN },
      },
    };
  },
  DescribeTimeToLiveCommand: () => ({
    TimeToLiveDescription: { TimeToLiveStatus: 'ENABLED', AttributeName: 'ttl' },
  }),
  DescribeKinesisStreamingDestinationCommand: (g) => ({
    ...g,
    KinesisDataStreamDestinations: [{ StreamArn: ARN, DestinationStatus: 'ACTIVE' }],
  }),
  DescribeContributorInsightsCommand: (g) => ({ ...g, ContributorInsightsStatus: 'ENABLED' }),
};

/** Per resource type, what its reader needs (see {@link ReadScenario}). */
export const RESPONSE_OVERRIDES: Readonly<Record<string, ReadScenario>> = {
  // Physical ids the reader parses, set to what the generated response echoes.
  'AWS::EC2::EIP': { physicalId: 'fence-PublicIp|fence-AllocationId' },
  'AWS::EC2::SecurityGroupIngress': {
    physicalId: 'fence-GroupId|fence-IpProtocol|1|1',
    // A rule has one source: each variant leaves one source list. One more
    // with a record, which the plain read matches by rule id first.
    variants: [
      {
        properties: {
          GroupId: 'fence-GroupId',
          IpProtocol: 'fence-IpProtocol',
          FromPort: 1,
          ToPort: 1,
          CidrIp: 'fence-CidrIp',
          Description: 'fence-Description',
        },
      },
      ...(['Ipv6Ranges', 'PrefixListIds', 'UserIdGroupPairs'] as const).map((only) => ({
      respond: {
        DescribeSecurityGroupsCommand: (g: Record<string, unknown>) =>
          withEach(g, 'SecurityGroups', (sg) => ({
            ...sg,
            IpPermissions: ((sg['IpPermissions'] ?? []) as Record<string, unknown>[]).map((p) => ({
              ...p,
              IpRanges: [],
              Ipv6Ranges: [],
              PrefixListIds: [],
              UserIdGroupPairs: [],
              [only]: p[only],
            })),
          })),
      },
    })),
    ],
  },
  'AWS::IAM::AccessKey': { physicalId: 'fence-AccessKeyId' },
  'AWS::Logs::LogGroup': { physicalId: 'fence-logGroupName' },
  'AWS::SNS::Subscription': {
    physicalId: ARN,
    respond: {
      GetSubscriptionAttributesCommand: () => ({
        Attributes: {
          TopicArn: ARN,
          Protocol: 'sqs',
          Endpoint: ARN,
          RawMessageDelivery: 'true',
          FilterPolicy: '{"a":["b"]}',
          FilterPolicyScope: 'MessageAttributes',
          DeliveryPolicy: '{"healthyRetryPolicy":{"numRetries":3}}',
          RedrivePolicy: `{"deadLetterTargetArn":"${ARN}"}`,
          ReplayPolicy: '{"PointType":"Timestamp","StartingPoint":"2026-01-01T00:00:00Z"}',
          SubscriptionRoleArn: ARN,
        },
      }),
    },
  },
  'AWS::CloudWatch::AnomalyDetector': {
    properties: {
      SingleMetricAnomalyDetector: {
        Namespace: 'fence-Namespace',
        MetricName: 'fence-MetricName',
        Stat: 'fence-Stat',
        Dimensions: [{ Name: 'fence-Name', Value: 'fence-Value' }],
        AccountId: 'fence-AccountId',
      },
    },
  },
  'AWS::KMS::Key': {
    respond: {
      DescribeKeyCommand: (g) => ({
        KeyMetadata: {
          ...(g['KeyMetadata'] as object),
          KeySpec: 'SYMMETRIC_DEFAULT',
          KeyManager: 'CUSTOMER',
          KeyState: 'Enabled',
          Origin: 'AWS_KMS',
        },
      }),
    },
  },
  'AWS::EC2::Subnet': {
    respond: {
      DescribeSubnetsCommand: (g) => withEach(g, 'Subnets', (subnet) => ({
        ...subnet,
        Ipv6CidrBlockAssociationSet: [
          { Ipv6CidrBlock: '2600:1f18::/64', Ipv6CidrBlockState: { State: 'associated' } },
        ],
      })),
    },
  },
  // With a template too: the own-write settles (tags, resource policy,
  // replicas) run only for a recorded bag that declares something.
  // The tag settle runs only for a recorded bag that declares something.
  'AWS::SecretsManager::Secret': { variants: [{ properties: { Name: 'fence-id' } }] },
  'AWS::DynamoDB::Table': {
    respond: DYNAMODB_ENABLED,
    variants: [{ properties: { TableName: 'fence-id' } }],
  },
  'AWS::DynamoDB::GlobalTable': {
    respond: DYNAMODB_ENABLED,
    variants: [
      {
        properties: { TableName: 'fence-id', Replicas: [{ Region: 'us-east-1' }] },
        // The local replica, so its tag note is keyed by the table ARN.
        respond: {
          ...DYNAMODB_ENABLED,
          DescribeTableCommand: (g, input) => {
            const base = DYNAMODB_ENABLED!['DescribeTableCommand']!(g, input) as {
              Table: Record<string, unknown>;
            };
            const replicas = (base.Table['Replicas'] ?? []) as Record<string, unknown>[];
            return {
              Table: {
                ...base.Table,
                Replicas: replicas.map((r) => ({ ...r, RegionName: 'us-east-1' })),
              },
            };
          },
        },
      },
    ],
  },
  'AWS::IAM::Policy': {
    properties: { PolicyName: 'fence', PolicyDocument: JSON.parse(POLICY), Roles: ['fence-role'] },
    respond: { GetRolePolicyCommand: (g) => ({ ...g, PolicyDocument: encodeURIComponent(POLICY) }) },
  },
  'AWS::Lambda::Permission': {
    properties: { FunctionName: 'fence-fn' },
    respond: {
      GetPolicyCommand: () => ({
        Policy: JSON.stringify({
          Statement: [
            {
              Sid: 'fence-id',
              Action: 'lambda:InvokeFunction',
              Principal: { Service: 's3.amazonaws.com' },
              Condition: {
                ArnLike: { 'AWS:SourceArn': ARN },
                StringEquals: {
                  'AWS:SourceAccount': '123456789012',
                  'aws:PrincipalOrgID': 'o-fence',
                  'lambda:EventSourceToken': 'fence',
                  'lambda:FunctionUrlAuthType': 'NONE',
                },
                Bool: { 'lambda:InvokedViaFunctionUrl': 'true' },
              },
            },
          ],
        }),
      }),
    },
  },
  'AWS::SNS::TopicPolicy': {
    physicalId: ARN,
    properties: { Topics: [ARN], PolicyDocument: JSON.parse(POLICY) },
    respond: { GetTopicAttributesCommand: () => ({ Attributes: { Policy: POLICY, TopicArn: ARN } }) },
  },
  'AWS::SQS::QueuePolicy': {
    physicalId: QUEUE_URL,
    properties: { Queues: [QUEUE_URL], PolicyDocument: JSON.parse(POLICY) },
    respond: { GetQueueAttributesCommand: () => ({ Attributes: { Policy: POLICY } }) },
  },
};


/** The keys one read reported, or why it reported none. */
type ReadOutcome = { keys: ReadonlySet<string> } | { none: string };

/** One type's outcome: declared keys the plain read reached, and those the own-write read dropped. */
export interface TypeOutcome {
  type: string;
  reached: string[];
  unreached: string[];
  dropped: string[];
  plain: string;
  /** Scenarios whose plain read reached no declared key. */
  idleScenarios: number;
}

interface ReadingProvider {
  getDriftReadbackKeys?: (type: string) => readonly string[];
  readCurrentState?: (
    physicalId: string,
    logicalId: string,
    type: string,
    properties: Record<string, unknown>,
    context: Record<string, unknown>
  ) => Promise<unknown>;
}

/**
 * Read `type` three times against the same generated AWS (plain, with
 * `afterOwnWrite`, and with `afterOwnWrite` after seeding own-write notes), and compare the declared readback keys each reports.
 * Waits are skipped: every `setTimeout` fires at once while the reads run.
 */
export async function compareOwnWriteRead(
  provider: ReadingProvider,
  type: string
): Promise<TypeOutcome> {
  const declared = [...(provider.getDriftReadbackKeys?.(type) ?? [])].sort();
  const base = RESPONSE_OVERRIDES[type] ?? {};
  const outcomes: TypeOutcome[] = [];
  for (const scenario of [base, ...(base.variants ?? []).map((v) => ({ ...base, ...v }))]) {
    outcomes.push(await compareScenario(provider, type, declared, scenario));
  }
  const reached = declared.filter((key) => outcomes.some((o) => o.reached.includes(key)));
  return {
    type,
    reached,
    unreached: declared.filter((key) => !reached.includes(key)),
    dropped: [...new Set(outcomes.flatMap((o) => o.dropped))].sort(),
    plain: outcomes[0]!.plain,
    idleScenarios: outcomes.filter((o) => o.reached.length === 0).length,
  };
}

async function compareScenario(
  provider: ReadingProvider,
  type: string,
  declared: readonly string[],
  scenario: ReadScenario
): Promise<TypeOutcome> {
  const undo = patchAllSdkClients(async (command) => {
    const generated = generatedResponse(command);
    const change = scenario.respond?.[command.constructor.name];
    return change === undefined ? generated : (change(generated, command.input) ?? generated);
  });
  const realSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = ((fn: (...a: unknown[]) => void, _ms?: number, ...args: unknown[]) =>
    realSetTimeout(fn, 0, ...args)) as typeof setTimeout;
  const read = async (context: Record<string, unknown>): Promise<ReadOutcome> => {
    try {
      const result = await provider.readCurrentState!(
        scenario.physicalId ?? 'fence-id',
        'Fence',
        type,
        { ...(scenario.properties ?? {}) },
        context
      );
      // A key holding `undefined` is not persisted, so it counts as absent.
      return typeof result === 'object' && result !== null
        ? {
            keys: new Set(
              Object.entries(result)
                .filter(([, value]) => value !== undefined)
                .map(([key]) => key)
            ),
          }
        : { none: String(result) };
    } catch (err) {
      return { none: `threw ${(err as Error)?.name}: ${(err as Error)?.message?.slice(0, 120)}` };
    }
  };
  try {
    const plain = await read({});
    const own = await read({ afterOwnWrite: true });
    // The same capture once the write left notes: a removal (an identity the
    // read does not show) and a tag write, under every id a reader keys them by.
    const physicalId = scenario.physicalId ?? 'fence-id';
    const ids = [...new Set([physicalId, ...physicalId.split('|'), ARN])];
    for (const id of ids) {
      for (const key of declared) recordOwnWriteRemoval(type, id, key, 'fence-removed');
      recordTagWrite(type, id, [['fence-written', 'v']], ['fence-untagged']);
    }
    let noted: ReadOutcome;
    try {
      noted = await read({ afterOwnWrite: true });
    } finally {
      for (const id of ids) {
        takeOwnWriteRemovals(type, id);
        takeTagWrite(type, id);
      }
    }
    const keysOf = (outcome: ReadOutcome): ReadonlySet<string> =>
      'keys' in outcome ? outcome.keys : new Set<string>();
    const plainKeys = keysOf(plain);
    return {
      type,
      reached: declared.filter((key) => plainKeys.has(key)),
      unreached: declared.filter((key) => !plainKeys.has(key)),
      dropped: declared.filter(
        (key) => plainKeys.has(key) && (!keysOf(own).has(key) || !keysOf(noted).has(key))
      ),
      plain: 'keys' in plain ? 'read' : plain.none,
      idleScenarios: declared.some((key) => plainKeys.has(key)) ? 0 : 1,
    };
  } finally {
    globalThis.setTimeout = realSetTimeout;
    undo();
  }
}
