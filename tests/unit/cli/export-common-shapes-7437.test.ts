/**
 * go-to-k/cdkd#7437: `cdkd export` over everyday CDK shapes.
 *
 * - `AWS::Cognito::UserPoolClient`, `AWS::Cognito::UserPoolDomain` and
 *   `AWS::ApiGatewayV2::Authorizer` resolve their composite identifier from
 *   the physical id cdkd records, both segments bound;
 * - `AWS::SQS::QueuePolicy` / `AWS::SNS::TopicPolicy` (an SNS -> SQS
 *   subscription's queue policy) take the pre-delete + phase-2 re-CREATE path:
 *   the plan checks the record against the template, the pre-delete journals
 *   each queue's / topic's live policy before clearing it, and a failure puts
 *   it back.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const sqsSend = vi.hoisted(() => vi.fn<(cmd: unknown) => Promise<unknown>>());
const snsSend = vi.hoisted(() => vi.fn<(cmd: unknown) => Promise<unknown>>());
const clientRegions = vi.hoisted(() => [] as Array<string | undefined>);
vi.mock('@aws-sdk/client-sqs', () => {
  class Cmd {
    constructor(public input: Record<string, unknown>) {}
  }
  const named = (name: string) =>
    class extends Cmd {
      readonly cmdName = name;
    };
  return {
    SQSClient: class {
      constructor(cfg: { region?: string }) {
        clientRegions.push(cfg.region);
      }
      send = sqsSend;
    },
    GetQueueAttributesCommand: named('GetQueueAttributes'),
    SetQueueAttributesCommand: named('SetQueueAttributes'),
  };
});
vi.mock('@aws-sdk/client-sns', () => {
  class Cmd {
    constructor(public input: Record<string, unknown>) {}
  }
  const named = (name: string) =>
    class extends Cmd {
      readonly cmdName = name;
    };
  return {
    SNSClient: class {
      constructor(cfg: { region?: string }) {
        clientRegions.push(cfg.region);
      }
      send = snsSend;
    },
    GetTopicAttributesCommand: named('GetTopicAttributes'),
    SetTopicAttributesCommand: named('SetTopicAttributes'),
  };
});

import { buildImportPlan } from '../../../src/cli/commands/export/import-plan.js';
import { splitCompositePhysicalId } from '../../../src/cli/commands/export/composite-id-splitters.js';
import {
  deletesBeforePhase2,
  invokePreDeleteHandler,
  preDeleteStepLine,
  recreateConfirmNote,
  recreateHow,
  recreateSummary,
  resumePreDeleteBlock,
  preDeleteListingLines,
  preDeleteManualCommands,
} from '../../../src/cli/commands/export/pre-delete.js';
import {
  restorePreDeletedPolicies,
  type PreDeleteJournal,
} from '../../../src/cli/commands/export/pre-delete-restore.js';
import {
  phase2FailureError,
  preDeleteFailureError,
  putBackPreDeleted,
} from '../../../src/cli/commands/export/phase2-recovery.js';
import { preDeletedLine } from '../../../src/cli/commands/export/render.js';
import type { RecreateBeforePhase2Entry } from '../../../src/cli/commands/export/plan-types.js';
import type { StackState } from '../../../src/types/state.js';
import type { AwsClients } from '../../../src/utils/aws-clients.js';

type Sent = { cmdName: string; input: Record<string, unknown> };
const sqsSent = (): Sent[] => sqsSend.mock.calls.map((c) => c[0] as Sent);
const snsSent = (): Sent[] => snsSend.mock.calls.map((c) => c[0] as Sent);

const POOL = 'us-east-1_t1TBpabHO';
const CLIENT = '9fut2hkhdues45051mvms2os5';
const API = 'a1b2c3d4e5';
const AUTH = 'xyz789';
const QUEUE = 'https://sqs.us-west-2.amazonaws.com/123456789012/Q';
const QUEUE2 = 'https://sqs.us-west-2.amazonaws.com/123456789012/Q2';
const TOPIC = 'arn:aws:sns:us-west-2:123456789012:T';
const DOC = { Version: '2012-10-17', Statement: [{ Effect: 'Allow', Action: 'sqs:SendMessage' }] };
const LIVE = JSON.stringify(DOC);

beforeEach(() => {
  sqsSend.mockReset();
  snsSend.mockReset();
  clientRegions.length = 0;
});

// ─── composite identifiers ─────────────────────────────────────────────────

describe('Cognito / API Gateway v2 composite identifiers (go-to-k/cdkd#7437)', () => {
  it('UserPoolClient: the Cloud Control id splits into both fields, overlay narrowed to UserPoolId', () => {
    expect(
      splitCompositePhysicalId('AWS::Cognito::UserPoolClient', `${POOL}|${CLIENT}`, {
        UserPoolId: POOL,
      })
    ).toEqual({
      resourceIdentifier: { UserPoolId: POOL, ClientId: CLIENT },
      propertiesOverlay: { UserPoolId: POOL },
    });
  });

  it('UserPoolClient: a bare client id takes the pool from the recorded UserPoolId', () => {
    expect(
      splitCompositePhysicalId('AWS::Cognito::UserPoolClient', CLIENT, { UserPoolId: POOL })
        .resourceIdentifier
    ).toEqual({ UserPoolId: POOL, ClientId: CLIENT });
  });

  it.each([
    ['reversed segments', `${CLIENT}|${POOL}`, {}],
    ['a pool id where the client id goes', `${POOL}|${POOL}`, {}],
    ['a recorded UserPoolId the id does not carry', `${POOL}|${CLIENT}`, { UserPoolId: 'us-east-1_Other1' }],
    ['three segments', `${POOL}|${CLIENT}|x`, {}],
    ['a blank id', '  ', {}],
  ])('UserPoolClient refuses %s', (_label, id, props) => {
    expect(() =>
      splitCompositePhysicalId('AWS::Cognito::UserPoolClient', id, props as Record<string, unknown>)
    ).toThrow();
  });

  it('UserPoolDomain: prefix and custom domain both split; no overlay narrowing (Domain is writable)', () => {
    for (const domain of ['my-app-x1', 'auth.example.com']) {
      expect(
        splitCompositePhysicalId('AWS::Cognito::UserPoolDomain', `${POOL}|${domain}`, {
          UserPoolId: POOL,
        })
      ).toEqual({ resourceIdentifier: { UserPoolId: POOL, Domain: domain } });
    }
  });

  // Each shape bind on its own: the other checks pass these.
  it.each([
    ['a parent segment that is not a pool id', 'my-other-x1|my-app-x1'],
    ['a child segment that is not a domain', `${POOL}|us-east-1_Other1`],
  ])('UserPoolDomain refuses %s', (_label, id) => {
    expect(() => splitCompositePhysicalId('AWS::Cognito::UserPoolDomain', id, {})).toThrow(
      /not a UserPoolId and a Domain/
    );
  });

  it('accepts a Cognito composite with no recorded UserPoolId (the shapes bind it)', () => {
    expect(
      splitCompositePhysicalId('AWS::Cognito::UserPoolClient', `${POOL}|${CLIENT}`, {})
        .resourceIdentifier
    ).toEqual({ UserPoolId: POOL, ClientId: CLIENT });
  });

  it('accepts a pool id from a region whose prefix is longer than two letters', () => {
    expect(
      splitCompositePhysicalId('AWS::Cognito::UserPoolClient', `eusc-de-east-1_Abc123|${CLIENT}`, {})
        .resourceIdentifier.UserPoolId
    ).toBe('eusc-de-east-1_Abc123');
  });

  it('UserPoolDomain refuses reversed segments', () => {
    expect(() =>
      splitCompositePhysicalId('AWS::Cognito::UserPoolDomain', `my-app-x1|${POOL}`, {})
    ).toThrow(/not a UserPoolId and a Domain/);
  });

  it('Authorizer: the SDK provider bare id takes ApiId from the record, overlay narrowed to ApiId', () => {
    expect(
      splitCompositePhysicalId('AWS::ApiGatewayV2::Authorizer', AUTH, { ApiId: API })
    ).toEqual({
      resourceIdentifier: { ApiId: API, AuthorizerId: AUTH },
      propertiesOverlay: { ApiId: API },
    });
  });

  it("Authorizer: Cloud Control's '<AuthorizerId>|<ApiId>' splits in that order", () => {
    expect(
      splitCompositePhysicalId('AWS::ApiGatewayV2::Authorizer', `${AUTH}|${API}`, { ApiId: API })
        .resourceIdentifier
    ).toEqual({ ApiId: API, AuthorizerId: AUTH });
  });

  it.each([
    ['reversed segments', `${API}|${AUTH}`, { ApiId: API }],
    ['a composite with no recorded ApiId to bind it', `${AUTH}|${API}`, {}],
    ['a bare id equal to the ApiId', API, { ApiId: API }],
  ])('Authorizer refuses %s', (_label, id, props) => {
    expect(() =>
      splitCompositePhysicalId('AWS::ApiGatewayV2::Authorizer', id, props as Record<string, unknown>)
    ).toThrow();
  });
});

// ─── plan ──────────────────────────────────────────────────────────────────

const SCHEMAS: Record<string, { primaryIdentifier: string[] }> = {
  'AWS::Cognito::UserPool': { primaryIdentifier: ['/properties/UserPoolId'] },
  'AWS::Cognito::UserPoolClient': {
    primaryIdentifier: ['/properties/UserPoolId', '/properties/ClientId'],
  },
  'AWS::Cognito::UserPoolDomain': {
    primaryIdentifier: ['/properties/UserPoolId', '/properties/Domain'],
  },
  'AWS::ApiGatewayV2::Authorizer': {
    primaryIdentifier: ['/properties/AuthorizerId', '/properties/ApiId'],
  },
  'AWS::SQS::Queue': { primaryIdentifier: ['/properties/QueueUrl'] },
  'AWS::SNS::Topic': { primaryIdentifier: ['/properties/TopicArn'] },
};

function cfnClient(): AwsClients['cloudFormation'] {
  return {
    async send(cmd: { input?: { TypeName?: string } }) {
      const schema = SCHEMAS[cmd.input?.TypeName ?? ''];
      if (!schema) throw new Error(`no schema for ${cmd.input?.TypeName}`);
      return {
        Schema: JSON.stringify({ ...schema, handlers: { read: {} } }),
        ProvisioningType: 'FULLY_MUTABLE',
      };
    },
  } as unknown as AwsClients['cloudFormation'];
}

function state(
  resources: Record<
    string,
    {
      resourceType: string;
      physicalId: string;
      properties?: Record<string, unknown>;
      attributes?: Record<string, unknown>;
    }
  >
): StackState {
  const out: StackState['resources'] = {};
  for (const [id, r] of Object.entries(resources)) {
    out[id] = {
      physicalId: r.physicalId,
      resourceType: r.resourceType,
      properties: r.properties ?? {},
      attributes: r.attributes ?? {},
      dependencies: [],
    };
  }
  return { version: 18, stackName: 'S', resources: out, outputs: {}, lastModified: 0 } as StackState;
}

const queueRecords = () => ({
  Queue: { resourceType: 'AWS::SQS::Queue', physicalId: QUEUE },
  Policy: {
    resourceType: 'AWS::SQS::QueuePolicy',
    physicalId: QUEUE,
    properties: { Queues: [QUEUE], PolicyDocument: DOC },
    attributes: { 'cdkd:WrittenQueues': QUEUE },
  },
});

const queueTemplate = (queues: unknown) => ({
  Resources: {
    Queue: { Type: 'AWS::SQS::Queue', Properties: {} },
    Policy: { Type: 'AWS::SQS::QueuePolicy', Properties: { Queues: queues, PolicyDocument: DOC } },
  },
});

describe('buildImportPlan over the everyday shapes (go-to-k/cdkd#7437)', () => {
  it('imports a Cognito client and domain and an HTTP API authorizer: nothing blocked', async () => {
    const plan = await buildImportPlan(
      state({
        Pool: { resourceType: 'AWS::Cognito::UserPool', physicalId: POOL },
        Client: {
          resourceType: 'AWS::Cognito::UserPoolClient',
          physicalId: `${POOL}|${CLIENT}`,
          properties: { UserPoolId: POOL },
        },
        Domain: {
          resourceType: 'AWS::Cognito::UserPoolDomain',
          physicalId: `${POOL}|my-app-x1`,
          properties: { UserPoolId: POOL, Domain: 'my-app-x1' },
        },
        Jwt: {
          resourceType: 'AWS::ApiGatewayV2::Authorizer',
          physicalId: AUTH,
          properties: { ApiId: API },
        },
      }),
      {
        Resources: {
          Pool: { Type: 'AWS::Cognito::UserPool', Properties: {} },
          Client: { Type: 'AWS::Cognito::UserPoolClient', Properties: { UserPoolId: { Ref: 'Pool' } } },
          Domain: {
            Type: 'AWS::Cognito::UserPoolDomain',
            Properties: { UserPoolId: { Ref: 'Pool' }, Domain: 'my-app-x1' },
          },
          Jwt: { Type: 'AWS::ApiGatewayV2::Authorizer', Properties: { ApiId: API } },
        },
      },
      cfnClient(),
      'S'
    );
    expect(plan.blocked).toEqual([]);
    expect(plan.phase1Imports.map((e) => e.logicalId).sort()).toEqual([
      'Client',
      'Domain',
      'Jwt',
      'Pool',
    ]);
  });

  it('routes a queue policy whose queue the template names to the pre-delete list', async () => {
    const plan = await buildImportPlan(
      state(queueRecords()),
      queueTemplate([{ Ref: 'Queue' }]),
      cfnClient(),
      'S',
      { recreateImportUnsupported: true }
    );
    expect(plan.blocked).toEqual([]);
    expect(plan.recreateBeforePhase2.map((e) => e.logicalId)).toEqual(['Policy']);
    expect(plan.recreateBeforePhase2[0]!.unconfirmedTargets).toBeUndefined();
    expect(plan.phase1Imports.map((e) => e.logicalId)).toEqual(['Queue']);
  });

  it('routes a topic policy the same way', async () => {
    const plan = await buildImportPlan(
      state({
        Topic: { resourceType: 'AWS::SNS::Topic', physicalId: TOPIC },
        TPolicy: {
          resourceType: 'AWS::SNS::TopicPolicy',
          physicalId: TOPIC,
          properties: { Topics: [TOPIC], PolicyDocument: DOC },
        },
      }),
      {
        Resources: {
          Topic: { Type: 'AWS::SNS::Topic', Properties: {} },
          TPolicy: {
            Type: 'AWS::SNS::TopicPolicy',
            Properties: { Topics: [{ Ref: 'Topic' }], PolicyDocument: DOC },
          },
        },
      },
      cfnClient(),
      'S',
      { recreateImportUnsupported: true }
    );
    expect(plan.blocked).toEqual([]);
    expect(plan.recreateBeforePhase2.map((e) => e.logicalId)).toEqual(['TPolicy']);
  });

  it('blocks, with the diff and the deploy, a recorded queue the template does not name back', async () => {
    const plan = await buildImportPlan(
      state(queueRecords()),
      queueTemplate([QUEUE2]),
      cfnClient(),
      'S',
      { recreateImportUnsupported: true, rootStackName: 'S' }
    );
    expect(plan.recreateBeforePhase2).toEqual([]);
    expect(plan.blocked).toHaveLength(1);
    expect(plan.blocked[0]!.reason).toMatch(/which the template's Queues does not name/);
    expect(plan.blocked[0]!.checkFirst).toMatch(/^cdkd diff/);
    expect(plan.blocked[0]!.repair).toMatch(/^cdkd deploy/);
  });

  it("reads the queues a record wrote from its written-set attribute too, as the provider's delete does", async () => {
    const records = queueRecords();
    records.Policy.attributes = { 'cdkd:WrittenQueues': `${QUEUE},${QUEUE2}` };
    const plan = await buildImportPlan(
      state(records),
      queueTemplate([{ Ref: 'Queue' }]),
      cfnClient(),
      'S',
      { recreateImportUnsupported: true }
    );
    expect(plan.recreateBeforePhase2).toEqual([]);
    expect(plan.blocked[0]!.reason).toContain(QUEUE2);
  });

  it('blocks a second record writing the same queue (one policy per queue)', async () => {
    const records = {
      ...queueRecords(),
      Policy2: {
        resourceType: 'AWS::SQS::QueuePolicy',
        physicalId: QUEUE,
        properties: { Queues: [QUEUE], PolicyDocument: DOC },
      },
    };
    const template = queueTemplate([{ Ref: 'Queue' }]);
    (template.Resources as Record<string, unknown>)['Policy2'] = template.Resources.Policy;
    const plan = await buildImportPlan(state(records), template, cfnClient(), 'S', {
      recreateImportUnsupported: true,
    });
    expect(plan.recreateBeforePhase2).toEqual([]);
    expect(plan.blocked.map((b) => b.logicalId).sort()).toEqual(['Policy', 'Policy2']);
    expect(plan.blocked[0]!.reason).toMatch(/holds only one policy/);
    expect(plan.blocked[0]!.manual).toBe(true);
  });

  it('marks a queue the template names through a value cdkd cannot resolve, and proceeds', async () => {
    const plan = await buildImportPlan(
      state(queueRecords()),
      queueTemplate([{ 'Fn::ImportValue': 'QueueUrlExport' }]),
      cfnClient(),
      'S',
      { recreateImportUnsupported: true }
    );
    expect(plan.blocked).toEqual([]);
    const entry = plan.recreateBeforePhase2[0]!;
    expect(entry.unconfirmedTargets).toEqual([QUEUE]);
    expect(preDeleteListingLines(entry).join('\n')).toMatch(
      /phase 2 cannot be confirmed to write it back to queue/
    );
  });

  it('marks the queues when the template gives Queues as one non-list value, and proceeds', async () => {
    const plan = await buildImportPlan(
      state(queueRecords()),
      queueTemplate({ 'Fn::Split': [',', 'a,b'] }),
      cfnClient(),
      'S',
      { recreateImportUnsupported: true }
    );
    expect(plan.blocked).toEqual([]);
    expect(plan.recreateBeforePhase2[0]!.unconfirmedTargets).toEqual([QUEUE]);
  });

  it('blocks a record naming no queue URL, with a re-import repair', async () => {
    const records = queueRecords();
    records.Policy = { ...records.Policy, physicalId: 'MyStack-Policy-ABC', properties: { Queues: [], PolicyDocument: DOC }, attributes: {} } as never;
    const plan = await buildImportPlan(state(records), queueTemplate([{ Ref: 'Queue' }]), cfnClient(), 'S', {
      recreateImportUnsupported: true,
    });
    expect(plan.blocked[0]!.reason).toMatch(/does not name the queue URLs it wrote/);
    expect(plan.blocked[0]!.repair).toMatch(/^cdkd import/);
  });

  it('--no-recreate-import-unsupported blocks a queue policy instead', async () => {
    const plan = await buildImportPlan(
      state(queueRecords()),
      queueTemplate([{ Ref: 'Queue' }]),
      cfnClient(),
      'S',
      { recreateImportUnsupported: false }
    );
    expect(plan.recreateBeforePhase2).toEqual([]);
    expect(plan.blocked[0]!.reason).toMatch(/--no-recreate-import-unsupported/);
  });
});

// ─── pre-delete ────────────────────────────────────────────────────────────

const queueEntry = (): RecreateBeforePhase2Entry => ({
  logicalId: 'Policy',
  resourceType: 'AWS::SQS::QueuePolicy',
  physicalId: QUEUE,
  properties: { Queues: [QUEUE, QUEUE2], PolicyDocument: DOC },
  attributes: { 'cdkd:WrittenQueues': `${QUEUE},${QUEUE2}` },
});

describe('the queue / topic policy step between the phases (go-to-k/cdkd#7437)', () => {
  // Phase 2's CREATE overwrites a queue's / topic's policy in place (measured
  // live), so the step only reads and journals it: it never writes.
  const writes = (): Sent[] =>
    [...sqsSent(), ...snsSent()].filter((c) => c.cmdName.startsWith('Set'));

  it("reads and journals each queue's policy, in the queue's region, and deletes nothing", async () => {
    sqsSend.mockImplementation(async (cmd) =>
      (cmd as Sent).cmdName === 'GetQueueAttributes'
        ? (cmd as Sent).input['QueueUrl'] === QUEUE
          ? { Attributes: { Policy: LIVE } }
          : { Attributes: {} }
        : {}
    );
    const journal: PreDeleteJournal = [];
    await invokePreDeleteHandler('AWS::SQS::QueuePolicy', queueEntry(), journal);
    expect(sqsSent().map((c) => [c.cmdName, c.input['QueueUrl']])).toEqual([
      ['GetQueueAttributes', QUEUE],
      ['GetQueueAttributes', QUEUE2],
    ]);
    expect(writes()).toEqual([]);
    // A queue with no policy has nothing to put back.
    expect(journal).toEqual([{ logicalId: 'Policy', kind: 'queue', target: QUEUE, document: LIVE }]);
    expect(new Set(clientRegions)).toEqual(new Set(['us-west-2']));
  });

  it('sends nothing without a journal (the plan-parity callers)', async () => {
    await invokePreDeleteHandler('AWS::SQS::QueuePolicy', queueEntry());
    expect(sqsSent()).toEqual([]);
  });

  it('falls back to the recorded document when the read is denied', async () => {
    sqsSend.mockImplementation(async (cmd) => {
      if ((cmd as Sent).cmdName === 'GetQueueAttributes') {
        throw Object.assign(new Error('denied'), { name: 'AccessDenied' });
      }
      return {};
    });
    const journal: PreDeleteJournal = [];
    await invokePreDeleteHandler('AWS::SQS::QueuePolicy', queueEntry(), journal);
    expect(journal.map((j) => ('document' in j ? j.document : undefined))).toEqual([LIVE, LIVE]);
  });

  it('refuses before phase 2 on a read failure other than a denial', async () => {
    sqsSend.mockImplementation(async (cmd) => {
      if ((cmd as Sent).cmdName === 'GetQueueAttributes') {
        throw Object.assign(new Error('slow down'), { name: 'Throttling' });
      }
      return {};
    });
    await expect(
      invokePreDeleteHandler('AWS::SQS::QueuePolicy', queueEntry(), [])
    ).rejects.toThrow(/could not use the copy cdkd state records/);
    expect(writes()).toEqual([]);
  });

  const topicEntry = (): RecreateBeforePhase2Entry => ({
    logicalId: 'TPolicy',
    resourceType: 'AWS::SNS::TopicPolicy',
    physicalId: TOPIC,
    properties: { Topics: [TOPIC], PolicyDocument: DOC },
  });

  it("journals a topic's live policy in the topic's region and writes nothing", async () => {
    snsSend.mockImplementation(async (cmd) =>
      (cmd as Sent).cmdName === 'GetTopicAttributes' ? { Attributes: { Policy: LIVE } } : {}
    );
    const journal: PreDeleteJournal = [];
    await invokePreDeleteHandler('AWS::SNS::TopicPolicy', topicEntry(), journal);
    expect(journal).toEqual([{ logicalId: 'TPolicy', kind: 'topic', target: TOPIC, document: LIVE }]);
    expect(snsSent().map((c) => [c.cmdName, c.input['TopicArn']])).toEqual([
      ['GetTopicAttributes', TOPIC],
    ]);
    expect(new Set(clientRegions)).toEqual(new Set(['us-west-2']));
  });

  it('falls back to the recorded document when the topic read is denied (SNS AuthorizationError)', async () => {
    snsSend.mockImplementation(async (cmd) => {
      if ((cmd as Sent).cmdName === 'GetTopicAttributes') {
        throw Object.assign(new Error('denied'), { name: 'AuthorizationErrorException' });
      }
      return {};
    });
    const journal: PreDeleteJournal = [];
    await invokePreDeleteHandler('AWS::SNS::TopicPolicy', topicEntry(), journal);
    expect(journal.map((j) => ('document' in j ? j.document : undefined))).toEqual([LIVE]);
  });

  it.each([
    ['queue', 'QueueDoesNotExist'],
    ['topic', 'NotFoundException'],
  ])('journals nothing and does not fail for a %s already gone', async (kind, name) => {
    const gone = async () => {
      throw Object.assign(new Error('gone'), { name });
    };
    sqsSend.mockImplementation(gone);
    snsSend.mockImplementation(gone);
    const journal: PreDeleteJournal = [];
    await invokePreDeleteHandler(
      kind === 'queue' ? 'AWS::SQS::QueuePolicy' : 'AWS::SNS::TopicPolicy',
      kind === 'queue' ? queueEntry() : topicEntry(),
      journal
    );
    expect(journal).toEqual([]);
  });

  it('the plan says nothing is deleted and lists the queues / topics, with no by-hand delete', () => {
    const queueLines = preDeleteListingLines(queueEntry()).join('\n');
    expect(queueLines).toContain("nothing is deleted: phase 2's CREATE replaces the policy of queue");
    expect(queueLines).toContain(QUEUE2);
    expect(preDeleteListingLines(topicEntry()).join('\n')).toContain(
      `replaces the policy of topic ${TOPIC} in place`
    );
    expect(preDeleteManualCommands([queueEntry(), topicEntry()])).toEqual([]);
  });
});

describe('putting a queue / topic policy back (go-to-k/cdkd#7437)', () => {
  const journal: PreDeleteJournal = [
    { logicalId: 'Policy', kind: 'queue', target: QUEUE, document: LIVE },
    { logicalId: 'TPolicy', kind: 'topic', target: TOPIC, document: LIVE },
  ];

  it('writes each journaled document back as the one policy of its queue or topic', async () => {
    sqsSend.mockResolvedValue({});
    snsSend.mockResolvedValue({});
    const outcome = await restorePreDeletedPolicies(journal);
    expect(outcome.failed).toEqual([]);
    expect(outcome.restored).toHaveLength(2);
    expect(sqsSent()).toEqual([
      expect.objectContaining({
        cmdName: 'SetQueueAttributes',
        input: { QueueUrl: QUEUE, Attributes: { Policy: LIVE } },
      }),
    ]);
    expect(snsSent()).toEqual([
      expect.objectContaining({
        cmdName: 'SetTopicAttributes',
        input: { TopicArn: TOPIC, AttributeName: 'Policy', AttributeValue: LIVE },
      }),
    ]);
    expect(clientRegions).toEqual(['us-west-2', 'us-west-2']);
  });

  const cfnWithStatuses = (statuses: string[]): AwsClients['cloudFormation'] => {
    let i = 0;
    return {
      send: vi.fn(async () => ({
        Stacks: [{ StackStatus: statuses[Math.min(i++, statuses.length - 1)] }],
      })),
    } as unknown as AwsClients['cloudFormation'];
  };

  it('after UPDATE_ROLLBACK_FAILED, words the put-back for the queues and topics it holds', async () => {
    const out = await putBackPreDeleted({
      journal,
      recreate: [queueEntry()],
      stack: { cfnClient: cfnWithStatuses(['UPDATE_ROLLBACK_FAILED']), cfnStackName: 'S' },
      restore: (async (j: readonly unknown[]) => ({ restored: [...j], failed: [] })) as never,
    });
    expect(out.text).toContain('cdkd put back the 2 policy(ies) the export removed');
    expect(out.text).toContain('so those queues and topics keep their permissions');
    expect(out.text).toContain("so nothing needs deleting before re-running it by hand");
    expect(out.text).toContain('on these same queues and topics, so check them again');
  });

  it('says which queues stay without a policy when the stack does not settle', async () => {
    const restore = vi.fn();
    const out = await putBackPreDeleted({
      journal: journal.slice(0, 1),
      recreate: [queueEntry()],
      stack: {
        cfnClient: cfnWithStatuses(['UPDATE_ROLLBACK_IN_PROGRESS']),
        cfnStackName: 'S',
        settle: { maxWaitMs: 0, sleep: async () => {} },
      },
      restore: restore as never,
    });
    expect(restore).not.toHaveBeenCalled();
    expect(out.text).toContain('cdkd did NOT put back the 1 policy(ies) phase 2 replaced');
    expect(out.text).toContain('Those queues may be WITHOUT the policies now');
    expect(out.text).toContain('put back each one from the PolicyDocument');
  });

  it('keeps the IAM wording, names included, for an inline-policy-only journal', async () => {
    const out = await putBackPreDeleted({
      journal: [{ logicalId: 'P', kind: 'role', principal: 'R', policyName: 'Pol', document: LIVE }],
      recreate: [],
      stack: { cfnClient: cfnWithStatuses(['UPDATE_ROLLBACK_FAILED']), cfnStackName: 'S' },
      restore: (async (j: readonly unknown[]) => ({ restored: [...j], failed: [] })) as never,
    });
    expect(out.text).toContain('cdkd put back the 1 inline policy attachment(s)');
    expect(out.text).toContain('so those principals keep their permissions');
    expect(out.text).toContain('created, under these same names, so check');
  });

  it('a failed phase 2 that put back only queue / topic policies asks for no delete before the re-run', () => {
    const err = phase2FailureError({
      err: new Error('boom'),
      cfnStackName: 'S',
      phase2Creates: 0,
      recreate: [queueEntry()],
      putBack: { text: '', restored: 1 },
      orphan: { note: '', command: 'cdkd state orphan S' },
    });
    expect(err.message).toContain('Re-run the phase 2 UPDATE manually with the full synth template:');
    expect(err.message).not.toContain('right after deleting');
  });

  it('before phase 2 (no stack) puts back no queue / topic policy: it was only read', async () => {
    const restore = vi.fn(async (j: readonly unknown[]) => ({ restored: [...j], failed: [] }));
    const out = await putBackPreDeleted({ journal, recreate: [queueEntry()], restore: restore as never });
    expect(restore).not.toHaveBeenCalled();
    expect(out).toEqual({ text: '', restored: 0 });
  });

  it('a failed queue-policy read names the SQS / SNS read permissions, and asks for no delete', () => {
    const err = preDeleteFailureError({
      entry: queueEntry(),
      err: Object.assign(new Error('denied'), { name: 'AccessDenied' }),
      cfnStackName: 'S',
      recreate: [queueEntry()],
      putBack: { text: '', restored: 0 },
      orphan: { note: '', command: 'cdkd state orphan S' },
    });
    expect(err.message).toContain('sqs:GetQueueAttributes or sns:GetTopicAttributes');
    expect(err.message).toContain("a queue's or topic's policy needs no delete");
    expect(err.message).not.toContain('aws sqs');
    // No empty by-hand delete step for a queue-only export.
    expect(err.message).not.toContain('one per entry in the pre-delete list');
    expect(err.message).toContain('  3. Once phase 2 succeeds');
  });

  it('names a queue it could not put back', async () => {
    const out = await putBackPreDeleted({
      journal: journal.slice(0, 1),
      recreate: [queueEntry()],
      stack: { cfnClient: cfnWithStatuses(['UPDATE_ROLLBACK_COMPLETE']), cfnStackName: 'S' },
      restore: (async () => ({
        restored: [],
        failed: [{ entry: journal[0]!, reason: 'AccessDenied' }],
      })) as never,
    });
    expect(out.text).toContain(`could NOT put back the policy of queue ${QUEUE} (AccessDenied)`);
    // Worded for the kinds the journal holds: a queue only.
    expect(out.text).toContain('Those queues are WITHOUT the policy');
  });
});

describe('the plan, prompt and progress lines say only an IAM policy is deleted (go-to-k/cdkd#7437)', () => {
  const iam = { logicalId: 'Pol', resourceType: 'AWS::IAM::Policy' };
  const queue = { logicalId: 'QPol', resourceType: 'AWS::SQS::QueuePolicy' };
  const topic = { logicalId: 'TPol', resourceType: 'AWS::SNS::TopicPolicy' };

  it('deletes only an IAM policy before phase 2', () => {
    expect(deletesBeforePhase2(iam.resourceType)).toBe(true);
    expect(deletesBeforePhase2(queue.resourceType)).toBe(false);
    expect(deletesBeforePhase2(topic.resourceType)).toBe(false);
  });

  it.each([
    [[iam], 'after cdkd deletes the AWS-side resource'],
    [[queue, topic], 'in place, with nothing deleted first'],
    [[iam, queue], 'an IAM policy after cdkd deletes it, a queue or topic policy in place'],
  ])('heads the plan for %j', (rows, text) => {
    expect(recreateHow(rows)).toBe(text);
  });

  it('counts only the IAM rows in the DELETE sentence of the confirmation', () => {
    expect(recreateConfirmNote([iam], 'T')).toBe(
      ' cdkd will also DELETE 1 AWS resource(s) between phases so CFn can re-CREATE them in ' +
        'phase 2 (brief unavailability window — T).'
    );
    const mixed = recreateConfirmNote([iam, queue, topic], 'T');
    expect(mixed).toContain('cdkd will also DELETE 1 AWS resource(s)');
    expect(mixed).toContain('Phase 2 will also re-CREATE 2 queue or topic policy(ies) in place');
    const onlyQueue = recreateConfirmNote([queue], 'T');
    expect(onlyQueue).not.toContain('DELETE');
    expect(onlyQueue).not.toContain('unavailability');
    expect(recreateConfirmNote([], 'T')).toBe('');
  });

  it('announces a read, not a pre-delete, for a queue / topic policy, and the IAM line unchanged', () => {
    expect(preDeleteStepLine(iam)).toBe(
      'Pre-deleting AWS resource for Pol (AWS::IAM::Policy) so CFn can re-CREATE in phase 2...'
    );
    expect(preDeleteStepLine(queue)).toMatch(/^Reading the policy of QPol \(AWS::SQS::QueuePolicy\)/);
    expect(preDeleteStepLine(queue)).not.toContain('Pre-deleting');
  });

  it('counts the nested plan rows by how they are re-created', () => {
    expect(recreateSummary([iam])).toBe('1 pre-delete + re-CREATE');
    expect(recreateSummary([queue, topic])).toBe('2 re-CREATE');
    expect(recreateSummary([iam, queue])).toBe('2 re-CREATE (1 pre-deleted first)');
  });

  it('asks for no by-hand delete before a nested stack phase 2 that has only queue / topic policies', () => {
    expect(resumePreDeleteBlock([queue, topic])).toBe('');
    expect(resumePreDeleteBlock([])).toBe('');
    expect(
      resumePreDeleteBlock([{ ...iam, physicalId: 'p', properties: { Roles: ['R'] } }])
    ).toContain("Before this stack's phase 2, delete its IMPORT-unsupported resources by hand");
  });

  it('reports a read, not a delete, for a queue / topic policy row', () => {
    expect(preDeletedLine('abc')).toBe('✓ deleted abc');
    expect(preDeletedLine('abc', true)).toBe('✓ read the policy of abc (phase 2 replaces it in place)');
  });
});
