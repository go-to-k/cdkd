import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { KMSClient } from '@aws-sdk/client-kms';
import {
  DescribeDBClusterParametersCommand,
  DescribeDBParametersCommand,
  RDSClient,
} from '@aws-sdk/client-rds';
import { calculateResourceDrift } from '../../../src/analyzer/drift-calculator.js';
import { derivedSecretCoordinatesOf } from '../../../src/deployment/secret-redaction/derived-secret-leaves.js';
import { DRIFT_READBACK_BASELINE, baselineKey } from '../../../scripts/gen-drift-readback-coverage.ts';
import { computeDriftChanges } from '../../../src/cli/commands/drift/compare-changes.js';
import { partitionDerivedSecretChanges } from '../../../src/cli/commands/drift/redaction.js';
import { SECRET_MASK } from '../../../src/deployment/secret-redaction.js';
import { withSystemParameterValues } from '../../../src/provisioning/cloud-control/rds-parameter-defaults.js';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { withoutDriftLookups } from '../../../src/provisioning/drift-lookup-scope.js';
import { GlueProvider } from '../../../src/provisioning/providers/glue-provider.js';
import { viewRevertPlan } from '../../../src/provisioning/providers/glue/view-definition.js';
import { alignCidrSpellings } from '../../../src/provisioning/providers/ec2/cidr-spelling.js';
import { RDSProvider } from '../../../src/provisioning/providers/rds-provider.js';
import { DocDBProvider } from '../../../src/provisioning/providers/docdb-provider.js';
import { withDeclaredMasterSecretKey } from '../../../src/provisioning/providers/rds/replication-kms-key.js';
import {
  CC_NEVER_READ_PROPERTIES,
  NEVER_READ_PROPERTIES,
} from '../../../src/provisioning/never-read-properties.js';
import type { ResourceProvider } from '../../../src/types/resource.js';
import type { ResourceState } from '../../../src/types/state.js';

/** go-to-k/cdkd#8997: declared values a read leaves out or answers in a form that needs a lookup. */
type Bag = Record<string, unknown>;
afterEach(() => vi.restoreAllMocks());

describe.each([
  ['AWS::RDS::DBParameterGroup', 'DBParameterGroupName'],
  ['AWS::RDS::DBClusterParameterGroup', 'DBClusterParameterGroupName'],
])('%s parameters set to an engine default', (type, nameKey) => {
  const sent = { Parameters: { 'rds.force_ssl': '1', log_statement: 'ddl' } };
  const read = { [nameKey]: 'g', Parameters: { log_statement: 'ddl' } };
  const answer = (...pages: Bag[]) => {
    const send = vi.spyOn(RDSClient.prototype, 'send');
    for (const page of pages) send.mockImplementationOnce(async () => page as never);
    return send;
  };
  const io = () => ({ region: async () => 'us-east-1', warn: vi.fn() });
  const force = (ParameterValue: string) => ({ ParameterName: 'rds.force_ssl', ParameterValue });

  it('takes the live value from the page that holds it, then stops', async () => {
    const send = answer({ Parameters: [], Marker: 'm' }, { Parameters: [force('1')], Marker: 'n' });
    const aws = await withSystemParameterValues(io(), type, sent, read);
    expect(aws['Parameters']).toEqual(sent.Parameters);
    expect(send).toHaveBeenCalledTimes(2);
    expect(calculateResourceDrift(sent, aws, { resourceType: type })).toEqual([]);
    const [first, second] = send.mock.calls.map(([command]) => command);
    const command =
      nameKey === 'DBParameterGroupName'
        ? DescribeDBParametersCommand
        : DescribeDBClusterParametersCommand;
    expect(first).toBeInstanceOf(command);
    expect(first!.input).toEqual({ [nameKey]: 'g', Marker: undefined });
    expect(second!.input).toEqual({ [nameKey]: 'g', Marker: 'm' });
    const client = send.mock.contexts[0] as RDSClient;
    expect(await client.config.region()).toBe('us-east-1');
  });

  it('is asked by the Cloud Control provider', async () => {
    answer({ Parameters: [force('1')] });
    const provider = new CloudControlProvider();
    const pair = await provider.canonicalizeDriftPair(type, sent, read);
    expect(pair.aws['Parameters']).toEqual(sent.Parameters);
  });

  it('reports a parameter reset outside cdkd with its live value', async () => {
    answer({ Parameters: [force('0')] });
    const aws = await withSystemParameterValues(io(), type, sent, read);
    expect(calculateResourceDrift(sent, aws, { resourceType: type })).toMatchObject([
      { stateValue: '1', awsValue: '0' },
    ]);
  });

  it('makes no call when the read holds every parameter, or where lookups are barred', async () => {
    const send = answer();
    expect(await withSystemParameterValues(io(), type, read, read)).toBe(read);
    expect(
      await withoutDriftLookups(() => withSystemParameterValues(io(), type, sent, read))
    ).toBe(read);
    expect(send).not.toHaveBeenCalled();
  });

  it('keeps the read and says so when the lookup fails', async () => {
    vi.spyOn(RDSClient.prototype, 'send').mockImplementation(async () => {
      throw new Error('denied');
    });
    const sink = io();
    expect(await withSystemParameterValues(sink, type, sent, read)).toBe(read);
    expect(sink.warn).toHaveBeenCalledOnce();
  });
});

