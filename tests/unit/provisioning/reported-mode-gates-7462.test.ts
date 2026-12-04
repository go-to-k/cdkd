/**
 * go-to-k/cdkd#7462 (class of go-to-k/cdkd#6696): a readback member gated on a
 * mode AWS reports is skipped ONLY when AWS reports the mode that excludes it.
 * DynamoDB omits `BillingModeSummary` for a table created PROVISIONED, and a
 * gate written as "read under PROVISIONED" skipped every capacity member, so
 * `cdkd drift` never compared them.
 *
 * Generated over each gate's input space: the discriminator ABSENT, every
 * value the SDK's enum names, and a value no SDK names yet. Each provider is
 * driven through its own `readCurrentState`, and every gated member must be
 * read unless the value is the excluding one.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { BillingMode } from '@aws-sdk/client-dynamodb';
import { StreamMode } from '@aws-sdk/client-kinesis';

const { mockDynamoSend, mockAutoScalingSend, mockKinesisSend } = vi.hoisted(() => ({
  mockDynamoSend: vi.fn(),
  mockAutoScalingSend: vi.fn(),
  mockKinesisSend: vi.fn(),
}));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    dynamoDB: {
      send: (command: unknown) => mockDynamoSend(command),
      config: { region: () => Promise.resolve('us-east-1') },
    },
  }),
}));
vi.mock('@aws-sdk/client-application-auto-scaling', async () => {
  const actual = await vi.importActual<
    typeof import('@aws-sdk/client-application-auto-scaling')
  >('@aws-sdk/client-application-auto-scaling');
  return {
    ...actual,
    ApplicationAutoScalingClient: vi.fn(() => ({ send: mockAutoScalingSend })),
  };
});
vi.mock('@aws-sdk/client-kinesis', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-kinesis')>();
  return {
    ...actual,
    KinesisClient: vi.fn(() => ({
      send: mockKinesisSend,
      config: { region: () => Promise.resolve('us-east-1') },
    })),
  };
});
vi.mock('../../../src/utils/logger.js', () => {
  const child = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn((): unknown => child),
  };
  return { getLogger: () => ({ ...child, child: () => child }) };
});

import { DynamoDBGlobalTableProvider } from '../../../src/provisioning/providers/dynamodb-globaltable-provider.js';
import { KinesisStreamProvider } from '../../../src/provisioning/providers/kinesis-provider.js';

/** absent, every SDK enum value, and one no SDK names yet. */
function inputSpace(sdkEnum: Record<string, string>): Array<string | undefined> {
  return [undefined, ...Object.values(sdkEnum), 'A_MODE_NO_SDK_NAMES_YET'];
}

interface Gate {
  type: string;
  excluding: string;
  values: Array<string | undefined>;
  /** The gated members `readCurrentState` returns for a reported `mode`. */
  read: (mode: string | undefined) => Promise<Record<string, unknown>>;
}

const replicaOf = (bag: Record<string, unknown>): Record<string, unknown> =>
  (bag['Replicas'] as Array<Record<string, unknown>>)[0]!;
const gsiOf = (list: unknown): Record<string, unknown> | undefined =>
  (list as Array<Record<string, unknown>> | undefined)?.[0];

