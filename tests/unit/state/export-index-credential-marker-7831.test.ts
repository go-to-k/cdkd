/**
 * go-to-k/cdkd#7831: an exports-index entry whose value holds one of its
 * producer's credentials carries `credential: true`, so a consumer's
 * `Fn::ImportValue` can mask it without reading the producer's state. The
 * marker is judged from the producer's record on every write path that has
 * one: a deploy's `updateForStack` and the rebuild from state.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import type { S3Client } from '@aws-sdk/client-s3';
import { ExportIndexStore, type ExportIndexFile } from '../../../src/state/export-index-store.js';
import type { S3StateBackend } from '../../../src/state/s3-state-backend.js';
import { repairExportIndexForStack } from '../../../src/cli/commands/scrub/export-index.js';
import { credentialValueJudgeOf } from '../../../src/provisioning/nested-output-credentials.js';

vi.mock('../../../src/utils/logger.js', () => {
  const l = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    setLevel: vi.fn(),
    child: () => l,
  };
  return { getLogger: () => l };
});

const KEY = 'wJalrXUtnFEMI/K7MDENG/bPxRfiCY7831EXAMPLE';
const ARN = 'arn:aws:sns:us-east-1:123456789012:visible-7831';

/** A producer record holding an IAM access key's secret. */
const producerState = {
  version: 18,
  stackName: 'P',
  region: 'us-east-1',
  resources: {
    Key: {
      physicalId: 'AKIAEXAMPLE7831',
      resourceType: 'AWS::IAM::AccessKey',
      properties: {},
      attributes: { SecretAccessKey: KEY },
    },
  },
  outputs: { KeyOut: KEY, ArnOut: ARN },
  exportNames: ['KeyOut', 'ArnOut'],
  lastModified: 1,
};

function s3With(file: ExportIndexFile | undefined): { s3: S3Client; puts: ExportIndexFile[] } {
  const puts: ExportIndexFile[] = [];
  const s3 = {
    send: vi.fn(async (cmd: { constructor: { name: string }; input: { Body?: string } }) => {
      if (cmd.constructor.name === 'GetObjectCommand') {
        if (file === undefined) {
          throw Object.assign(new Error('nope'), { name: 'NoSuchKey' });
        }
        return {
          Body: { transformToString: async () => JSON.stringify(file) },
          ETag: '"e1"',
        };
      }
      if (cmd.constructor.name === 'PutObjectCommand') {
        puts.push(JSON.parse(String(cmd.input.Body)) as ExportIndexFile);
        return { ETag: `"e${puts.length + 1}"` };
      }
      throw new Error(`unexpected ${cmd.constructor.name}`);
    }),
    destroy: vi.fn(),
  } as unknown as S3Client;
  return { s3, puts };
}

function backend(): S3StateBackend {
  return {
    listStacks: vi.fn(async () => [{ stackName: 'P', region: 'us-east-1' }]),
    getState: vi.fn(async () => ({ state: structuredClone(producerState), etag: 'x' })),
  } as unknown as S3StateBackend;
}

const emptyIndex = (): ExportIndexFile => ({
  indexVersion: 1,
  region: 'us-east-1',
  exports: {},
  lastModified: 1,
});

