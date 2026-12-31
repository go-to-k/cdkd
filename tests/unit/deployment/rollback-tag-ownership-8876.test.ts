import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { fakeAttempts } from '../provisioning/fake-attempts.js';

/**
 * go-to-k/cdkd#8876: which tags a rollback may remove, for the types whose tags cdkd changes through
 * the service's own API. The tag in question has the key `k`; the failed update meant to send
 * `k=mine`. `ROWS` is the whole rule: a tag goes only when the record says that cdkd added it, and a
 * tag the rollback cannot decide stays and is named. "Recorded" means: AWS held no such tag just before
 * cdkd's call, and AWS did not refuse that call. That is proof enough even when the call timed out or
 * AWS answered 5xx; only another owner who sets the same key after that read would lose it. The
 * `markAttempted` cases of cc-service-tag-types-8873 and cloud-control-omics-workflow-update-8798 prove
 * that side. The run that failed names nothing: its own error already told about the tag. Each row runs
 * the real rollback and the real provider against a fake service: a tag list (Global Accelerator), a tag
 * map (Omics), and each type whose whole update goes through the service because Cloud Control refuses
 * its own read model.
 */
const { refused, cc, cfn, ga, omics, warn } = vi.hoisted(() => ({
  refused: vi.fn(),
  cc: vi.fn(),
  cfn: vi.fn(),
  ga: vi.fn(),
  omics: vi.fn(),
  warn: vi.fn(),
}));
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: { send: cc, config: { region: () => Promise.resolve('us-east-1') } },
    cloudFormation: { send: cfn },
  }),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));
vi.mock('../../../src/utils/logger.js', async (original) => {
  const logger = { debug: vi.fn(), info: vi.fn(), warn, error: vi.fn(), setLevel: vi.fn() };
  const self = { ...logger, child: () => self };
  return { ...(await original<object>()), getLogger: () => self };
});
vi.mock('@aws-sdk/client-global-accelerator', async (original) => ({
  ...(await original<object>()),
  GlobalAcceleratorClient: class {
    private readonly attempts = fakeAttempts();
    middlewareStack = this.attempts.middlewareStack;
    send = (command: unknown) => this.attempts.attempt(async () => ga(command));
    destroy = () => undefined;
  },
}));
const refusedClient = vi.hoisted(() => (attemptsOf: () => ReturnType<typeof fakeAttempts>) =>
  class {
    private readonly attempts = attemptsOf();
    middlewareStack = this.attempts.middlewareStack;
    send = (command: unknown) => this.attempts.attempt(async () => refused(command));
    destroy = () => undefined;
  }
);
vi.mock('@aws-sdk/client-assurance', async (original) => ({
  ...(await original<object>()),
  AssuranceClient: refusedClient(() => fakeAttempts()),
}));
vi.mock('@aws-sdk/client-acm', async (original) => ({
  ...(await original<object>()),
  ACMClient: refusedClient(() => fakeAttempts()),
}));
vi.mock('@aws-sdk/client-credentialbroker-control', async (original) => ({
  ...(await original<object>()),
  CredentialBrokerControlClient: refusedClient(() => fakeAttempts()),
}));
vi.mock('@aws-sdk/client-rtbfabric', async (original) => ({
  ...(await original<object>()),
  RTBFabricClient: refusedClient(() => fakeAttempts()),
}));
vi.mock('@aws-sdk/client-supplychain', async (original) => ({
  ...(await original<object>()),
  SupplyChainClient: refusedClient(() => fakeAttempts()),
}));
vi.mock('@aws-sdk/client-s3-control', async (original) => ({
  ...(await original<object>()),
  S3ControlClient: refusedClient(() => fakeAttempts()),
}));
vi.mock('@aws-sdk/client-resource-groups-tagging-api', async (original) => ({
  ...(await original<object>()),
  ResourceGroupsTaggingAPIClient: refusedClient(() => fakeAttempts()),
}));
vi.mock('@aws-sdk/client-omics', async (original) => ({
  ...(await original<object>()),
  OmicsClient: class {
    send = omics;
    destroy = () => undefined;
  },
}));