describe('an IPv6 address of a WAF IP set', () => {
  const type = 'AWS::WAFv2::IPSet';
  const full = (group: string) => `2001:0db8:${group}:0000:0000:0000:0000:0000/64`;
  const changes = async (sent: string[], read: string[]) => {
    const provider = new CloudControlProvider();
    const pair = await provider.canonicalizeDriftPair(type, { Addresses: sent }, { Addresses: read });
    return calculateResourceDrift(pair.baseline, pair.aws, { resourceType: type });
  };

  it('is read back written out in full', async () => {
    const sent = ['2001:db8::/64', '2001:db8:1::/64'];
    expect(await changes(sent, [full('0001'), full('0000')])).toEqual([]);
    expect(await changes(sent, [full('0002'), full('0000')])).toHaveLength(1);
    expect(await changes(sent, [full('0000')])).toHaveLength(1);
    expect(await changes(sent, [...sent, full('0000')])).toHaveLength(1);
  });

  it('is matched once per address, not once per pair', () => {
    const groups = Array.from({ length: 10_000 }, (_, n) => (n + 1).toString(16));
    const sent = groups.map((group) => `2001:db8:${group}::/64`);
    const read = groups.map((group) => full(group.padStart(4, '0'))).reverse();
    const aligned = alignCidrSpellings(type, { Addresses: sent }, { Addresses: read });
    expect(aligned['Addresses']).toEqual([...sent].reverse());
  });

  it('keeps an address two recorded spellings match', () => {
    const sent = ['2001:db8::/64', '2001:0db8::/64'];
    const read = { Addresses: [full('0000')] };
    expect(alignCidrSpellings(type, { Addresses: sent }, read)).toEqual(read);
  });
});