const GATES: Gate[] = [
  {
    type: 'AWS::DynamoDB::GlobalTable',
    excluding: 'PAY_PER_REQUEST',
    values: inputSpace(BillingMode),
    read: async (mode) => {
      mockDynamoSend.mockImplementation(async (cmd: { constructor: { name: string } }) => {
        if (cmd.constructor.name === 'DescribeTableCommand') {
          return {
            Table: {
              TableName: 't',
              TableArn: 'arn:aws:dynamodb:us-east-1:123456789012:table/t',
              TableStatus: 'ACTIVE',
              ...(mode === undefined ? {} : { BillingModeSummary: { BillingMode: mode } }),
              ProvisionedThroughput: { ReadCapacityUnits: 3, WriteCapacityUnits: 4 },
              GlobalSecondaryIndexes: [
                {
                  IndexName: 'byG',
                  ProvisionedThroughput: { ReadCapacityUnits: 5, WriteCapacityUnits: 6 },
                },
              ],
            },
          };
        }
        if (cmd.constructor.name === 'DescribeTimeToLiveCommand') {
          return { TimeToLiveDescription: { TimeToLiveStatus: 'DISABLED' } };
        }
        return {};
      });
      mockAutoScalingSend.mockResolvedValue({ ScalableTargets: [], ScalingPolicies: [] });
      const bag = (await new DynamoDBGlobalTableProvider().readCurrentState(
        't',
        'T',
        'AWS::DynamoDB::GlobalTable'
      )) as Record<string, unknown>;
      return {
        WriteProvisionedThroughputSettings: (
          bag['WriteProvisionedThroughputSettings'] as Record<string, unknown>
        )['WriteCapacityUnits'],
        'GlobalSecondaryIndexes[].WriteProvisionedThroughputSettings':
          gsiOf(bag['GlobalSecondaryIndexes'])?.['WriteProvisionedThroughputSettings'],
        'Replicas[].ReadProvisionedThroughputSettings':
          replicaOf(bag)['ReadProvisionedThroughputSettings'],
        'Replicas[].GlobalSecondaryIndexes[].ReadProvisionedThroughputSettings': gsiOf(
          replicaOf(bag)['GlobalSecondaryIndexes']
        )?.['ReadProvisionedThroughputSettings'],
      };
    },
  },
  {
    type: 'AWS::Kinesis::Stream',
    excluding: 'ON_DEMAND',
    values: inputSpace(StreamMode),
    read: async (mode) => {
      const modeDetails = mode === undefined ? {} : { StreamModeDetails: { StreamMode: mode } };
      mockKinesisSend.mockImplementation(async (cmd: { constructor: { name: string } }) => {
        switch (cmd.constructor.name) {
          case 'DescribeStreamCommand':
            return {
              StreamDescription: {
                StreamName: 's',
                StreamStatus: 'ACTIVE',
                RetentionPeriodHours: 24,
                HasMoreShards: false,
                Shards: [
                  { ShardId: 'a', SequenceNumberRange: { StartingSequenceNumber: '1' } },
                  { ShardId: 'b', SequenceNumberRange: { StartingSequenceNumber: '2' } },
                ],
                ...modeDetails,
              },
            };
          case 'DescribeStreamSummaryCommand':
            return { StreamDescriptionSummary: { OpenShardCount: 2, ...modeDetails } };
          default:
            return {};
        }
      });
      const bag = (await new KinesisStreamProvider().readCurrentState(
        's',
        'S',
        'AWS::Kinesis::Stream'
      )) as Record<string, unknown>;
      return { ShardCount: bag['ShardCount'] };
    },
  },
];

describe('a reported-mode gate skips a member only under the excluding mode (go-to-k/cdkd#7462)', () => {
  beforeEach(() => {
    mockDynamoSend.mockReset();
    mockAutoScalingSend.mockReset();
    mockKinesisSend.mockReset();
  });

  for (const gate of GATES) {
    for (const mode of gate.values) {
      // Spelled out rather than taken from `readUnlessReported`: only the
      // excluding mode skips.
      const reads = mode !== gate.excluding;
      it(`${gate.type}: mode ${mode ?? '(absent)'} ${reads ? 'reads' : 'skips'} every gated member`, async () => {
        const members = await gate.read(mode);
        expect(Object.keys(members).length).toBeGreaterThan(0);
        for (const [member, value] of Object.entries(members)) {
          expect({ member, read: value !== undefined }).toEqual({ member, read: reads });
        }
      });
    }
  }
});

/**
 * The population, from source (go-to-k/cdkd#7471 review, widened by
 * go-to-k/cdkd#7689): every SDK response member a read path compares with a
 * string literal, where "SDK response member" is every member the SDK MODEL
 * types with one of its service's enums (`BillingMode`, `TableStatus`,
 * `KeySpec`, `PackageType`, ...), not a name suffix. The enums come from the
 * `dist-types/models` of each `@aws-sdk/client-*` package the file's directory
 * imports. A read path is a file under `providers/**` or `cloud-control/**`
 * whose path says `read` or that defines `readCurrentState` /
 * `readUnsettled`, plus every `src/provisioning/*.ts` module such a file
 * imports. The Cloud Control read path (`cloud-control/read.ts`) is scanned
 * too: it passes the resource model through whole and compares no
 * discriminator, which the floor below pins.
 *
 * Each match is an optional or plain access to such a member, or a variable
 * bound to one, compared with a literal or `switch`ed on. A comparison that
 * decides whether a member is read is a gate written by hand: it goes through
 * `readUnlessReported`, or is listed in {@link ALLOWED} with the reason it
 * cannot skip a member AWS holds. A comparison with `undefined` is a presence
 * test, not a gate.
 */