import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import {
  replayFailedOperations,
  replayRollback,
  type CompletedOperation,
  type FailedOperation,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import { unprovenTagsWarning } from '../../../src/provisioning/cloud-control/rollback-tag-ownership.js';
import { OMICS_WORKFLOW_FIELDS } from '../../../src/provisioning/cloud-control/omics-workflow-update.js';
import { SERVICE_TAG_TYPES } from '../../../src/provisioning/cloud-control/service-tag-types.js';
import { IN_PLACE_TAG_TYPES } from '../../../src/provisioning/in-place-tag-types.js';
import type { ResourceState } from '../../../src/types/state.js';

type Tags = Record<string, string>;
type Command = { constructor: { name: string }; input: Record<string, unknown> };

let name: string;
let tags: Tags;
let calls: string[];
/** Tags that reads show only from this time on, although AWS holds them. */
let late: { until: number; keys: string[] } | undefined;
let listingFailsAfter: number;
const shown = (): Tags =>
  Object.fromEntries(
    Object.entries(tags).filter(([key]) => !(late && Date.now() < late.until && late.keys.includes(key)))
  );

function setTags(added: Tags): Promise<object> {
  calls.push(`tag ${Object.keys(added).join()}`);
  Object.assign(tags, added);
  return Promise.resolve({});
}
function removeTags(keys: string[]): Promise<object> {
  calls.push(`untag ${keys.join()}`);
  for (const key of keys) delete tags[key];
  return Promise.resolve({});
}

const asList = (t: Tags) => Object.entries(t).map(([Key, Value]) => ({ Key, Value }));
interface World {
  type: string;
  id: string;
  /** The property the update changes beside the tags. */
  other: string;
  bag: (name: string, t: Tags) => Record<string, unknown>;
  model: () => Record<string, unknown>;
  /** Cloud Control's answer to every update, for a type it cannot update at all. */
  refusal?: string;
}
const ENVIRONMENT = 'arn:aws:assurance:us-east-1:account:environment/1';
const ENDPOINT = 'arn:aws:acm:us-east-1:account:acme-endpoint/1';
const PROVIDER = 'arn:aws:credentialbroker:us-east-1:account:credentialproviderpool/p/credentialprovider/one';
const DATASET = 'arn:aws:scn:us-east-1:account:instance/i-1/namespaces/ns/datasets/ds';
const LINK = 'arn:aws:rtbfabric:us-east-1:account:gateway/rtb-gw-1/link/link-1';
const linkLogs = (rate: string) => ({
  ApplicationLogs: { LinkApplicationLogSampling: { ErrorLog: RATES[rate], FilterLog: 0 } },
});
const RATES: Record<string, number> = { old: 1, new: 2 };
const WORLDS: Record<string, World> = {
  'a Global Accelerator attachment (tag list)': {
    type: 'AWS::GlobalAccelerator::CrossAccountAttachment',
    id: 'arn:aws:globalaccelerator::account:attachment/1',
    other: 'Name',
    bag: (Name: string, t: Tags) => ({ Name, Tags: asList(t) }),
    // The real read model answers `Tags: []` whatever AWS holds.
    model: () => ({ Name: name, Tags: [], AttachmentArn: 'arn:aws:globalaccelerator::account:attachment/1' }),
  },
  'an Omics workflow (tag map)': {
    type: 'AWS::Omics::Workflow',
    id: '8789728',
    other: 'Name',
    bag: (Name: string, t: Tags) => ({ Name, Tags: t }),
    model: () => ({ Name: name, Tags: shown(), Id: '8789728', Arn: 'arn:aws:omics:us-east-1:account:workflow/8789728' }),
  },
  'an Assurance environment (Cloud Control refuses the update)': {
    type: 'AWS::Assurance::Environment',
    id: ENVIRONMENT,
    other: 'Description',
    bag: (Description, t) => ({ EnvironmentName: 'n', Description, Tags: asList(t) }),
    model: () => ({
      EnvironmentName: 'n',
      DomainPrefix: '4f03c11f-9d97',
      EnvironmentArn: ENVIRONMENT,
      Description: name,
      Tags: asList(shown()),
    }),
    refusal: 'Model validation failed (#/DomainPrefix: failed validation constraint for keyword [pattern])',
  },
  'an ACME endpoint (Cloud Control refuses the update)': {
    type: 'AWS::CertificateManager::AcmeEndpoint',
    id: ENDPOINT,
    other: 'Contact',
    bag: (Contact, t) => ({ Contact, Tags: asList(t) }),
    model: () => ({ AcmeEndpointArn: ENDPOINT, Contact: name, Tags: asList(shown()) }),
    refusal: 'Model validation failed (#: required key [CertificateAuthority] not found)',
  },
  'a credential provider (Cloud Control refuses the update)': {
    type: 'AWS::CredentialBroker::CredentialProvider',
    id: PROVIDER,
    other: 'Name',
    bag: (Name, t) => ({ Name, Tags: asList(t) }),
    model: () => ({ CredentialProviderArn: PROVIDER, Name: name, Status: 'READY', Tags: asList(shown()) }),
    refusal: 'Model validation failed (#: required key [ProviderConfigurationInput] not found)',
  },
  'a Supply Chain dataset (Cloud Control refuses the update)': {
    type: 'AWS::SCN::Dataset',
    id: DATASET,
    other: 'Description',
    bag: (Description, t) => ({ Name: 'ds', Description, Tags: asList(t) }),
    model: () => ({ Arn: DATASET, Name: 'ds', Description: name, Tags: asList(shown()) }),
    refusal: 'Model validation failed (#/Schema/PrimaryKeys: expected minimum item count: 1, found: 0)',
  },
  'an RTB Fabric link (Cloud Control refuses the update)': {
    type: 'AWS::RTBFabric::Link',
    id: LINK,
    other: 'LinkLogSettings',
    bag: (rate, t) => ({ GatewayId: 'rtb-gw-1', LinkLogSettings: linkLogs(rate), Tags: asList(t) }),
    model: () => ({
      ...{ Arn: LINK, GatewayId: 'rtb-gw-1', LinkStatus: 'ACTIVE', LinkAttributes: { ResponderErrorMasking: [] } },
      ...{ LinkLogSettings: linkLogs(name), Tags: asList(shown()) },
    }),
    refusal: 'Model validation failed (#/LinkAttributes/ResponderErrorMasking: expected minimum item count: 1, found: 0)',
  },
};

Object.assign(WORLDS, {
  'an access grants location (create-only tag list)': {
    type: 'AWS::S3::AccessGrantsLocation',
    id: 'l-1',
    other: 'IamRoleArn',
    bag: (IamRoleArn, t) => ({ IamRoleArn, Tags: asList(t) }),
    model: () => ({
      AccessGrantsLocationArn: 'arn:aws:s3:us-east-1:account:access-grants/default/location/l-1',
      IamRoleArn: name,
      Tags: asList(shown()),
    }),
  },
  'a MediaLive rule template (create-only tag map)': {
    type: 'AWS::MediaLive::EventBridgeRuleTemplate',
    id: '3509567',
    other: 'Description',
    bag: (Description, t) => ({ Name: 'n', Description, Tags: t }),
    model: () => ({
      Arn: 'arn:aws:medialive:us-east-1:account:eventbridge-rule-template:3509567',
      Name: 'n',
      Description: name,
      Tags: shown(),
    }),
  },
} satisfies Record<string, World>);

interface Row {
  /** Who set the tag `k`, as far as cdkd can know. */
  who: string;
  /** Names the saved record holds as unsettled, and the tags it says the failed update added. */
  unsettled?: string[];
  added?: string[];
  /** Names an earlier failed deploy had left unsettled already. */
  earlier?: string[];
  /** The journal says the failed update may have changed AWS. */
  marked?: true;
  /** The record is not from a failed update: that update completed. */
  completed?: true;
  /** The run that failed rolls back itself. */
  sameRun?: true;
  restored?: Tags;
  attempted?: Tags;
  live: Tags;
  late?: true;
  after: Tags;
  says: boolean;
}
const BOTH = ['Name', 'Tags'];
const kept = { keep: '1' };
const ROWS: Row[] = [
  // The record the rollback restores holds the key.
  { who: 'the record; AWS shows another value', unsettled: BOTH, restored: { k: 'recorded' }, live: { k: 'other' }, after: { k: 'recorded' }, says: false },
  { who: 'the record; the failed update removed it', unsettled: BOTH, restored: { k: 'recorded' }, attempted: {}, live: {}, after: { k: 'recorded' }, says: false },
  // The failed update, and the record says so.
  { who: 'the failed update, recorded', unsettled: BOTH, added: ['k'], live: { k: 'mine' }, after: {}, says: false },
  { who: 'the failed update, recorded; changed since', unsettled: BOTH, added: ['k'], live: { k: 'other' }, after: {}, says: false },
  { who: 'the failed update, recorded; AWS shows it late', unsettled: BOTH, added: ['k'], live: { k: 'mine' }, late: true, after: {}, says: false },
  { who: 'the failed update, recorded; already gone', unsettled: BOTH, added: ['k'], live: {}, after: {}, says: false },
  { who: 'the failed update, which rolls back itself', sameRun: true, unsettled: BOTH, added: ['k'], live: { k: 'mine' }, after: {}, says: false },
  { who: 'someone else, in the run that rolls back itself', sameRun: true, unsettled: BOTH, live: { k: 'other' }, after: { k: 'other' }, says: false },
  { who: 'an update that completed', completed: true, live: { k: 'mine' }, after: {}, says: false },
  { who: 'an update that completed; changed since', completed: true, live: { k: 'other' }, after: {}, says: false },
  // No record that the failed update added it: someone else, or nobody can tell.
  { who: 'someone else, another value', unsettled: BOTH, live: { k: 'other' }, after: { k: 'other' }, says: true },
  { who: 'someone else, or cdkd over their value', unsettled: BOTH, live: { k: 'mine' }, after: { k: 'mine' }, says: true },
  { who: 'someone else; the update failed before its tag call', unsettled: ['Name'], live: { k: 'other' }, after: { k: 'other' }, says: true },
  { who: 'unknown; AWS shows it late', unsettled: BOTH, live: { k: 'mine' }, late: true, after: { k: 'mine' }, says: true },
  { who: 'unknown; the record masks the key', unsettled: BOTH, added: ['***'], live: { k: 'mine' }, after: { k: 'mine' }, says: true },
  { who: 'unknown; the journal masks the value', unsettled: BOTH, attempted: { k: '***' }, live: { k: 'mine' }, after: { k: 'mine' }, says: true },
  { who: 'unknown; a force quit lost the record', marked: true, live: { k: 'mine' }, after: { k: 'mine' }, says: true },
  { who: 'unknown; a force quit lost the record, and AWS shows no tag yet', marked: true, live: {}, after: {}, says: true },
  { who: 'unknown; a force quit lost the record beside an earlier one', earlier: ['Name'], unsettled: ['Name'], marked: true, live: {}, after: {}, says: true },
  { who: 'nobody: the failed update sent nothing', live: {}, after: {}, says: false },
  { who: 'someone else; the failed update sent nothing', live: { k: 'other' }, after: { k: 'other' }, says: true },
  { who: 'nobody: AWS refused the tag', unsettled: BOTH, live: {}, after: {}, says: false },
  // A key neither side names.
  { who: 'someone else, a key no template asked for', unsettled: BOTH, attempted: {}, live: { k: 'other' }, after: { k: 'other' }, says: false },
];

it('covers every type whose tags a service step changes beside another property', () => {
  const covered = new Set(Object.values(WORLDS).map(({ type }) => type));
  const all = [...SERVICE_TAG_TYPES.keys(), ...OMICS_WORKFLOW_FIELDS.keys()];
  // The worlds above drive one create-only type per tag shape; in-place-tag-types-9081 drives each.
  const left = all.filter((type) => !covered.has(type) && !IN_PLACE_TAG_TYPES.has(type));
  expect(left).toEqual([
    // It can update nothing but its tags, through the same step.
    'AWS::CleanRoomsML::ConfiguredModelAlgorithmAssociation',
    // Beside its other property Cloud Control updates the tags too, or refuses both.
    'AWS::Detective::Graph',
    // The same code as the link, and nothing but the tags can change.
    'AWS::RTBFabric::InboundExternalLink',
    'AWS::RTBFabric::OutboundExternalLink',
    // The same code as the workflow.
    'AWS::Omics::WorkflowVersion',
  ]);
});

it('masks a secret inside the key', async () => {
  const warning = unprovenTagsWarning('R', ['team-hunter22'], undefined, {
    maskSecrets: (text) => text.replaceAll('hunter22', '***'),
  });
  expect(warning).toContain('with the key team-***, but');
});

describe.each(Object.entries(WORLDS))('the tags a rollback may remove: %s', (label, world) => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers({ toFake: ['Date'] });
    calls = [];
    late = undefined;
    listingFailsAfter = Number.POSITIVE_INFINITY;
    cfn.mockRejectedValue(new Error('denied'));
    cc.mockImplementation((command: Command) => {
      const ProgressEvent = { RequestToken: 't', OperationStatus: 'SUCCESS', Identifier: world.id };
      if (command.constructor.name === 'UpdateResourceCommand') {
        if (world.refusal)
          return Promise.reject(Object.assign(new Error(world.refusal), { name: 'ValidationException' }));
        for (const op of JSON.parse(command.input['PatchDocument'] as string) as Array<{ path: string; value: string }>)
          if (op.path === `/${world.other}`) name = op.value;
        return Promise.resolve({ ProgressEvent });
      }
      if (command.constructor.name === 'GetResourceRequestStatusCommand')
        return Promise.resolve({ ProgressEvent });
      const Properties = JSON.stringify(world.model());
      return Promise.resolve({ ResourceDescription: { Identifier: world.id, Properties } });
    });
    ga.mockImplementation((command: Command) => {
      switch (command.constructor.name) {
        case 'ListTagsForResourceCommand':
          return listingFailsAfter-- > 0
            ? Promise.resolve({ Tags: asList(shown()) })
            : Promise.reject(new Error('listing denied'));
        case 'TagResourceCommand':
          return setTags(
            Object.fromEntries((command.input['Tags'] as Array<{ Key: string; Value: string }>).map((t) => [t.Key, t.Value]))
          );
        default:
          return removeTags(command.input['TagKeys'] as string[]);
      }
    });
    refused.mockImplementation((command: Command) => {
      const { input } = command;
      const kind = command.constructor.name.replace('Resources', 'Resource');
      if (kind === 'TagResourceCommand') {
        const sent = (input['tags'] ?? input['Tags']) as Tags | Array<Record<string, string>>;
        return setTags(
          Array.isArray(sent)
            ? Object.fromEntries(sent.map((t) => [t['key'] ?? t['Key'], t['value'] ?? t['Value']]))
            : sent
        );
      }
      if (kind === 'UntagResourceCommand')
        return removeTags((input['tagKeys'] ?? input['TagKeys']) as string[]);
      const link = { applicationLogs: { sampling: { errorLog: RATES[name], filterLog: 0 } } };
      if (kind === 'GetLinkCommand') return Promise.resolve({ status: 'ACTIVE', logSettings: link });
      if (kind === 'UpdateLinkCommand') {
        const { errorLog } = (input['logSettings'] as typeof link).applicationLogs.sampling;
        name = Object.keys(RATES).find((rate) => RATES[rate] === errorLog)!;
        return Promise.resolve({ status: 'PENDING_UPDATE' });
      }
      name = (input['description'] ?? input['Contact'] ?? input['name']) as string;
      return Promise.resolve({ status: 'READY' });
    });
    omics.mockImplementation((command: Command) => {
      if (command.constructor.name === 'TagResourceCommand') return setTags(command.input['tags'] as Tags);
      if (command.constructor.name === 'UntagResourceCommand') return removeTags(command.input['tagKeys'] as string[]);
      name = command.input['name'] as string;
      return Promise.resolve({});
    });
  });
  afterEach(() => vi.useRealTimers());

  /** The rows say `Name` for the property beside the tags. */
  const named = (names?: string[]) => names?.map((n) => (n === 'Name' ? world.other : n));

  async function rollback({ unsettled, earlier, ...rest }: Row): Promise<string[]> {
    const row = { ...rest, unsettled: named(unsettled), earlier: named(earlier) };
    const provider = new CloudControlProvider();
    provider.sleep = (ms: number) => {
      vi.setSystemTime(Date.now() + ms);
      return Promise.resolve();
    };
    name = 'new';
    tags = { ...kept, ...row.live };
    if (row.late) late = { until: Date.now() + 8_000, keys: ['k'] };
    const record = (properties: object, extra: object = {}): ResourceState =>
      ({
        physicalId: world.id,
        resourceType: world.type,
        provisionedBy: 'cc-api',
        properties,
        attributes: {},
        dependencies: [],
        ...extra,
      }) as ResourceState;
    const before = world.bag('old', { ...kept, ...row.restored });
    const attempted = world.bag('new', { ...kept, ...(row.attempted ?? { k: 'mine' }) });
    const op = {
      logicalId: 'R',
      changeType: 'UPDATE',
      resourceType: world.type,
      physicalId: world.id,
      provisionedBy: 'cc-api',
      previousState: record(before, row.earlier && { unsettledProperties: row.earlier }),
    };
    const ctx = {
      region: 'us-east-1',
      logger: { debug: vi.fn(), info: vi.fn(), warn, error: warn, setLevel: vi.fn() },
      providerRegistry: { getProviderFor: () => ({ provider, provisionedBy: 'cc-api' }) },
      recordEvent: vi.fn(),
    } as unknown as RollbackExecutorContext;
    if (row.completed) {
      const done = [op as unknown as CompletedOperation];
      const result = await replayRollback(done, { R: record(attempted) }, 'stack', ctx);
      expect(result.failures, JSON.stringify(warn.mock.calls)).toBe(0);
    } else {
      const state = {
        R: record(before, {
          ...(row.unsettled && { unsettledProperties: row.unsettled }),
          ...(row.added && { unsettledItems: { Tags: row.added } }),
        }),
      };
      const failed = {
        ...op,
        attemptedProperties: attempted,
        ...((row.marked || row.unsettled) && { ownUpdateMarked: true }),
      } as unknown as FailedOperation;
      const own = {
        names: new Set(row.unsettled),
        items: new Map([['Tags', new Set(row.added)]]),
        lateSuccess: false,
      };
      const options = row.sameRun ? { previousFromRecord: new Map([['R', own]]) } : {};
      const result = await replayFailedOperations([failed], state, 'stack', ctx, options as never);
      expect(result.failures, JSON.stringify(warn.mock.calls)).toBe(0);
    }
    expect(name).toBe('old');
    return warn.mock.calls.map(([message]) => String(message)).filter((m) => m.includes('no record that it added one'));
  }

  it.each(ROWS)('$who: $live -> $after', async (row) => {
    const said = await rollback(row);
    expect(tags).toEqual({ ...kept, ...row.after });
    expect(said).toHaveLength(row.says ? 1 : 0);
    if (row.says) {
      expect(said[0]).toContain('with the key k, but');
      // Never the value: it can be a secret.
      expect(said[0]).not.toContain('mine');
      expect(calls.filter((call) => call.startsWith('untag'))).toEqual([]);
    }
  });

  it.runIf(label.includes('Accelerator'))('names the tag when AWS cannot be read any more', async () => {
    listingFailsAfter = 1;
    const said = await rollback({ who: '', unsettled: ['Name'], live: {}, after: {}, says: true });
    expect(said).toHaveLength(1);
  });
});
