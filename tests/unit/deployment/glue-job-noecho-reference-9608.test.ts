/**
 * go-to-k/cdkd#9608: a NoEcho parameter that holds a secret reference is recorded as `***`, and an
 * update of the job shows the provider today's value for it. A tag-only deploy still sends the job
 * that value.
 */
import { createHmac } from 'node:crypto';
import { GetJobCommand, GetTagsCommand, TagResourceCommand, UpdateJobCommand } from '@aws-sdk/client-glue';
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

vi.mock('../../../src/utils/logger.js', () => {
  const logger = { setLevel: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: () => logger };
  return { getLogger: () => logger };
});
const aws = vi.hoisted(() => ({
  value: '',
  config: { region: () => Promise.resolve('us-east-1') },
  sm: async (): Promise<unknown> => ({
    SecretString: JSON.stringify({ long: aws.value }),
    VersionId: '11111111-2222-3333-4444-555555555555',
  }),
}));
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    sts: { send: vi.fn().mockResolvedValue({ Account: '123456789012' }) },
    secretsManager: { send: aws.sm, config: aws.config },
  }),
}));
vi.mock('@aws-sdk/client-cloudformation', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  CloudFormationClient: class {
    send = () => Promise.reject(new Error('DescribeType unavailable in this test'));
  },
}));
vi.mock('@aws-sdk/client-secrets-manager', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  SecretsManagerClient: class {
    config = aws.config;
    send = aws.sm;
    destroy(): void {}
  },
}));
const kms = vi.hoisted(() => ({ usable: true }));
vi.mock('@aws-sdk/client-kms', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  KMSClient: class {
    async send(command: { input: { Message: Uint8Array } }): Promise<unknown> {
      if (!kms.usable) throw Object.assign(new Error('no'), { name: 'AccessDeniedException' });
      return {
        KeyId: 'arn:aws:kms:us-east-1:123456789012:key/11111111-2222-3333-4444-555555555555',
        Mac: new Uint8Array(createHmac('sha256', 'key').update(command.input.Message).digest()),
      };
    }
    destroy(): void {}
  },
}));
vi.mock('../../../src/provisioning/create-only-properties.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getCreateOnlyPropertyPaths: async () => [['Name']],
}));

import { clearRecordedSecretExpressions } from '../../../src/deployment/secret-redaction.js';
import { GlueJobProvider } from '../../../src/provisioning/providers/glue-provider.js';
import type { StackState } from '../../../src/types/state.js';
import { deployOnce, SECRET, type Bag } from './_held-reference-harness.js';

const OLD = 'old-password-31c7';
const CURRENT = 'current-password-5f0a';

let job: Bag | undefined;
let tags: Record<string, string>;
let updates: number;

function glue(): GlueJobProvider {
  const provider = new GlueJobProvider();
  provider.client = {
    config: aws.config,
    send: async (command: unknown): Promise<unknown> => {
      if (command instanceof GetJobCommand) return { Job: structuredClone(job) };
      if (command instanceof GetTagsCommand) return { Tags: { ...tags } };
      if (command instanceof UpdateJobCommand) {
        updates++;
        job = { ...job, ...(command.input.JobUpdate as Bag) };
      } else if (command instanceof TagResourceCommand) {
        tags = { ...tags, ...command.input.TagsToAdd };
      } else {
        const { Tags: created, ...rest } = (command as { input: Bag }).input;
        job = rest;
        tags = { ...(created as Record<string, string>) };
        return { Name: rest['Name'] };
      }
      return {};
    },
  } as never;
  provider.createClient = provider.client;
  provider.cachedAccountId = '123456789012';
  return provider;
}

/** A masked `Name`, which only a replacement changes, makes the engine read the job and settle the rest. */
let name: unknown;
const template = (text: string, color: string): Bag => ({
  Parameters: {
    P: { Type: 'String', NoEcho: true, Default: text },
    N: { Type: 'String', NoEcho: true, Default: 'job-1' },
  },
  Resources: {
    Job: {
      Type: 'AWS::Glue::Job',
      Properties: {
        Name: name,
        Role: 'arn:aws:iam::123456789012:role/r',
        Command: { Name: 'glueetl', ScriptLocation: 's3://b/x.py', PythonVersion: '3' },
        GlueVersion: '5.0',
        DefaultArguments: { '--password': { Ref: 'P' } },
        Tags: { color },
      },
    },
  },
});

async function deploy(text: string, color: string, from?: StackState) {
  clearRecordedSecretExpressions();
  const run = await deployOnce({
    template: template(text, color),
    ...(from !== undefined && { resources: from.resources, outputs: from.outputs }),
    options: { captureObservedState: true },
    provider: glue(),
  });
  expect(run.thrown).toBeUndefined();
  return run;
}

beforeEach(() => {
  updates = 0;
  job = undefined;
});

describe.each([
  { usable: true, named: 'job-1' },
  { usable: false, named: 'job-1' },
  { usable: true, named: { Ref: 'N' } },
  { usable: false, named: { Ref: 'N' } },
])('a tag-only deploy after the secret rotated, KMS usable: $usable, name $named', ({ usable, named }) => {
  it.each([
    ['the reference', SECRET],
    ['a text around the reference', `pre-${SECRET}-post`],
  ])('the NoEcho parameter holds %s', async (_name, text) => {
    kms.usable = usable;
    name = named;
    aws.value = OLD;
    const first = await deploy(text, 'red');
    expect(job?.['DefaultArguments']).toEqual({ '--password': text.replace(SECRET, OLD) });
    expect(first.after.resources['Job']!.properties['DefaultArguments']).toEqual({ '--password': '***' });

    aws.value = CURRENT;
    const second = await deploy(text, 'blue', first.after);
    expect(tags).toEqual({ color: 'blue' });
    expect(updates).toBe(1);
    expect(job?.['DefaultArguments']).toEqual({ '--password': text.replace(SECRET, CURRENT) });
    for (const run of [first, second]) {
      for (const plaintext of [OLD, CURRENT]) {
        expect(JSON.stringify([run.saved, run.journal])).not.toContain(plaintext);
      }
    }
  });
});