describe('exports-index credential marker (go-to-k/cdkd#7831)', () => {
  it('a deploy marks the export holding a credential, and only it', async () => {
    const { s3, puts } = s3With(emptyIndex());
    const store = new ExportIndexStore(s3, 'b', 'cdkd', 'us-east-1', backend());
    await store.updateForStack('P', 'us-east-1', { KeyOut: KEY, ArnOut: ARN }, producerState);
    expect(puts).toHaveLength(1);
    expect(puts[0]!.exports).toEqual({
      KeyOut: { value: KEY, producerStack: 'P', producerRegion: 'us-east-1', credential: true },
      ArnOut: { value: ARN, producerStack: 'P', producerRegion: 'us-east-1' },
    });
  });

  it('marks an export EMBEDDING a credential', async () => {
    const { s3, puts } = s3With(emptyIndex());
    const store = new ExportIndexStore(s3, 'b', 'cdkd', 'us-east-1', backend());
    await store.updateForStack('P', 'us-east-1', { Joined: `user:${KEY}` }, producerState);
    expect(puts[0]!.exports['Joined']?.credential).toBe(true);
  });

  it('without the producer record, marks nothing (as before)', async () => {
    const { s3, puts } = s3With(emptyIndex());
    const store = new ExportIndexStore(s3, 'b', 'cdkd', 'us-east-1', backend());
    await store.updateForStack('P', 'us-east-1', { KeyOut: KEY });
    expect(puts[0]!.exports['KeyOut']).toEqual({
      value: KEY,
      producerStack: 'P',
      producerRegion: 'us-east-1',
    });
  });

  it('an unchanged value written by an older binary is rewritten with the marker', async () => {
    const old = emptyIndex();
    old.exports = {
      KeyOut: { value: KEY, producerStack: 'P', producerRegion: 'us-east-1' },
      ArnOut: { value: ARN, producerStack: 'P', producerRegion: 'us-east-1' },
    };
    const { s3, puts } = s3With(old);
    const store = new ExportIndexStore(s3, 'b', 'cdkd', 'us-east-1', backend());
    await store.updateForStack('P', 'us-east-1', { KeyOut: KEY, ArnOut: ARN }, producerState);
    expect(puts).toHaveLength(1);
    expect(puts[0]!.exports['KeyOut']?.credential).toBe(true);
  });

  it('a marked index the deploy leaves unchanged is not rewritten', async () => {
    const current = emptyIndex();
    current.exports = {
      KeyOut: { value: KEY, producerStack: 'P', producerRegion: 'us-east-1', credential: true },
      ArnOut: { value: ARN, producerStack: 'P', producerRegion: 'us-east-1' },
    };
    const { s3, puts } = s3With(current);
    const store = new ExportIndexStore(s3, 'b', 'cdkd', 'us-east-1', backend());
    await store.updateForStack('P', 'us-east-1', { KeyOut: KEY, ArnOut: ARN }, producerState);
    expect(puts).toHaveLength(0);
  });

  it('a rebuild from state marks the export holding a credential', async () => {
    const { s3, puts } = s3With(undefined);
    const store = new ExportIndexStore(s3, 'b', 'cdkd', 'us-east-1', backend());
    expect(await store.lookup('KeyOut')).toEqual({
      value: KEY,
      producerStack: 'P',
      producerRegion: 'us-east-1',
      credential: true,
    });
    expect(await store.lookup('ArnOut')).toEqual({
      value: ARN,
      producerStack: 'P',
      producerRegion: 'us-east-1',
    });
    expect(puts[0]!.exports['KeyOut']?.credential).toBe(true);
  });
});

describe('cdkd scrub re-judges a converged entry\'s marker (go-to-k/cdkd#7831 review)', () => {
  const REF = '{{resolve:secretsmanager:scrubbed-7831:SecretString:k}}';

  async function converge(
    entryMarked: boolean,
    stateValue: string,
    holdsCredential: ((value: unknown) => boolean) | undefined
  ): Promise<unknown> {
    const patchEntry = vi.fn(async () => true);
    const store = {
      readPersistedEntries: vi.fn(
        async () =>
          new Map([
            [
              'KeyOut',
              {
                value: KEY,
                producerStack: 'P',
                producerRegion: 'us-east-1',
                ...(entryMarked && { credential: true as const }),
              },
            ],
          ])
      ),
      patchEntry,
    } as unknown as ExportIndexStore;
    await repairExportIndexForStack(store, 'P', 'us-east-1', { KeyOut: stateValue }, {
      dryRun: false,
      holdsCredential,
    });
    expect(patchEntry).toHaveBeenCalledTimes(1);
    return (patchEntry.mock.calls[0] as unknown[])[1];
  }

  it('drops the old marker when the scrubbed value no longer holds a credential', async () => {
    expect(await converge(true, REF, credentialValueJudgeOf(producerState))).toEqual({
      value: REF,
      producerStack: 'P',
      producerRegion: 'us-east-1',
    });
  });

  it('keeps it when the scrubbed value still embeds one', async () => {
    expect(await converge(true, `${REF}-${KEY}`, credentialValueJudgeOf(producerState))).toEqual({
      value: `${REF}-${KEY}`,
      producerStack: 'P',
      producerRegion: 'us-east-1',
      credential: true,
    });
  });

  it('marks an unmarked entry whose scrubbed value embeds one', async () => {
    expect(
      (await converge(false, `${REF}-${KEY}`, credentialValueJudgeOf(producerState))) as object
    ).toHaveProperty('credential', true);
  });
});
