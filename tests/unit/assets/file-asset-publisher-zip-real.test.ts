/** Real `archiver` on purpose (only S3 is mocked): a mock cannot catch a wrong import shape. */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import AdmZip from 'adm-zip';

const mockS3Send = vi.fn();
vi.mock('@aws-sdk/client-s3', () => ({
  S3Client: vi.fn(() => ({
    send: mockS3Send,
    destroy: vi.fn(),
  })),
  HeadObjectCommand: vi.fn((input) => ({ ...input, _type: 'HeadObject' })),
  PutObjectCommand: vi.fn((input) => ({ ...input, _type: 'PutObject' })),
}));

const { FileAssetPublisher } = await import('../../../src/assets/file-asset-publisher.js');

describe('FileAssetPublisher.uploadZip against the real archiver package', () => {
  let cdkOutputDir: string;

  beforeEach(() => {
    mockS3Send.mockReset();
    cdkOutputDir = mkdtempSync(join(tmpdir(), 'cdkd-zip-real-'));
  });

  afterEach(() => {
    rmSync(cdkOutputDir, { recursive: true, force: true });
  });

  async function publishAndCaptureBody(assetDir: string): Promise<Buffer> {
    mockS3Send.mockImplementation((command: { _type?: string }) => {
      if (command._type === 'HeadObject') {
        const err = new Error('not found') as Error & { name: string };
        err.name = 'NotFound';
        return Promise.reject(err);
      }
      return Promise.resolve({});
    });

    const publisher = new FileAssetPublisher();
    await publisher.publish(
      'asset-hash',
      {
        displayName: 'RealArchiverAsset',
        source: { path: assetDir, packaging: 'zip' },
        destinations: {
          'current_account-current_region': {
            bucketName: 'cdkd-assets',
            objectKey: 'asset-hash.zip',
          },
        },
      },
      cdkOutputDir,
      '123456789012',
      'us-east-1',
      cdkOutputDir
    );

    const put = mockS3Send.mock.calls
      .map((call) => call[0] as { _type?: string; Body?: unknown })
      .find((command) => command._type === 'PutObject');
    expect(put).toBeDefined();
    expect(Buffer.isBuffer(put!.Body)).toBe(true);
    return put!.Body as Buffer;
  }

  it('zips a directory asset into bytes S3 receives as a readable ZIP', async () => {
    const assetDir = 'my-lambda';
    const abs = join(cdkOutputDir, assetDir);
    mkdirSync(join(abs, 'nested'), { recursive: true });
    writeFileSync(join(abs, 'index.js'), 'export const handler = () => {};');
    writeFileSync(join(abs, 'nested', 'helper.js'), 'export const helper = 1;');

    const body = await publishAndCaptureBody(assetDir);

    expect(body.subarray(0, 4)).toEqual(Buffer.from([0x50, 0x4b, 0x03, 0x04]));

    const entries = new AdmZip(body)
      .getEntries()
      .map((e) => e.entryName)
      .sort();
    expect(entries).toEqual(['index.js', 'nested/', 'nested/helper.js']);

    const unzipped = new AdmZip(body).readAsText('index.js');
    expect(unzipped).toBe('export const handler = () => {};');
  });

  it('keeps the executable bit a provided.* runtime bootstrap needs', async () => {
    const assetDir = 'custom-runtime';
    const abs = join(cdkOutputDir, assetDir);
    mkdirSync(abs, { recursive: true });
    writeFileSync(join(abs, 'bootstrap'), '#!/bin/sh\nexec ./handler\n');
    writeFileSync(join(abs, 'config.json'), '{}');
    // Use `chmod`, not `writeFileSync`'s `mode`, which the process umask masks.
    chmodSync(join(abs, 'bootstrap'), 0o755);
    chmodSync(join(abs, 'config.json'), 0o644);

    const body = await publishAndCaptureBody(assetDir);

    const modes = Object.fromEntries(
      new AdmZip(body).getEntries().map((e) => [e.entryName, (e.header.attr >>> 16) & 0o7777])
    );
    expect(modes['bootstrap']).toBe(0o755);
    expect(modes['config.json']).toBe(0o644);
  });

  it('compresses at the requested zlib level rather than the archiver default', async () => {
    const assetDir = 'compressible';
    const abs = join(cdkOutputDir, assetDir);
    mkdirSync(abs, { recursive: true });
    writeFileSync(join(abs, 'bundle.js'), 'export const x = 1;\n'.repeat(20_000));

    const body = await publishAndCaptureBody(assetDir);

    // Compare with a default-level build, not level 0, which would miss a dropped `level: 9`
    // option.
    const { ZipArchive } = await import('archiver');
    const atDefaultLevel = await new Promise<Buffer>((resolve, reject) => {
      const chunks: Buffer[] = [];
      const archive = new ZipArchive({});
      archive.on('data', (chunk: Buffer) => chunks.push(chunk));
      archive.on('end', () => resolve(Buffer.concat(chunks)));
      archive.on('error', reject);
      archive.directory(abs, false);
      archive.finalize().catch(reject);
    });

    expect(body.length).toBeLessThan(atDefaultLevel.length);
  });

  it('rejects through the archive error listener when a file cannot be read', async (ctx) => {
    // Root can read any file, so skip; use `ctx.skip()`, since a bare `return` reports as a pass.
    if (process.getuid?.() === 0) ctx.skip();

    const assetDir = 'unreadable';
    const abs = join(cdkOutputDir, assetDir);
    mkdirSync(abs, { recursive: true });
    writeFileSync(join(abs, 'secret.js'), 'export const x = 1;', { mode: 0o000 });

    await expect(publishAndCaptureBody(assetDir)).rejects.toThrow(/EACCES|permission denied/i);
  });

  it('zips a single-file asset under its basename', async () => {
    const assetFile = 'handler.js';
    writeFileSync(join(cdkOutputDir, assetFile), 'module.exports = {};');

    const body = await publishAndCaptureBody(assetFile);

    const entries = new AdmZip(body).getEntries().map((e) => e.entryName);
    expect(entries).toEqual(['handler.js']);
    expect(new AdmZip(body).readAsText('handler.js')).toBe('module.exports = {};');
  });
});
