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
  it('reads state, run id and heartbeat from metadata with a HEAD, owner pinned', async () => {
    send.mockResolvedValue({
      ETag: '"e1"',
      LastModified: new Date(5000),
      Metadata: { 'cdkd-gc-state': 'running', 'cdkd-gc-run-id': 'r1', 'cdkd-gc-heartbeat': '4000' },
    });
    await expect(readGcMarker(backend, 'us-east-1')).resolves.toEqual({
      state: 'running',
      runId: 'r1',
      heartbeatMs: 4000,
      etag: '"e1"',
      lastModifiedMs: 5000,
    });
    const cmd = send.mock.calls[0]![0] as HeadObjectCommand;
    expect(cmd).toBeInstanceOf(HeadObjectCommand);
    expect(cmd.input).toEqual({
      Bucket: 'cdkd-state-123456789012',
      ExpectedBucketOwner: '123456789012',
      Key: '_cdkd-gc/us-east-1.json',
    });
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
    ['a running state with no heartbeat', { 'cdkd-gc-state': 'running' }],
    ['an unknown state', { 'cdkd-gc-state': 'paused', 'cdkd-gc-heartbeat': '1' }],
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
  const marker = (state: 'running' | 'done', heartbeatMs: number): GcMarker => ({
    state,
    runId: 'r',
    heartbeatMs,
    etag: '"e"',
    lastModifiedMs: heartbeatMs,
  });

  it('holds for a running marker younger than the TTL, and only then', () => {
    expect(isFreshRunning(marker('running', 1000), 1000 + GC_MARKER_TTL_MS - 1)).toBe(true);
    expect(isFreshRunning(marker('running', 1000), 1000 + GC_MARKER_TTL_MS)).toBe(false);
    expect(isFreshRunning(marker('done', 1000), 1000)).toBe(false);
    expect(isFreshRunning(null, 0)).toBe(false);
  });
});