describe('the KMS key of a managed master user secret', () => {
  const KEY = 'arn:aws:kms:us-east-1:000000000000:key/1111';
  const bag = (KmsKeyId: string) => ({ MasterUserSecret: { KmsKeyId } });
  const align = (declared: string, warn = vi.fn()) =>
    withDeclaredMasterSecretKey.call({ logger: { warn } } as never, bag(declared), bag(KEY));

  it.each(['AWS::RDS::DBCluster', 'AWS::RDS::DBInstance'])('is asked for %s', async (type) => {
    vi.spyOn(KMSClient.prototype, 'send').mockImplementation(
      async () => ({ KeyMetadata: { Arn: KEY } }) as never
    );
    const sent = bag('alias/mine');
    const pair = await new RDSProvider().canonicalizeDriftPair(type, sent, bag(KEY), sent);
    expect(pair.aws).toEqual(sent);
  });

  it('matches an alias, a bare id and nothing else', async () => {
    const send = vi
      .spyOn(KMSClient.prototype, 'send')
      .mockImplementation(async () => ({ KeyMetadata: { Arn: KEY } }) as never);
    expect(await align('alias/aws/secretsmanager')).toEqual(bag('alias/aws/secretsmanager'));
    expect(send).toHaveBeenCalledOnce();
    expect(await align('1111')).toEqual(bag('1111'));
    expect(await align('2222')).toEqual(bag(KEY));
    expect(await align(KEY.replace('us-east-1', 'us-west-2'))).toEqual(bag(KEY));
    expect(send).toHaveBeenCalledOnce();
  });

  it('reports an alias that names another key', async () => {
    vi.spyOn(KMSClient.prototype, 'send').mockImplementation(
      async () => ({ KeyMetadata: { Arn: `${KEY}2` } }) as never
    );
    expect(await align('alias/mine')).toEqual(bag(KEY));
  });

  it('makes no call where lookups are barred', async () => {
    const send = vi.spyOn(KMSClient.prototype, 'send');
    expect(await withoutDriftLookups(() => align('alias/mine'))).toEqual(bag(KEY));
    expect(send).not.toHaveBeenCalled();
  });
});

describe('a secret imported from another stack', () => {
  const secret = 'imported-secret-value';
  const secrets = new Map([[secret, SECRET_MASK]]);
  const at = (template: unknown, resolved: unknown, known = secrets) =>
    derivedSecretCoordinatesOf({ Value: template }, { Value: resolved }, known);
  const imported = { 'Fn::ImportValue': 'Key' };

  it('is marked where the record holds only its mask', () => {
    expect(at(imported, secret)).toEqual([['Value']]);
    expect(at({ 'Fn::GetStackOutput': { StackName: 's' } }, secret)).toEqual([['Value']]);
    expect(at({ 'Fn::Join': ['', ['id:', imported]] }, `id:${secret}`)).toEqual([['Value']]);
  });

  it('is marked inside the branch of an Fn::If that holds the import', () => {
    const [name, plain] = [{ Name: 'TOKEN' }, { Name: 'PLAIN', Value: 'v' }];
    const branch = [{ ...name, Value: imported }, plain];
    const resolved = [{ ...name, Value: secret }, plain];
    expect(at({ 'Fn::If': ['C', branch, []] }, resolved)).toEqual([['Value', 0, 'Value']]);
  });

  it('is marked where an omitted element shifts the list', () => {
    const list = [{ 'Fn::If': ['C', 'x', { Ref: 'AWS::NoValue' }] }, { Value: imported }];
    expect(at(list, [{ Value: secret }])).toEqual([['Value', 0, 'Value']]);
    expect(at(list, [{ Value: 'public' }])).toEqual([]);
  });

  it('is not marked for a literal, a public import or a value of this stack', () => {
    expect(at(SECRET_MASK, SECRET_MASK)).toEqual([]);
    expect(at(imported, 'public')).toEqual([]);
    expect(at({ Ref: 'P' }, secret)).toEqual([]);
    expect(at(imported, secret, new Map([[secret, '{{resolve:ssm-secure:x}}']]))).toEqual([]);
  });

  it('is then not compared, with a snapshot or without one; every other change is', () => {
    const change = { path: 'Value', stateValue: SECRET_MASK, awsValue: 'plain' };
    const other = { path: 'Description', stateValue: 'd', awsValue: 'e' };
    const properties = { Value: SECRET_MASK, Description: 'd' };
    const record: ResourceState = {
      physicalId: 'p',
      resourceType: 'AWS::SSM::Parameter',
      properties,
      derivedSecretLeaves: [['Value']],
    };
    for (const over of [{}, { observedProperties: properties }]) {
      expect(partitionDerivedSecretChanges([change, other], { ...record, ...over }, properties)).toEqual(
        { kept: [other], derivedSecretPaths: ['Value'] }
      );
    }
    const older = { ...record, derivedSecretLeaves: undefined };
    expect(partitionDerivedSecretChanges([change, other], older, properties).kept).toEqual([other]);
  });
});

