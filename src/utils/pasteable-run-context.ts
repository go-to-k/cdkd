/**
 * Keep import-free. Record only typed flags: env values reach a paste anyway, and the default
 * bucket name carries the account id.
 */

export interface PasteableRunFlags {
  readonly profile?: string | undefined;
  readonly stateBucket?: string | undefined;
  readonly statePrefix?: string | undefined;
  readonly roleArn?: boolean | undefined;
  readonly awsEmulator?: string | true | undefined;
}

let runFlags: PasteableRunFlags = {};
let verbFlags: ReadonlyMap<string, ReadonlySet<string>> | undefined;

export function setPasteableRunFlags(flags: PasteableRunFlags): void {
  runFlags = { ...flags };
}

export function pasteableRunFlags(): PasteableRunFlags {
  return runFlags;
}

export function setPasteableVerbFlags(
  map: ReadonlyMap<string, ReadonlySet<string>> | undefined
): void {
  verbFlags = map;
}

export function pasteableVerbFlags(verb: string): ReadonlySet<string> | undefined {
  return verbFlags?.get(verb);
}