const PROVISIONING = join(import.meta.dirname, '../../../src/provisioning');
const NODE_MODULES = join(import.meta.dirname, '../../../node_modules');

/** A lifecycle status: the object exists, is gone, or is in motion; no member is gated. */
const STATUS = 'a lifecycle status (existence, deletion or a transition in motion), not a mode that selects members';
/** Picks which list entry is the live one; every member of that entry is read. */
const LIVE_ENTRY = 'picks the live entry of a list (a transient or removed entry is skipped); that entry is read whole';
/** `readUnsettled`: names the members AWS is still applying, gates no read. */
const IN_MOTION = 'readUnsettled: names the members AWS is still applying, gates no read';
const ALLOWED: ReadonlyMap<string, string> = new Map<string, string>([
  ['providers/appsync/read-children.ts:kind === \'PIPELINE\'', 'resolver kind, absent read as UNIT (AppSync\'s default): UNIT reads DataSourceName, PIPELINE reads PipelineConfig; both arms read'],
  ['providers/asg/read-state.ts:t.Type === \'elbv2\'', 'drops traffic sources already read as TargetGroupARNs / LoadBalancerNames (dedup), not a member skip'],
  ['providers/asg/read-state.ts:t.Type === \'elb\'', 'drops traffic sources already read as TargetGroupARNs / LoadBalancerNames (dedup), not a member skip'],
  ['providers/budgets-budget/read-state.ts:notification.ThresholdType !== \'PERCENTAGE\'', 'elides the CFn default PERCENTAGE; any other value, or one no SDK names, is read'],
  ['providers/dynamodb-globaltable/read-support.ts:d.DestinationStatus === \'ACTIVE\'', LIVE_ENTRY],
  ['providers/dynamodb-globaltable/read-support.ts:d.DestinationStatus === \'ENABLING\'', LIVE_ENTRY],
  ['providers/dynamodb-globaltable/read-support.ts:p.PolicyType === \'TargetTrackingScaling\'', 'CFn models only target-tracking scaling for a global table; a step-scaling policy has no CFn member to read'],
  ['providers/dynamodb-globaltable/read.ts:table.SSEDescription?.Status === \'ENABLED\'', 'SSE status: absent or DISABLED is the AWS-owned-key default, which CFn spells as no SSESpecification; ENABLING / UPDATING are transitions'],
  ['providers/dynamodb-globaltable/read.ts:table.WarmThroughput.Status === \'UPDATING\'', 'chooses which value is read (the declared one while rising), never whether'],
  ['providers/dynamodb-globaltable/read.ts:ttlStatus === \'ENABLED\'', 'TTL status: DISABLED has no attribute name to read; ENABLING / DISABLING are transitions'],
  ['providers/dynamodb-globaltable/read.ts:ttlStatus === \'DISABLED\'', 'TTL status: DISABLED has no attribute name to read; ENABLING / DISABLING are transitions'],
  ['providers/dynamodb-table/drift.ts:table?.TableStatus === \'CREATING\'', IN_MOTION],
  ['providers/dynamodb-table/drift.ts:table?.TableStatus === \'UPDATING\'', IN_MOTION],
  ['providers/dynamodb-table/drift.ts:table?.TableStatus === \'DELETING\'', IN_MOTION],
  ['providers/dynamodb-table/drift.ts:index.IndexStatus === \'CREATING\'', IN_MOTION],
  ['providers/dynamodb-table/drift.ts:index.IndexStatus === \'UPDATING\'', IN_MOTION],
  ['providers/dynamodb-table/drift.ts:index.IndexStatus === \'DELETING\'', IN_MOTION],
  ['providers/dynamodb-table/drift.ts:d.DestinationStatus === \'ENABLING\'', IN_MOTION],
  ['providers/dynamodb-table/drift.ts:d.DestinationStatus === \'DISABLING\'', IN_MOTION],
  ['providers/dynamodb-table/drift.ts:d.DestinationStatus === \'UPDATING\'', IN_MOTION],
  ['providers/dynamodb-table/drift.ts:sse === \'ENABLING\'', IN_MOTION],
  ['providers/dynamodb-table/drift.ts:sse === \'DISABLING\'', IN_MOTION],
  ['providers/dynamodb-table/drift.ts:sse === \'UPDATING\'', IN_MOTION],
  ['providers/dynamodb-table/read-current-state.ts:table.SSEDescription?.Status === \'ENABLED\'', 'SSE status: absent or DISABLED is the AWS-owned-key default, which CFn spells as no SSESpecification; ENABLING / UPDATING are transitions'],
  ['providers/dynamodb-table/read-current-state.ts:pitrStatus === \'ENABLED\'', 'PITR status: the period exists only while enabled; the status itself is always read'],
  ['providers/dynamodb-table/read-current-state.ts:ttlDesc?.TimeToLiveStatus === \'ENABLED\'', 'TTL status: DISABLED has no attribute name to read; ENABLING / DISABLING are transitions'],
  ['providers/dynamodb-table/read-current-state.ts:d.DestinationStatus === \'ACTIVE\'', LIVE_ENTRY],
  ['providers/dynamodb-table/read-current-state.ts:d.DestinationStatus === \'ENABLING\'', LIVE_ENTRY],
  ['providers/dynamodb-table/read-current-state.ts:d.DestinationStatus === \'UPDATING\'', LIVE_ENTRY],
  ['providers/ec2/drift.ts:state === \'associating\'', IN_MOTION],
  ['providers/ec2/drift.ts:state === \'disassociating\'', IN_MOTION],
  ['providers/ec2/drift.ts:state === \'failing\'', IN_MOTION],
  ['providers/ec2/read-instance-state.ts:instance.State?.Name === \'terminated\'', STATUS],
  ['providers/ec2/read-instance-state.ts:instance.State?.Name === \'shutting-down\'', STATUS],
  ['providers/ec2/read-instance-state.ts:instance.State?.Name === \'pending\'', 'a --no-wait capture of a pending instance falls back to the association list; the profile is read either way'],
  ['providers/ec2/read-instance-state.ts:monitoringState === \'enabled\'', 'projects the state onto the CFn boolean, always emitted'],
  ['providers/ec2/read-instance-state.ts:monitoringState === \'pending\'', 'projects the state onto the CFn boolean, always emitted'],
  ['providers/ec2/read-instance-state.ts:a.State === \'associated\'', LIVE_ENTRY],
  ['providers/ec2/read-instance-state.ts:a.State === \'associating\'', LIVE_ENTRY],
  ['providers/ec2/read-network-state.ts:g.State !== \'deleted\'', STATUS],
  ['providers/ec2/read-network-state.ts:g.State !== \'deleting\'', STATUS],
  ['providers/ec2/read-network-state.ts:gw.AvailabilityMode === \'regional\'', 'a regional gateway reports its addresses per zone (#7356 class): the zonal arm reads them top-level, the regional arm per zone'],
  ['providers/ec2/read-network-state.ts:gw.AutoProvisionZones === \'disabled\'', 'a regional gateway reports its addresses per zone (#7356 class): the zonal arm reads them top-level, the regional arm per zone'],
  ['providers/ec2/read-state.ts:association.Ipv6CidrBlockState?.State === \'associated\'', LIVE_ENTRY],
  ['providers/ec2/read-state.ts:vgw.State === \'deleted\'', STATUS],
  ['providers/ec2/read-state.ts:a.State === \'attached\'', LIVE_ENTRY],
  ['providers/ec2/read-state.ts:a.State === \'attaching\'', LIVE_ENTRY],
  ['providers/ec2/read-state.ts:r.Origin !== \'EnableVgwRoutePropagation\'', 'skips routes no AWS::EC2::Route created (propagated, local); the matching route is read whole'],
  ['providers/ec2/read-state.ts:r.Origin !== \'CreateRouteTable\'', 'skips routes no AWS::EC2::Route created (propagated, local); the matching route is read whole'],
  ['providers/ecr/read-state.ts:encType === \'KMS\'', 'KmsKey read only under KMS: a KMS_DSSE repository also carries a key that is not read, a known defect (go-to-k/cdkd#7689 PR body)'],
  ['providers/ecs/read-state.ts:c.status === \'INACTIVE\'', STATUS],
  ['providers/ecs/read-state.ts:s.status === \'INACTIVE\'', STATUS],
  ['providers/ecs/read-state.ts:s.launchType === \'EC2\'', 'the other arm still reads a non-empty strategy (absent launchType under a capacity provider strategy included); only an empty one is not emitted'],
  ['providers/ecs/read-state.ts:s.launchType === \'EXTERNAL\'', 'the other arm still reads a non-empty strategy (absent launchType under a capacity provider strategy included); only an empty one is not emitted'],
  ['providers/elbv2/read-state.ts:lb.Type !== \'gateway\'', 'chooses whether an attribute read error is thrown, not whether a member is read'],
  ['providers/elbv2/read-state.ts:desc.TargetHealth?.State === \'draining\'', 'a draining target is being removed (documented above the read); every other target is read'],
  ['providers/emr-cluster/read-state.ts:cluster.InstanceCollectionType === \'INSTANCE_FLEET\'', 'selects fleets or groups, the two mutually exclusive members; absent reads groups, EMR\'s default'],
  ['providers/emr-cluster/read-state.ts:switch (g.InstanceGroupType)', 'files each group under MASTER / CORE / TASK, every value the SDK names'],
  ['providers/emr-cluster/read-state.ts:switch (f.InstanceFleetType)', 'files each fleet under MASTER / CORE / TASK, every value the SDK names'],
  ['providers/emr-instance-fleet-config/read-state.ts:fleet.Status?.State === \'TERMINATED\'', STATUS],
  ['providers/emr-instance-group-config/read-state.ts:state === \'TERMINATED\'', STATUS],
  ['providers/emr-instance-group-config/read-state.ts:state === \'ENDED\'', STATUS],
  ['providers/firehose/read-state.ts:status === \'ENABLING\'', IN_MOTION],
  ['providers/firehose/read-state.ts:status === \'DISABLING\'', IN_MOTION],
  ['providers/fsx-filesystem/read-state.ts:alias.Lifecycle !== \'CREATE_FAILED\'', LIVE_ENTRY],
  ['providers/fsx-filesystem/read-state.ts:alias.Lifecycle !== \'DELETING\'', LIVE_ENTRY],
  ['providers/kinesis/read-state.ts:status !== \'UPDATING\'', IN_MOTION],
  ['providers/kinesis/read-state.ts:status !== \'CREATING\'', IN_MOTION],
  ['providers/kms/read-state.ts:md.KeySpec === \'SYMMETRIC_DEFAULT\'', 'paired with `KeySpec === undefined`: absent reads rotation, only a reported asymmetric / HMAC spec skips it'],
  ['providers/lambda-function/read-state.ts:cfg?.State !== \'Pending\'', IN_MOTION],
  ['providers/lambda-function/read-state.ts:cfg?.LastUpdateStatus !== \'InProgress\'', IN_MOTION],
  ['providers/lambda-function/read-state.ts:cfg.PackageType !== \'Image\'', 'the excluding form: only a reported Image skips the Zip-only members; absent reads them'],
  ['providers/logs-loggroup/read-state.ts:found.logGroupClass !== \'STANDARD\'', 'chooses whether a Standard-only refusal is tolerated, not whether a member is read'],
  ['providers/logs-loggroup/read-state.ts:p.source !== \'ACCOUNT\'', 'drops account-level index policies, which no log group template declares'],
  ['providers/rds/read-state.ts:m.Status === \'in-sync\'', 'picks the current option group membership, falling back to the first; the name is read either way'],
  ['providers/rds/read-state.ts:m.Status === \'pending-apply\'', 'picks the current option group membership, falling back to the first; the name is read either way'],
  ['providers/rds/read-state.ts:cluster.LocalWriteForwardingStatus === \'requested\'', 'projects the status onto the CFn boolean, read whenever AWS reports it'],
  ['providers/rds/read-state.ts:cluster.LocalWriteForwardingStatus === \'enabled\'', 'projects the status onto the CFn boolean, read whenever AWS reports it'],
  ['providers/stepfunctions/read-state.ts:resp.status === \'DELETING\'', STATUS],
  ['dynamodb-vector-indexes.ts:l.IndexStatus !== \'DELETING\'', 'write-path planning of vector index operations, not a readback'],
  ['dynamodb-vector-indexes.ts:l.IndexStatus === \'DELETING\'', 'write-path planning of vector index operations, not a readback'],
  ['dynamodb-vector-indexes.ts:d.IndexStatus === \'ACTIVE\'', 'a settle check, not a readback'],
]);

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return name.endsWith('.ts') ? [path] : [];
  });
}

