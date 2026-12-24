import type { LambdaFunctionProvider } from '../lambda-function-provider.js';
import * as path from 'node:path';
import * as zlib from 'node:zlib';
import { type FunctionCode, type S3ObjectStorageMode } from '@aws-sdk/client-lambda';
import { inlineResponseModuleFiles } from './inline-response-module.js';
import { inlineCodeFileNameForRuntime } from './shared.js';

export function buildCode(
  this: LambdaFunctionProvider,
  code: Record<string, unknown>,
  runtime: string | undefined
): FunctionCode {
  const result: FunctionCode = {};

  if (code['S3Bucket']) {
    result.S3Bucket = code['S3Bucket'] as string;
  }
  if (code['S3Key']) {
    result.S3Key = code['S3Key'] as string;
  }
  if (code['S3ObjectVersion']) {
    result.S3ObjectVersion = code['S3ObjectVersion'] as string;
  }
  if (code['S3ObjectStorageMode']) {
    result.S3ObjectStorageMode = code['S3ObjectStorageMode'] as S3ObjectStorageMode;
  }
  if (code['SourceKMSKeyArn']) {
    result.SourceKMSKeyArn = code['SourceKMSKeyArn'] as string;
  }
  if (code['ZipFile']) {
    result.ZipFile = this.createZipFromInlineCode(code['ZipFile'] as string, runtime);
  }
  if (code['ImageUri']) {
    result.ImageUri = code['ImageUri'] as string;
  }

  return result;
}

export function createZipFromInlineCode(
  this: LambdaFunctionProvider,
  code: string,
  runtime: string | undefined
): Uint8Array {
  const name = inlineCodeFileNameForRuntime(runtime);
  const files = [{ name, content: code }, ...inlineResponseModuleFiles(code, path.extname(name))];

  const now = new Date();
  const modTime =
    ((now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1)) & 0xffff;
  const modDate =
    (((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate()) & 0xffff;

  const entries: Buffer[] = [];
  const directory: Buffer[] = [];
  let offset = 0;
  for (const file of files) {
    const fileData = Buffer.from(file.content, 'utf-8');
    const crc32 = this.crc32(fileData);
    const compressedData = zlib.deflateRawSync(fileData);
    const fileName = Buffer.from(file.name);

    const localHeader = Buffer.alloc(30 + fileName.length);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0, 6);
    localHeader.writeUInt16LE(8, 8);
    localHeader.writeUInt16LE(modTime, 10);
    localHeader.writeUInt16LE(modDate, 12);
    localHeader.writeUInt32LE(crc32, 14);
    localHeader.writeUInt32LE(compressedData.length, 18);
    localHeader.writeUInt32LE(fileData.length, 22);
    localHeader.writeUInt16LE(fileName.length, 26);
    localHeader.writeUInt16LE(0, 28);
    fileName.copy(localHeader, 30);

    const centralDir = Buffer.alloc(46 + fileName.length);
    centralDir.writeUInt32LE(0x02014b50, 0);
    centralDir.writeUInt16LE(20, 4);
    centralDir.writeUInt16LE(20, 6);
    centralDir.writeUInt16LE(0, 8);
    centralDir.writeUInt16LE(8, 10);
    centralDir.writeUInt16LE(modTime, 12);
    centralDir.writeUInt16LE(modDate, 14);
    centralDir.writeUInt32LE(crc32, 16);
    centralDir.writeUInt32LE(compressedData.length, 20);
    centralDir.writeUInt32LE(fileData.length, 24);
    centralDir.writeUInt16LE(fileName.length, 28);
    centralDir.writeUInt32LE(offset, 42);
    fileName.copy(centralDir, 46);

    entries.push(localHeader, compressedData);
    directory.push(centralDir);
    offset += localHeader.length + compressedData.length;
  }

  const endRecord = Buffer.alloc(22);
  const cdSize = directory.reduce((size, entry) => size + entry.length, 0);
  endRecord.writeUInt32LE(0x06054b50, 0);
  endRecord.writeUInt16LE(files.length, 8);
  endRecord.writeUInt16LE(files.length, 10);
  endRecord.writeUInt32LE(cdSize, 12);
  endRecord.writeUInt32LE(offset, 16);

  return Buffer.concat([...entries, ...directory, endRecord]);
}

export function crc32(this: LambdaFunctionProvider, data: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of data) {
    crc ^= byte;
    for (let i = 0; i < 8; i++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}
