import { bufferToBody as bufferToBodyImpl } from 'cdk-local/internal';

/**
 * A bare re-export is a non-configurable getter that `vi.spyOn` cannot redefine, so keep a local
 * export binding.
 */
export function bufferToBody(
  raw: Buffer | ArrayBuffer | Buffer[],
  isBinary: boolean
): { body: string; isBase64Encoded: boolean } {
  return bufferToBodyImpl(raw, isBinary);
}