const enumMemberCache = new Map<string, ReadonlySet<string>>();
/** Every member the package's SDK model types with one of the package's enums. */
function enumMembers(pkg: string): ReadonlySet<string> {
  const cached = enumMemberCache.get(pkg);
  if (cached !== undefined) return cached;
  const models = join(NODE_MODULES, pkg, 'dist-types/models');
  const files = readdirSync(models)
    .filter((f) => f.endsWith('.d.ts'))
    .map((f) => readFileSync(join(models, f), 'utf8'));
  const enums = new Set(
    files.flatMap((text) =>
      [...text.matchAll(/export type (\w+) = \(typeof \1\)\[keyof typeof \1\];/g)].map((m) => m[1]!)
    )
  );
  const members = new Set<string>();
  for (const text of files) {
    for (const m of text.matchAll(/^\s+(\w+)\??:\s*(\w+)(?:\s*\|\s*undefined)?;/gm)) {
      if (enums.has(m[2]!)) members.add(m[1]!);
    }
  }
  enumMemberCache.set(pkg, members);
  return members;
}

const SDK_IMPORT = /from\s+'(@aws-sdk\/client-[\w-]+)'/g;
const esc = (x: string): string => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

interface Discriminator {
  file: string;
  /** The members and variables compared. */
  spellings: string[];
}

