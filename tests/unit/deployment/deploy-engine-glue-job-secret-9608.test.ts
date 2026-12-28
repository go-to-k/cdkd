/**
 * go-to-k/cdkd#9608: a tag-only deploy of a Glue job that holds a secret sends the job its current
 * value, and the state never holds the value AWS held before.
 */
import { GetJobCommand, GetTagsCommand, TagResourceCommand, UpdateJobCommand } from '@aws-sdk/client-glue';
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

vi.mock('../../../src/utils/aws-clients.js', async (importOriginal) =>
  (await import('./_inert-cloudformation-client.js')).withInertCloudFormationClient(importOriginal)
);
vi.mock('../../../src/utils/logger.js', () => {
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: () => logger };
  return { getLogger: () => logger };
});

const REF = '{{resolve:secretsmanager:prod/db:SecretString:password}}';
const OLD = 'old-password-31c7';
const OUTSIDE = 'outside-password-88e2';
const CURRENT = vi.hoisted(() => 'current-password-5f0a');

vi.mock('@aws-sdk/client-secrets-manager', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-secrets-manager')>()),
  SecretsManagerClient: class {
    config = { region: async () => 'us-east-1' };
    middlewareStack = { add: () => undefined, use: () => undefined };
    send = async (): Promise<unknown> => ({ SecretString: JSON.stringify({ password: CURRENT }) });
  },
}));

import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { GlueJobProvider } from '../../../src/provisioning/providers/glue-provider.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceChange, StackState } from '../../../src/types/state.js';

type Bag = Record<string, unknown>;
const STACK = 'glue-secret';
const ID = 'Job';
const TYPE = 'AWS::Glue::Job';
const FORMS = {
  'a whole-value reference': (value: string) => value,
  'an embedded reference': (value: string) => `jdbc:postgresql://u:${value}@h/db`,
};
const bag = (argument: string, color: string): Bag => ({
  Name: 'job-1',
  Role: 'arn:aws:iam::123456789012:role/r',
  Command: { Name: 'glueetl', ScriptLocation: 's3://b/x.py', PythonVersion: '3' },
  GlueVersion: '5.0',
  DefaultArguments: { '--url': argument },
  Tags: { color },
});

let job: Bag;
let tags: Record<string, string>;
let updates: Bag[];
let saved: StackState[];

function glue(): GlueJobProvider {
  const provider = new GlueJobProvider();
  provider.client = {
    config: { region: async () => 'us-east-1' },
    send: async (command: unknown): Promise<unknown> => {
      if (command instanceof GetJobCommand) return { Job: structuredClone(job) };
      if (command instanceof GetTagsCommand) return { Tags: { ...tags } };
      if (command instanceof UpdateJobCommand) {
        updates.push(command.input.JobUpdate as Bag);
        job = { ...job, ...(command.input.JobUpdate as Bag) };
      }
      if (command instanceof TagResourceCommand) tags = { ...tags, ...command.input.TagsToAdd };
      return {};
    },
  } as never;
  provider.cachedAccountId = '123456789012';
  return provider;
}

async function deployTag(form: (value: string) => string): Promise<StackState> {
  const provider = glue();
  const recorded = bag(form(REF), 'red');
  const observed = { ...((await provider.readCurrentState!('job-1', ID, TYPE, recorded)) as Bag) };
  observed['DefaultArguments'] = { '--url': form(REF) };
  const desired = bag(form(REF), 'blue');
  const state: StackState = {
    version: 9,
    region: 'us-east-1',
    stackName: STACK,
    resources: {
      [ID]: { physicalId: 'job-1', resourceType: TYPE, properties: recorded, observedProperties: observed, attributes: {}, dependencies: [] },
    },
    outputs: {},
    lastModified: 1,
  };
  const change: ResourceChange = {
    logicalId: ID,
    changeType: 'UPDATE',
    resourceType: TYPE,
    currentProperties: recorded,
    desiredProperties: desired,
    propertyChanges: [
      { path: 'Tags', oldValue: recorded['Tags'], newValue: desired['Tags'], requiresReplacement: false },
    ],
  };
  const template: CloudFormationTemplate = { Resources: { [ID]: { Type: TYPE, Properties: desired } } };
  const engine = new DeployEngine(
    {
      listStacks: async () => [],
      getState: async () => ({ state, etag: 'e' }),
      saveState: async (_stack: string, _region: string, next: StackState) => {
        saved.push(structuredClone(next));
        return 'e2';
      },
      loadRollbackJournal: async () => null,
      purgeRollbackJournalVersions: async () => undefined,
      rollbackJournalReadAbsent: () => false,
      warmConnections: async () => undefined,
      appendRollbackJournalSegment: async () => undefined,
      popRollbackJournalSegment: async () => undefined,
      deleteRollbackJournal: async () => undefined,
    } as never,
    { acquireLockWithRetry: async () => true, listRetiringExports: async () => undefined, releaseLock: async () => undefined } as never,
    { buildGraph: () => ({}), getExecutionLevels: () => [[ID]], getDirectDependencies: () => [] } as never,
    {
      calculateDiff: async () => new Map([[ID, change]]),
      hasChanges: () => true,
      filterByType: (changes: Map<string, ResourceChange>, type: string) =>
        [...changes.values()].filter((c) => c.changeType === type),
    } as never,
    {
      hasProvider: () => true,
      getProvider: () => provider,
      getProviderFor: () => ({ provider, provisionedBy: 'sdk' }),
      getRegisteredTypes: () => [],
      validateResourceTypes: () => undefined,
      validateResourceProperties: () => undefined,
      getAllowedUnsupportedProperties: () => new Set<string>(),
    } as never,
    { dryRun: false, captureObservedState: true },
    'us-east-1'
  );
  await engine.deploy(STACK, template);
  return saved.at(-1)!;
}

beforeEach(() => {
  updates = [];
  saved = [];
  tags = { color: 'red' };
});

describe.each(Object.keys(FORMS) as (keyof typeof FORMS)[])('a tag-only deploy of a job with %s', (name) => {
  const form = FORMS[name];
  it.each([
    ['rotated since', OLD],
    ['edited outside cdkd', OUTSIDE],
    ['unchanged', CURRENT],
  ])('%s', async (_how, held) => {
    job = { ...bag(form(held), 'red') };
    const state = await deployTag(form);
    expect(tags).toEqual({ color: 'blue' });
    expect(updates).toHaveLength(1);
    expect(job['DefaultArguments']).toEqual({ '--url': form(CURRENT) });
    const record = state.resources[ID]!;
    expect(record.properties['DefaultArguments']).toEqual({ '--url': form(REF) });
    expect(record.observedProperties!['DefaultArguments']).toEqual({ '--url': form(REF) });
    for (const plaintext of [OLD, OUTSIDE, CURRENT]) expect(JSON.stringify(saved)).not.toContain(plaintext);
  });
});