describe('a declared property no read returns', () => {
  const rows = Object.entries(NEVER_READ_PROPERTIES).flatMap(([type, keys]) =>
    keys.map((key) => [type, key] as const)
  );
  const changesOf = async (type: string, key: string, aws: Bag, observed?: Bag) => {
    const resource: ResourceState = {
      physicalId: 'p',
      resourceType: type,
      properties: { [key]: 'declared', Beside: 'a' },
      ...(observed && { observedProperties: observed }),
    };
    const changes = await computeDriftChanges({
      resource,
      logicalId: 'R',
      provider: {} as ResourceProvider,
      comparisonBaseline: observed ?? resource.properties,
      aws,
      resolvePrincipalUniqueId: async () => undefined,
    });
    return changes.map((change) => change.path);
  };

  const ccRows = Object.entries(CC_NEVER_READ_PROPERTIES).flatMap(([type, { keys, when }]) =>
    keys.map((key) => [type, key, when ?? {}] as const)
  );
  it.each(ccRows)('%s %s on Cloud Control: likewise, read back empty or not', async (type, key, when) => {
    const at = (over: Bag = {}): Bag => ({ ...when, Beside: 'a', ...over });
    expect(await changesOf(type, key, at())).toEqual([]);
    expect(await changesOf(type, key, at({ [key]: [] }))).toEqual([]);
    expect(await changesOf(type, key, at({ [key]: ['other'] }))).toEqual([key]);
    expect(await changesOf(type, key, at(), at({ [key]: ['held'] }))).toEqual([key]);
    for (const other of Object.keys(when)) {
      expect(await changesOf(type, key, at({ [other]: 'OTHER' }))).toEqual([key]);
    }
  });

  it.each(rows)('%s %s: only its absence is ignored, and only without a snapshot', async (type, key) => {
    expect(DRIFT_READBACK_BASELINE.has(baselineKey(type, key))).toBe(true);
    expect(await changesOf(type, key, { Beside: 'a' })).toEqual([]);
    expect(await changesOf(type, key, { Beside: 'b' })).toEqual(['Beside']);
    expect(await changesOf(type, key, { Beside: 'a', [key]: 'other' })).toEqual([key]);
    const held = { [key]: 'declared', Beside: 'a' };
    expect(await changesOf(type, key, { Beside: 'a' }, held)).toEqual([key]);
  });
});