function readPaths(): string[] {
  const isReadPath = (path: string, text: string): boolean =>
    /read/i.test(relative(PROVISIONING, path)) ||
    /function\s+(readCurrentState|readUnsettled)\b/.test(text);
  const direct = ['providers', 'cloud-control']
    .flatMap((dir) => sourceFiles(join(PROVISIONING, dir)))
    .filter((path) => isReadPath(path, readFileSync(path, 'utf8')));
  const helpers = new Set<string>();
  for (const path of direct) {
    for (const m of readFileSync(path, 'utf8').matchAll(/from\s+'(\.[^']+)\.js'/g)) {
      const target = join(dirname(path), `${m[1]}.ts`);
      if (dirname(target) === PROVISIONING && existsSync(target)) helpers.add(target);
    }
  }
  return [...direct, ...helpers];
}

function readPathDiscriminators(): {
  scanned: string[];
  found: Discriminator[];
  gates: string[];
  used: Set<string>;
  helperCalls: number;
} {
  const scanned: string[] = [];
  const found: Discriminator[] = [];
  const gates: string[] = [];
  const used = new Set<string>();
  let helperCalls = 0;
  const packagesByDir = new Map<string, Set<string>>();
  for (const path of readPaths()) {
    const text = readFileSync(path, 'utf8');
    const file = relative(PROVISIONING, path);
    scanned.push(file);
    helperCalls += (text.match(/readUnlessReported\(/g) ?? []).length;
    const dir = dirname(path);
    let packages = packagesByDir.get(dir);
    if (packages === undefined) {
      packages = new Set(
        readdirSync(dir)
          .filter((f) => f.endsWith('.ts'))
          .flatMap((f) => [...readFileSync(join(dir, f), 'utf8').matchAll(SDK_IMPORT)].map((m) => m[1]!))
      );
      packagesByDir.set(dir, packages);
    }
    const members = [...new Set([...packages].flatMap((p) => [...enumMembers(p)]))];
    if (members.length === 0) continue;
    const member = `(?:${members.sort((a, b) => b.length - a.length).map(esc).join('|')})`;
    const access = `[\\w.?\\[\\]']*\\??\\.\\s*${member}\\b(?!\\s*\\()`;
    // A variable bound to one: `const|let|var v = ...?.Member` (a `?? fallback`
    // allowed), or destructured from a response block, `{ Member: v } = ...`.
    const variables = [
      ...text.matchAll(
        new RegExp(`(?:const|let|var)\\s+(\\w+)\\s*=\\s*${access}\\s*(?:\\?\\?[^;\\n]*)?;`, 'g')
      ),
    ].map((m) => m[1]!);
    for (const m of text.matchAll(/(?:const|let|var)\s*\{([^}]*)\}\s*=\s*[^;\n]*/g)) {
      for (const entry of m[1]!.matchAll(new RegExp(`\\b(${member})\\b\\s*(?::\\s*(\\w+))?`, 'g'))) {
        variables.push(entry[2] ?? entry[1]!);
      }
    }
    const variable = variables.length > 0 ? `(?<![.\\w])(?:${variables.map(esc).join('|')})\\b` : undefined;
    const subject = variable === undefined ? access : `(?:${access}|${variable})`;
    const literal = `'[^']*'`;
    // A comparison either way round, or a `switch` on one (its `case` literals).
    const comparison = new RegExp(
      `(?:${subject}\\s*[!=]==?\\s*${literal})|(?:${literal}\\s*[!=]==?\\s*${subject})` +
        `|(?:switch\\s*\\(\\s*${subject}\\s*\\))`,
      'g'
    );
    const spellings = new Set<string>(variables);
    text.split('\n').forEach((line, i) => {
      // A comment quoting a comparison is no gate.
      if (/^\s*(?:\/\/|\/?\*)/.test(line)) return;
      for (const match of line.matchAll(comparison)) {
        const key = `${file}:${match[0]}`;
        for (const m of match[0].matchAll(new RegExp(`\\.\\s*(${member})\\b`, 'g'))) {
          spellings.add(m[1]!);
        }
        if (ALLOWED.has(key)) used.add(key);
        else gates.push(`${file}:${i + 1}: ${match[0]}`);
      }
    });
    if (spellings.size > 0) found.push({ file, spellings: [...spellings] });
  }
  return { scanned, found, gates, used, helperCalls };
}

