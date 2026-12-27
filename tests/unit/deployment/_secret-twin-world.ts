/**
 * The whole CLI over an in-memory AWS: the commands, synthesis of a written cloud assembly, engine,
 * providers, state backend and logger are the real ones; only `send` of the AWS SDK clients is fake.
 * Each command runs in a fresh module graph, as each is its own process.
 */
import { createHmac } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { S3Client } from '@aws-sdk/client-s3';
import { vi } from 'vite-plus/test';
import { JournalS3, type Proc } from '../state/_journal-s3.js';

export type Json = Record<string, unknown>;
export const ACCOUNT = '123456789012';
export const REGION = 'us-east-1';
export const HANDLER = `arn:aws:lambda:${REGION}:${ACCOUNT}:function:handler`;
const BUCKET = 'twin-state';
const KEY_ARN = `arn:aws:kms:${REGION}:${ACCOUNT}:key/11111111-2222-3333-4444-555555555555`;

interface Command {
  constructor: { name: string };
  input: Json;
}
/** What a custom resource handler answers; a string is the message it fails with. */
export type Answer = (properties: Json) => { Data?: Json; NoEcho?: boolean; Reason?: string } | string;

/** How much faster than real time a command's clock runs: some paths wait for a minute. */
const SPEED = 200;

export interface Result {
  readonly lines: string[];
  readonly exitCode: number;
}

export const SERVICE = 'AWS::AppRunner::Service';
const arnOf = (name: string): string =>
  `arn:aws:apprunner:${REGION}:${ACCOUNT}:service/${name}/00000000000000000000000000000001`;
const READ_ONLY = ['ServiceArn', 'ServiceId', 'ServiceUrl', 'Status'];
const SCHEMA = JSON.stringify({
  typeName: SERVICE,
  properties: {
    ServiceName: { type: 'string' },
    SourceConfiguration: { type: 'object' },
    ...Object.fromEntries(READ_ONLY.map((name) => [name, { type: 'string' }])),
  },
  readOnlyProperties: READ_ONLY.map((name) => `/properties/${name}`),
  createOnlyProperties: ['/properties/ServiceName'],
  primaryIdentifier: ['/properties/ServiceArn'],
  handlers: { create: {}, read: {}, update: {}, delete: {}, list: {} },
});

const refusal = (name: string, message: string, status = 400): Error =>
  Object.assign(new Error(message), {
    name,
    $fault: 'client',
    $metadata: { httpStatusCode: status, attempts: 1 },
  });

function patch(model: Json, operations: Array<{ op: string; path: string; value?: unknown }>): Json {
  const next = structuredClone(model);
  for (const { op, path, value } of operations) {
    const keys = path.split('/').slice(1).map((k) => k.replace(/~1/g, '/').replace(/~0/g, '~'));
    const last = keys.pop()!;
    let at = next as Record<string, unknown>;
    for (const key of keys) at = at[key] as Record<string, unknown>;
    if (op === 'remove') {
      if (Array.isArray(at)) at.splice(Number(last), 1);
      else delete at[last];
    } else if (Array.isArray(at) && op === 'add') at.splice(last === '-' ? at.length : Number(last), 0, value);
    else at[last] = value;
  }
  return next;
}