describe('the SQL of a Glue SPARK view', () => {
  const type = 'AWS::Glue::Table';
  const rep = (over: Bag = {}): Bag => ({ Dialect: 'SPARK', DialectVersion: '1.0', ...over });
  const sql = { ViewOriginalText: 'select 1', ViewExpandedText: 'select 1' };
  const table = (reps: Bag[], over: Bag = {}): Bag => ({
    DatabaseName: 'd',
    TableInput: { Name: 'v', ViewDefinition: { Representations: reps }, ...over },
  });
  const changes = async (baseline: Bag, aws: Bag, properties?: Bag) => {
    const pair = await new GlueProvider().canonicalizeDriftPair(type, baseline, aws, properties);
    return calculateResourceDrift(pair.baseline, pair.aws, { resourceType: type }).map(
      (change) => change.path
    );
  };

  it('is not compared where only one side holds it', async () => {
    expect(await changes(table([rep(sql)]), table([rep()]))).toEqual([]);
    expect(await changes(table([rep()]), table([rep(sql)]))).toEqual([]);
    expect(await changes(table([rep(sql)]), table([rep()], { Name: 'w' }))).toEqual([
      'TableInput.Name',
    ]);
  });

  it('is compared with the deployed text where the snapshot was captured without it', async () => {
    const other = { ViewOriginalText: 'select 2', ViewExpandedText: 'select 2' };
    const deployed = table([rep(sql)]);
    expect(await changes(table([rep()]), table([rep(other)]), deployed)).toEqual([
      'TableInput.ViewDefinition.Representations',
    ]);
    expect(await changes(table([rep()]), table([rep(sql)]), deployed)).toEqual([]);
    expect(await changes(table([rep()]), table([rep()]), deployed)).toEqual([]);
  });

  it('is compared where both hold it, and a representation added or replaced is', async () => {
    const path = ['TableInput.ViewDefinition.Representations'];
    const other = { ViewOriginalText: 'select 2', ViewExpandedText: 'select 2' };
    expect(await changes(table([rep(sql)]), table([rep(other)]))).toEqual(path);
    expect(await changes(table([rep(sql)]), table([rep({ DialectVersion: '2.0' })]))).toEqual(path);
    expect(await changes(table([rep(sql)]), table([rep(), { Dialect: 'ATHENA' }]))).toEqual(path);
    const athena = (over: Bag) => table([{ Dialect: 'ATHENA', DialectVersion: '3', ...over }]);
    const pair = { ViewOriginalText: 'select 1' };
    const provider = new GlueProvider();
    const { aws } = await provider.canonicalizeDriftPair(type, athena(pair), athena({}));
    expect(aws).toEqual(athena({}));
  });

  it('is never overwritten by a revert while it cannot be read', () => {
    const plan = (want: Bag, live: Bag) => viewRevertPlan(want['TableInput'], live['TableInput']);
    const [want, live] = [table([rep(sql)]), table([rep()])];
    expect(plan(want, live)).toEqual({ kind: 'keep-live-view' });
    const descriptor = { StorageDescriptor: { Columns: [] } };
    expect(plan(table([rep(sql)], descriptor), live)).toMatchObject({ kind: 'refuse' });
    expect(plan(table([rep({ ...sql, DialectVersion: '2.0' })]), live)).toMatchObject({
      kind: 'refuse',
    });
    const readable = table([rep({ ...sql, ViewOriginalText: 'select 2' })]);
    expect(plan(want, readable)).toEqual({ kind: 'send' });
  });

  it.each(["select '{{resolve:ssm-secure:/tenant:1}}'", "select '***'"])(
    'is not completed from a deployed text recorded as %s',
    async (text) => {
      const recorded = { ViewOriginalText: text, ViewExpandedText: text };
      const [snapshot, live] = [table([rep()]), table([rep(sql)])];
      const provider = new GlueProvider();
      const pair = await provider.canonicalizeDriftPair(type, snapshot, live, table([rep(recorded)]));
      expect(JSON.stringify(pair)).not.toContain(text);
      expect(await changes(snapshot, live, table([rep(recorded)]))).toEqual([]);
    }
  );

  it('is told from a mask by where the record says it holds one', async () => {
    const text = "select concat('***', right(email, 4))";
    const deployed = table([rep({ ViewOriginalText: text, ViewExpandedText: text })]);
    const at = (noEchoLeaves?: (string | number)[][]) =>
      new GlueProvider()
        .canonicalizeDriftPair(type, table([rep()]), table([rep(sql)]), deployed, { noEchoLeaves })
        .then(({ baseline }) => JSON.stringify(baseline).includes(text));
    const leaf = ['TableInput', 'ViewDefinition', 'Representations', 0];
    expect(await at([])).toBe(true);
    expect(await at([['TableInput', 'Description']])).toBe(true);
    expect(await at([[...leaf.slice(0, 3), 1, 'ViewOriginalText']])).toBe(true);
    expect(await at([[...leaf, 'ViewOriginalText']])).toBe(false);
    expect(await at(undefined)).toBe(false);

    const whole = table([rep({ ViewOriginalText: SECRET_MASK })]);
    const provider = new GlueProvider();
    const { baseline } = await provider.canonicalizeDriftPair(type, table([rep()]), table([rep(sql)]), whole, {
      noEchoLeaves: [],
    });
    expect(JSON.stringify(baseline)).not.toContain(SECRET_MASK);
  });

  it('completes only the side that lacks it', async () => {
    const [sent, read] = [table([rep(sql)]), table([rep()])];
    const pair = await new GlueProvider().canonicalizeDriftPair(type, sent, read);
    expect(pair.baseline).toBe(sent);
    expect((await new GlueProvider().canonicalizeDriftPair(type, read, sent)).baseline).toEqual(sent);
  });
});