describe('the reported-mode gates in the read paths (go-to-k/cdkd#7462 class, go-to-k/cdkd#7689)', () => {
  const scan = readPathDiscriminators();

  it('derives discriminators from the SDK models, not from a name suffix', () => {
    expect([...enumMembers('@aws-sdk/client-dynamodb')]).toEqual(
      expect.arrayContaining(['BillingMode', 'TableStatus', 'TimeToLiveStatus', 'SSEType'])
    );
    expect([...enumMembers('@aws-sdk/client-kinesis')]).toEqual(
      expect.arrayContaining(['StreamMode', 'StreamStatus'])
    );
  });

  it('finds the known discriminators (a floor: the scan must not go blind)', () => {
    const spelled = scan.found.flatMap((d) => d.spellings.map((s) => `${d.file}:${s}`));
    expect(spelled).toEqual(
      expect.arrayContaining([
        'providers/dynamodb-globaltable/read.ts:billingMode',
        'providers/kinesis/read-state.ts:streamMode',
        // Widened past `*Mode` (go-to-k/cdkd#7689):
        'providers/dynamodb-table/drift.ts:TableStatus',
        'providers/lambda-function/read-state.ts:PackageType',
        'providers/kms/read-state.ts:KeySpec',
      ])
    );
    // The Cloud Control read path is in the scan, and compares none.
    expect(scan.scanned).toContain('cloud-control/read.ts');
    expect(scan.found.map((d) => d.file)).not.toContain('cloud-control/read.ts');
    // Literals: the read paths' gates that go through the helper today
    // (GlobalTable capacity and on-demand ceilings, Kinesis ShardCount), and
    // the scanned population.
    expect(scan.helperCalls).toBeGreaterThanOrEqual(3);
    expect(scan.scanned.length).toBeGreaterThanOrEqual(80);
  });

  it('compares no such discriminator with a string literal outside readUnlessReported', () => {
    expect(scan.gates).toEqual([]);
  });

  it('lists no allowance the scan no longer finds', () => {
    expect([...ALLOWED.keys()].filter((key) => !scan.used.has(key))).toEqual([]);
  });
});