/** Drops what differs between two runs whatever the secret is; a MAC is keyed by the secret. */
function stable(line: string): string {
  return line
    .replace(/\x1b\[[0-9;]*m/g, '')
    .replace(/(Stack trace: .*?)\\n    at .*/, '$1')
    .replace(/ETag: "\d+"/g, '<etag>')
    .replace(/(:key\/[0-9a-f-]+):[A-Za-z0-9+/]{43}=/g, '$1:<mac>')
    .replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, '<time>')
    .replace(/\d{8}T\d{9}Z-[0-9a-f]{8}/g, '<run>')
    .replace(/\b[12]\d{12}(-[a-z0-9]+)?\b/g, '<ms>')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '<uuid>')
    .replace(/cdkd-secret-twin-\w+/g, '<dir>')
    .replace(/\b\d+(\.\d+)?m?s\b/g, '<took>')
    .replace(/(durationMs"?:)\d+/g, '$1<took>');
}

export class TwinWorld {
  readonly secrets = new Map<string, string>();
  /** Cloud Control's models, by `<type> <identifier>`. */
  readonly live = new Map<string, Json>();
  /** Every model a write sent, in order. */
  readonly sent: Json[] = [];
  readonly handled: Json[] = [];
  /** Services whose write Cloud Control refuses, quoting the model it was given. */
  readonly refused = new Set<string>();
  /** Whether the caller lacks `cloudformation:DescribeType`. */
  schemaDenied = false;
  answer: Answer = () => ({});
  /** What the handler throws, which its log tail and its error payload both hold. */
  crash: ((properties: Json) => string | undefined) | undefined;
  /** What the handler's log group holds. */
  printed: string[] = [];
  readonly unexpected = new Set<string>();
  private readonly proc: Proc = { id: 'p', dead: false, deletesFailed: 0 };
  readonly s3 = new JournalS3(() => undefined);
  private readonly s3Client = this.s3.clientFor(this.proc);
  private readonly dir = mkdtempSync(join(tmpdir(), 'cdkd-secret-twin-'));
  private requests = 0;
  private readonly events = new Map<string, Json>();

  dispose(): void {
    rmSync(this.dir, { recursive: true, force: true });
  }

  writeApp(stacks: Record<string, Json>, files: Record<string, Json>, order: Record<string, string[]> = {}): void {
    const put = (name: string, body: unknown): void =>
      writeFileSync(join(this.dir, name), JSON.stringify(body));
    for (const [name, body] of Object.entries(files)) put(name, body);
    for (const [name, body] of Object.entries(stacks)) put(`${name}.template.json`, body);
    put('manifest.json', {
      version: '39.0.0',
      artifacts: Object.fromEntries(
        Object.keys(stacks).map((name) => [
          name,
          {
            type: 'aws:cloudformation:stack',
            environment: `aws://${ACCOUNT}/${REGION}`,
            properties: { templateFile: `${name}.template.json`, stackName: name },
            dependencies: order[name] ?? [],
            displayName: name,
          },
        ])
      ),
    });
  }

  async run(command: 'deploy' | 'diff' | 'drift' | 'rollback' | 'destroy', args: string[]): Promise<Result> {
    vi.resetModules();
    const lines: string[] = [];
    const say = (...parts: unknown[]): void => void lines.push(...parts.map(String).join(' ').split('\n'));
    const realNow = Date.now;
    const realTimeout = globalThis.setTimeout;
    const started = realNow();
    const spies = [
      ...(['log', 'debug', 'info', 'warn', 'error'] as const).map((level) =>
        vi.spyOn(console, level).mockImplementation(say)
      ),
      vi.spyOn(Date, 'now').mockImplementation(() => started + (realNow() - started) * SPEED),
      vi
        .spyOn(globalThis, 'setTimeout')
        .mockImplementation(((run: (...rest: unknown[]) => void, delay = 0, ...rest: unknown[]) =>
          realTimeout(run, delay / SPEED, ...rest)) as never),
      ...([process.stdout, process.stderr] as const).map((stream) =>
        vi.spyOn(stream, 'write').mockImplementation(((text: unknown) => (say(text), true)) as never)
      ),
      vi
        .spyOn(Object.getPrototypeOf(S3Client.prototype) as { send: () => unknown }, 'send')
        .mockImplementation(function (this: object, sdkCommand: Command) {
          return world.send(this.constructor.name, sdkCommand);
        } as never),
    ];
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const world = this;
    let exitCode = 0;
    const exit = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      exitCode ||= code ?? 0;
    }) as never);
    const env = { ...process.env };
    Object.assign(process.env, { AWS_ACCESS_KEY_ID: 'AKIDEXAMPLE', AWS_SECRET_ACCESS_KEY: 'example', AWS_REGION: REGION });
    try {
      const { buildCommand } = await import('./_secret-twin-commands.js');
      await buildCommand(command).parseAsync(
        [
          ...args,
          ...(command === 'drift' || command === 'rollback' ? [] : ['--app', this.dir]),
          '--state-bucket',
          BUCKET,
          '--region',
          REGION,
          '--verbose',
        ],
        { from: 'user' }
      );
    } finally {
      for (const spy of [...spies, exit]) spy.mockRestore();
      for (const key of Object.keys(process.env)) if (!(key in env)) delete process.env[key];
      Object.assign(process.env, env);
    }
    return { lines: lines.map(stable), exitCode };
  }

  /** Every stored object, by key: state, rollback journal, exports index, events. */
  stored(): string[] {
    return [...this.s3.objects].flatMap(([key, { body }]) => {
      if (key.startsWith('custom-resource-responses/')) return [];
      return body.split('\n').map((line) => stable(`${key}: ${line}`));
    });
  }

  private async send(client: string, command: Command): Promise<unknown> {
    const { input } = command;
    const name = command.constructor.name;
    if (client === 'S3Client') {
      if (name === 'GetBucketLifecycleConfigurationCommand') return { Rules: [] };
      if (name === 'PutBucketLifecycleConfigurationCommand') return {};
      return this.s3Client.send(command as never);
    }
    switch (name) {
      case 'GetCallerIdentityCommand':
        return { Account: ACCOUNT, Arn: `arn:aws:iam::${ACCOUNT}:user/twin`, UserId: 'AIDATWIN' };
      case 'GetSecretValueCommand': {
        const id = String(input['SecretId']);
        const value = this.secrets.get(id);
        if (value === undefined) throw refusal('ResourceNotFoundException', 'no such secret');
        return { SecretString: value, ARN: `arn:aws:secretsmanager:${REGION}:${ACCOUNT}:secret:${id}-AbCdEf` };
      }
      case 'GenerateMacCommand':
        return {
          KeyId: KEY_ARN,
          Mac: new Uint8Array(createHmac('sha256', 'key').update(input['Message'] as Uint8Array).digest()),
        };
      case 'GetFunctionCommand':
      case 'GetFunctionConfigurationCommand': {
        const configuration = { FunctionArn: HANDLER, State: 'Active', LastUpdateStatus: 'Successful' };
        return { ...configuration, Configuration: configuration };
      }
      case 'InvokeCommand':
        return this.invoke(JSON.parse(Buffer.from(input['Payload'] as Uint8Array).toString()) as Json);
      case 'DescribeTypeCommand':
        if (input['TypeName'] !== SERVICE || this.schemaDenied) break;
        return { Schema: SCHEMA };
      case 'FilterLogEventsCommand':
        return { events: this.printed.map((message, i) => ({ message, timestamp: Date.now(), eventId: `${i}` })) };
      case 'CreateResourceCommand': {
        const model = JSON.parse(String(input['DesiredState'])) as Json;
        return this.write('CREATE', String(input['TypeName']), arnOf(String(model['ServiceName'])), model);
      }
      case 'UpdateResourceCommand': {
        const id = String(input['Identifier']);
        const type = String(input['TypeName']);
        const current = this.live.get(`${type} ${id}`);
        if (current === undefined) throw refusal('ResourceNotFoundException', 'gone');
        return this.write('UPDATE', type, id, patch(current, JSON.parse(String(input['PatchDocument']))));
      }
      case 'DeleteResourceCommand': {
        const key = `${String(input['TypeName'])} ${String(input['Identifier'])}`;
        if (!this.live.delete(key)) throw refusal('ResourceNotFoundException', 'gone');
        return this.progress('DELETE', String(input['TypeName']), String(input['Identifier']));
      }
      case 'GetResourceRequestStatusCommand':
        return { ProgressEvent: this.events.get(String(input['RequestToken'])) };
      case 'GetResourceCommand': {
        const id = String(input['Identifier']);
        const model = this.live.get(`${String(input['TypeName'])} ${id}`);
        if (model === undefined) throw refusal('ResourceNotFoundException', 'gone');
        return {
          TypeName: input['TypeName'],
          ResourceDescription: { Identifier: id, Properties: JSON.stringify(model) },
        };
      }
    }
    this.unexpected.add(`${client} ${name}`);
    throw refusal('AccessDeniedException', `not authorized to perform ${name}`, 403);
  }

  private write(operation: string, type: string, id: string, model: Json): unknown {
    this.sent.push(structuredClone(model));
    if (this.refused.has(String(model['ServiceName']))) {
      return this.progress(operation, type, id, `Invalid request provided: ${JSON.stringify(model)}`);
    }
    this.live.set(`${type} ${id}`, {
      ...model,
      ServiceArn: id,
      ServiceId: '1',
      ServiceUrl: `${String(model['ServiceName'])}.example.com`,
      Status: 'RUNNING',
    });
    return this.progress(operation, type, id);
  }

  private progress(Operation: string, TypeName: string, Identifier: string, failure?: string): unknown {
    const RequestToken = `request-${++this.requests}`;
    const event = {
      TypeName,
      Identifier,
      RequestToken,
      Operation,
      OperationStatus: failure === undefined ? 'SUCCESS' : 'FAILED',
      ...(failure !== undefined && { StatusMessage: failure, ErrorCode: 'InvalidRequest' }),
    };
    this.events.set(RequestToken, event);
    return { ProgressEvent: event };
  }

  private invoke(request: Json): unknown {
    const properties = request['ResourceProperties'] as Json;
    this.handled.push(structuredClone(request));
    const crashed = request['RequestType'] === 'Delete' ? undefined : this.crash?.(properties);
    if (crashed !== undefined) {
      const LogResult = Buffer.from(crashed).toString('base64');
      const error = JSON.stringify({ errorType: 'Error', errorMessage: crashed });
      return { StatusCode: 200, FunctionError: 'Unhandled', LogResult, Payload: Buffer.from(error) };
    }
    const answer = this.answer(properties);
    const url = new URL(String(request['ResponseURL']));
    const key = decodeURIComponent(url.pathname.slice(1)).replace(`${BUCKET}/`, '');
    this.s3.objects.set(key, {
      body: JSON.stringify({
        Status: typeof answer === 'string' ? 'FAILED' : 'SUCCESS',
        PhysicalResourceId: `handled-${String(request['LogicalResourceId'])}`,
        StackId: request['StackId'],
        RequestId: request['RequestId'],
        LogicalResourceId: request['LogicalResourceId'],
        ...(typeof answer === 'string' ? { Reason: answer } : answer),
      }),
      etag: 1_000_000 + this.requests++,
      lastModified: Date.now(),
    });
    return { StatusCode: 200, Payload: Buffer.from('null') };
  }
}
