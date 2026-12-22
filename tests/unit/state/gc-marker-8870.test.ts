/**
 * go-to-k/cdkd#8870: the per-region gc marker. Its fields travel in object metadata so a deploy
 * reads them with one HEAD, and every write is conditional so two gc runs cannot both hold it.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { HeadObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import {
  GC_MARKER_TTL_MS,
  gcMarkerKey,
  isFreshRunning,
  readGcMarker,
  writeGcMarker,
  type GcMarker,
} from '../../../src/state/gc-marker.js';

const send = vi.fn();
const backend = {
  ensureClientForBucket: vi.fn(async () => undefined),
  ownerParam: vi.fn(async () => ({ ExpectedBucketOwner: '123456789012' })),
  s3Client: { send },
  config: { bucket: 'cdkd-state-123456789012', prefix: 'cdkd' },
} as never;

const err = (name: string, status: number) =>
  Object.assign(new Error(name), { name, $metadata: { httpStatusCode: status } });

beforeEach(() => {
  send.mockReset();
});

describe('gcMarkerKey', () => {
  it('lives outside every state prefix, one key per canonical region', () => {
    expect(gcMarkerKey('us-east-1')).toBe('_cdkd-gc/us-east-1.json');
    expect(gcMarkerKey('US-EAST-1')).toBe('_cdkd-gc/us-east-1.json');
  });
});

describe('readGcMarker', () => {
  it('reads state and run id from metadata with a HEAD, owner pinned', async () => {
    send.mockResolvedValue({
      ETag: '"e1"',
      LastModified: new Date(5000),
      Metadata: { 'cdkd-gc-state': 'running', 'cdkd-gc-run-id': 'r1', 'cdkd-gc-heartbeat': '4000' },
    });
    const marker = await readGcMarker(backend, 'us-east-1');
    expect(marker).toMatchObject({ state: 'running', runId: 'r1', etag: '"e1"', lastModifiedMs: 5000 });
    const cmd = send.mock.calls[0]![0] as HeadObjectCommand;
    expect(cmd).toBeInstanceOf(HeadObjectCommand);
    expect(cmd.input).toEqual({
      Bucket: 'cdkd-state-123456789012',
      ExpectedBucketOwner: '123456789012',
      Key: '_cdkd-gc/us-east-1.json',
    });
  });

  it("takes S3's clock from the response Date header, and the offset to the local clock", async () => {
    const serverDate = new Date(Date.now() + 3_600_000);
    serverDate.setMilliseconds(0);
    send.mockImplementation(async (cmd: HeadObjectCommand) => {
      const handler = cmd.middlewareStack.resolve(
        async () =>
          ({
            output: { ETag: '"e"', LastModified: new Date(1000), Metadata: {} },
            response: { headers: { date: serverDate.toUTCString() } },
          }) as never,
        {} as never
      );
      return (await handler({ input: cmd.input } as never)).output;
    });
    const marker = await readGcMarker(backend, 'us-east-1');
    expect(marker?.serverNowMs).toBe(serverDate.getTime());
    expect(marker!.clockOffsetMs).toBeGreaterThan(3_590_000);
    expect(marker!.clockOffsetMs).toBeLessThanOrEqual(3_600_000);
  });

  it('measures the offset at receipt, so a slow response does not skew it', async () => {
    const sentAt = 1_000_000_000_000;
    let local = sentAt;
    const spy = vi.spyOn(Date, 'now').mockImplementation(() => local);
    const answeredAt = new Date(sentAt + 10_000);
    send.mockImplementation(async (cmd: HeadObjectCommand) => {
      local = sentAt + 10_000;
      const handler = cmd.middlewareStack.resolve(
        async () =>
          ({
            output: { ETag: '"e"', LastModified: new Date(1000), Metadata: {} },
            response: { headers: { date: answeredAt.toUTCString() } },
          }) as never,
        {} as never
      );
      return (await handler({ input: cmd.input } as never)).output;
    });
    try {
      const marker = await readGcMarker(backend, 'us-east-1');
      expect(marker!.clockOffsetMs).toBe(0);
    } finally {
      spy.mockRestore();
    }
  });

  it('falls back to the local clock when no Date header is seen', async () => {
    send.mockResolvedValue({ ETag: '"e"', LastModified: new Date(1000), Metadata: {} });
    const before = Date.now();
    const marker = await readGcMarker(backend, 'us-east-1');
    expect(marker!.serverNowMs).toBeGreaterThanOrEqual(before);
    expect(marker!.clockOffsetMs).toBe(0);
  });

  it.each([
    ['NotFound', 404],
    ['NoSuchKey', 404],
  ])('answers null for %s', async (name, status) => {
    send.mockRejectedValue(err(name, status));
    await expect(readGcMarker(backend, 'us-east-1')).resolves.toBeNull();
  });

  it('propagates any other failure: the caller decides how to treat an unreadable marker', async () => {
    send.mockRejectedValue(err('AccessDenied', 403));
    await expect(readGcMarker(backend, 'us-east-1')).rejects.toThrow('AccessDenied');
  });

  it.each([
    ['no metadata', {}],
    ['an unknown state', { 'cdkd-gc-state': 'paused' }],
  ])('reads %s as done at LastModified', async (_label, Metadata) => {
    send.mockResolvedValue({ ETag: '"e"', LastModified: new Date(7000), Metadata });
    const marker = await readGcMarker(backend, 'us-east-1');
    expect(marker?.state).toBe('done');
    expect(marker?.lastModifiedMs).toBe(7000);
  });
});

describe('writeGcMarker', () => {
  const fields = { state: 'running' as const, runId: 'r1', heartbeatMs: 1234 };

  it('creates with IfNoneMatch when no marker was read', async () => {
    send.mockResolvedValue({ ETag: '"new"' });
    await expect(writeGcMarker(backend, 'us-east-1', fields, null)).resolves.toEqual({
      etag: '"new"',
    });
    const cmd = send.mock.calls[0]![0] as PutObjectCommand;
    expect(cmd).toBeInstanceOf(PutObjectCommand);
    expect(cmd.input).toMatchObject({
      Key: '_cdkd-gc/us-east-1.json',
      ExpectedBucketOwner: '123456789012',
      IfNoneMatch: '*',
      Metadata: { 'cdkd-gc-state': 'running', 'cdkd-gc-run-id': 'r1', 'cdkd-gc-heartbeat': '1234' },
    });
    expect(cmd.input.IfMatch).toBeUndefined();
  });

  it('replaces only the version read, IfMatch on its ETag', async () => {
    send.mockResolvedValue({ ETag: '"next"' });
    await writeGcMarker(backend, 'us-east-1', { ...fields, state: 'done' }, '"read"');
    const cmd = send.mock.calls[0]![0] as PutObjectCommand;
    expect(cmd.input.IfMatch).toBe('"read"');
    expect(cmd.input.IfNoneMatch).toBeUndefined();
    expect(cmd.input.Metadata?.['cdkd-gc-state']).toBe('done');
  });

  it.each([
    ['PreconditionFailed', 412],
    ['ConditionalRequestConflict', 409],
  ])('answers conflict on %s', async (name, status) => {
    send.mockRejectedValue(err(name, status));
    await expect(writeGcMarker(backend, 'us-east-1', fields, '"x"')).resolves.toBe('conflict');
  });

  it('propagates any other failure', async () => {
    send.mockRejectedValue(err('AccessDenied', 403));
    await expect(writeGcMarker(backend, 'us-east-1', fields, null)).rejects.toThrow('AccessDenied');
  });
});

describe('isFreshRunning', () => {
  const marker = (state: 'running' | 'done', lastModifiedMs: number, serverNowMs: number): GcMarker => ({
    state,
    runId: 'r',
    etag: '"e"',
    lastModifiedMs,
    serverNowMs,
    clockOffsetMs: 0,
  });

  it("compares S3's clock with the last renewal, and only for a running marker", () => {
    expect(isFreshRunning(marker('running', 1000, 1000 + GC_MARKER_TTL_MS - 1))).toBe(true);
    expect(isFreshRunning(marker('running', 1000, 1000 + GC_MARKER_TTL_MS))).toBe(false);
    expect(isFreshRunning(marker('done', 1000, 1000))).toBe(false);
    expect(isFreshRunning(null)).toBe(false);
  });

  it('ignores the writer-clock heartbeat metadata: a crafted future value cannot keep it fresh', async () => {
    send.mockResolvedValue({
      ETag: '"e"',
      LastModified: new Date(Date.now() - GC_MARKER_TTL_MS - 1000),
      Metadata: { 'cdkd-gc-state': 'running', 'cdkd-gc-heartbeat': String(Date.now() + 10 ** 12) },
    });
    expect(isFreshRunning(await readGcMarker(backend, 'us-east-1'))).toBe(false);
  });
});
