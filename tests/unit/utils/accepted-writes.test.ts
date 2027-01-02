import { Readable } from 'node:stream';
import { afterEach, describe, it, expect, vi } from 'vite-plus/test';
import { DescribeServicesCommand, ECSClient, UpdateServiceCommand } from '@aws-sdk/client-ecs';
import { DeleteBucketPolicyCommand } from '@aws-sdk/client-s3';
import { AwsClients } from '../../../src/utils/aws-clients.js';
import { SDK_CALL_LOG_ENV } from '../../../src/utils/sdk-call-log.js';
import { awsClientDefaults } from '../../../src/utils/aws-client-defaults.js';
import {
  isWriteCommand,
  withAcceptedWrites,
  noteAcceptedCall,
  withCallNotes,
} from '../../../src/utils/accepted-writes.js';

const client = (statusCode: number): ECSClient =>
  new ECSClient({
    region: 'us-east-1',
    ...awsClientDefaults(),
    credentials: { accessKeyId: 'a', secretAccessKey: 'b' },
    maxAttempts: 1,
    requestHandler: {
      handle: async () => ({
        response: {
          statusCode,
          headers: { 'content-type': 'application/x-amz-json-1.1' },
          body: Readable.from([Buffer.from('{}')]),
        },
      }),
    } as never,
  });

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const update = new UpdateServiceCommand({ service: 's' });

async function writesSeen(fn: () => Promise<unknown>): Promise<number> {
  let seen = 0;
  const count = (_command: string, error?: unknown): void => {
    if (error === undefined) seen++;
  };
  await withAcceptedWrites(count, fn).catch(() => undefined);
  return seen;
}

describe('accepted writes, through a real SDK client built from the defaults', () => {
  it('sees an accepted write, not a refused one or a read', async () => {
    expect(await writesSeen(() => client(200).send(update))).toBe(1);
    expect(await writesSeen(() => client(400).send(update))).toBe(0);
    expect(
      await writesSeen(() => client(200).send(new DescribeServicesCommand({ services: ['s'] })))
    ).toBe(0);
  });

  it('hands on the error of a call the SDK gave up on, for the caller to judge', async () => {
    const seen: Array<[string, unknown]> = [];
    const note = (command: string, error?: unknown): number => seen.push([command, error]);
    await withAcceptedWrites(note, () => client(400).send(update)).catch(() => undefined);
    expect(seen).toEqual([['UpdateServiceCommand', expect.any(Error)]]);
  });

  it('sees a write of the S3 client, which has a logger of its own', async () => {
    const { s3 } = new AwsClients({ region: 'us-east-1' });
    s3.config.credentials = async () => ({ accessKeyId: 'a', secretAccessKey: 'b' });
    s3.config.requestHandler = {
      handle: async () => ({
        response: { statusCode: 204, headers: {}, body: Readable.from([]) },
      }),
    } as never;
    expect(
      await writesSeen(() => s3.send(new DeleteBucketPolicyCommand({ Bucket: 'b' })))
    ).toBe(1);
  });

  it('sees a write while the SDK call log is on', async () => {
    vi.stubEnv(SDK_CALL_LOG_ENV, '/dev/null');
    expect(await writesSeen(() => client(200).send(update))).toBe(1);
  });

  it('prints the credential-chain warning the SDK would print, and nothing else', () => {
    const warn = vi.spyOn(console, 'warn').mockReturnValue(undefined);
    const { logger } = awsClientDefaults();
    logger!.warn('another warning');
    logger!.info({ clientName: 'X', commandName: 'Y', input: { Secret: 's' } });
    logger!.error({ input: { Secret: 's' } });
    expect(warn).not.toHaveBeenCalled();
    logger!.warn('x Multiple credential sources detected y');
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('tells a scope of a read AWS refused, with its error, even when the caller swallows it', async () => {
    const failed: unknown[] = [];
    const describe = new DescribeServicesCommand({ services: ['s'] });
    await withCallNotes(
      { failed: (error) => failed.push(error) },
      () => client(200).send(describe)
    );
    expect(failed).toEqual([]);
    await withCallNotes(
      { failed: (error) => failed.push(error) },
      () => client(400).send(describe).catch(() => undefined)
    );
    expect(failed).toHaveLength(1);
    expect(failed[0]).toBeInstanceOf(Error);
  });

  it('tells a scope of a call the SDK sent more than once', () => {
    let resent = 0;
    withCallNotes({ failed: () => {}, resent: () => resent++ }, () => {
      noteAcceptedCall({ clientName: 'X', commandName: 'GetX', metadata: { attempts: 1 } });
      noteAcceptedCall({ clientName: 'X', commandName: 'GetX', metadata: { attempts: 2 } });
    });
    expect(resent).toBe(1);
  });

  it('gives an inner scope its own writes only', async () => {
    let inner = 0;
    const outer = await writesSeen(() =>
      withAcceptedWrites(() => inner++, () => client(200).send(update))
    );
    expect([outer, inner]).toEqual([0, 1]);
    const silenced = await writesSeen(() =>
      withAcceptedWrites(undefined, () => client(200).send(update))
    );
    expect(silenced).toBe(0);
  });

  it.each([
    ['RDSClient', 'ModifyDBInstanceCommand', true],
    ['LambdaClient', 'InvokeCommand', true],
    ['IAMClient', 'DetachRolePolicyCommand', true],
    ['GlueClient', 'GetJobCommand', false],
    ['S3Client', 'HeadBucketCommand', false],
    ['STSClient', 'AssumeRoleCommand', false],
    ['CloudControlClient', 'UpdateResourceCommand', false],
  ])('%s %s: %s', (clientName, commandName, write) => {
    expect(isWriteCommand(clientName, commandName)).toBe(write);
  });
});
