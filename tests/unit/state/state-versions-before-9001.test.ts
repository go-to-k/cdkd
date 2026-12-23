import { Readable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { GetObjectCommand, ListObjectVersionsCommand } from '@aws-sdk/client-s3';
import {
  STATE_VERSION_WALK_MAX,
  STATE_VERSION_WALK_MAX_BYTES,
  STATE_VERSION_WALK_MAX_MS,
  stateVersionsBefore,
} from '../../../src/state/earlier-state-versions.js';

const KEY = 'cdkd/Parent~Child/us-east-1/state.json';
const DAY = 86_400_000;

interface Row {
  id: string;
  key?: string;
  etag?: string;
  /** In seconds, as S3 answers it. */
  time?: number;
  size?: number;
  body?: string;
  /** Its headers arrive, and its body never does. */
  stalls?: Readable;
}

/** `rows` newest first, as S3 lists them. */
async function walk(rows: Row[], etag = '"now"', markers: { key?: string; time?: number }[] = []) {
  const reading = { now: 0, most: 0 };
  const read: string[] = [];
  const send = vi.fn(async (command: unknown) => {
    if (command instanceof ListObjectVersionsCommand) {
      return {
        Versions: rows.map((r) => ({
          Key: r.key ?? KEY,
          VersionId: r.id,
          ETag: r.etag ?? `"${r.id}"`,
          LastModified: new Date(DAY + (r.time ?? 0) * 1000),
          Size: r.size ?? 1,
        })),
        DeleteMarkers: markers.map((m) => ({
          Key: m.key ?? KEY,
          VersionId: 'm',
          ...(m.time !== undefined && { LastModified: new Date(DAY + m.time * 1000) }),
        })),
      };
    }
    const { VersionId, ...where } = (command as GetObjectCommand).input;
    expect(where).toEqual({ Bucket: 'b', ExpectedBucketOwner: 'o', Key: KEY });
    read.push(VersionId!);
    reading.most = Math.max(reading.most, ++reading.now);
    await Promise.resolve();
    reading.now--;
    const { stalls, body: given } = rows.find((r) => r.id === VersionId)!;
    if (stalls) return { Body: Object.assign(stalls, { transformToString: () => new Promise(() => {}) }) };
    const body = given ?? JSON.stringify({ id: VersionId });
    return { Body: { transformToString: async () => body } };
  });
  const got: unknown[] = [];
  let error: unknown;
  try {
    for await (const body of stateVersionsBefore({ send } as never, 'b', { ExpectedBucketOwner: 'o' }, KEY, etag)) {
      got.push((body as { id: string }).id);
    }
  } catch (e) {
    error = e;
  }
  return { got, error, read, most: reading.most, listed: (send.mock.calls[0]![0] as ListObjectVersionsCommand).input };
}
afterEach(() => vi.restoreAllMocks());
const now: Row = { id: 'v9', etag: '"now"', time: 9 };

describe('the versions of the state before the loaded one', () => {
  it('come newest first in the order S3 lists, within one second too, without later saves or other keys', async () => {
    const { got, listed } = await walk([
      { id: 'later', time: 9 },
      { ...now, id: 'other', key: `${KEY}.bak` },
      now,
      { id: 'c', time: 9 },
      { id: 'b', time: 9 },
      { id: 'a', time: 3 },
    ]);
    expect(got).toEqual(['c', 'b', 'a']);
    expect(listed).toMatchObject({ Bucket: 'b', ExpectedBucketOwner: 'o', Prefix: KEY, EncodingType: 'url' });
  });

  it.each<[string, Row[], { key?: string; time?: number }[], string[]]>([
    ['the loaded version is not listed', [{ id: 'v9', time: 9 }, { id: 'a' }], [], []],
    ['the bucket keeps no versions', [{ ...now, id: 'null' }, { id: 'a' }], [], []],
    ['versioning was suspended in between', [now, { id: 'c', time: 5 }, { id: 'null', time: 4 }, { id: 'a', time: 3 }], [], ['c']],
    ['the state was deleted in between', [now, { id: 'c', time: 5 }, { id: 'b', time: 4 }, { id: 'a', time: 3 }], [{ time: 4 }, { time: 1 }], ['c']],
    ['a deletion has no date', [now, { id: 'c', time: 5 }], [{}], []],
    ['another key was deleted', [now, { id: 'c', time: 5 }], [{ key: `${KEY}.bak`, time: 8 }], ['c']],
    ['the bodies are too large', [now, { id: 'c', size: STATE_VERSION_WALK_MAX_BYTES }, { id: 'b' }], [], ['c']],
  ])('end where %s', async (_name, rows, markers, expected) => {
    const { got, read, error } = await walk(rows, undefined, markers);
    expect([got, read, error]).toEqual([expected, expected, undefined]);
  });

  it('are capped, and read a few at a time', async () => {
    const rows = Array.from({ length: STATE_VERSION_WALK_MAX + 5 }, (_, n) => ({ id: `v${n}x` }));
    const { got, most } = await walk([now, ...rows]);
    expect(got).toHaveLength(STATE_VERSION_WALK_MAX);
    expect(most).toBeLessThanOrEqual(8);
  });

  it.each(['', 'hunter2 is not json'])('reject on a body that cannot be read, without quoting it: %j', async (body) => {
    const { got, error } = await walk([now, { id: 'c', body }, { id: 'b' }]);
    expect(got).toEqual([]);
    expect(error).toEqual(new Error('an earlier version of the state is not valid JSON'));
    expect((error as Error).cause).toBeUndefined();
  });

  it('give the newer ones before an unreadable one', async () => {
    const { got, error } = await walk([now, { id: 'c' }, { id: 'b', body: '' }, { id: 'a' }]);
    expect(got).toEqual(['c']);
    expect(error).toBeInstanceOf(Error);
  });

  it('reject once the time is up, and let go of a body that stalls', async () => {
    const [deadline, stalls] = [new AbortController(), new Readable({ read() {} })];
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal);
    const walked = walk([now, { id: 'c', stalls }]);
    await new Promise((resolve) => setImmediate(resolve));
    deadline.abort(new Error('time is up'));
    const { got, error } = await walked;
    expect([got, error]).toEqual([[], new Error('time is up')]);
    expect(stalls.destroyed).toBe(true);
    expect(timeout.mock.calls).toEqual([[STATE_VERSION_WALK_MAX_MS]]);
  });
});
