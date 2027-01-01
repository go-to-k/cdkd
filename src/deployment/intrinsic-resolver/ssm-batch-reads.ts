import { GetParametersCommand, type SSMClient } from '@aws-sdk/client-ssm';

export interface SsmRead {
  value: string;
  type: string | undefined;
}

/** Values a batch read, by parameter name. A name it lacks is read on its own. */
export type SsmReads = ReadonlyMap<string, SsmRead>;

const NAMES_PER_CALL = 10;
const CALLS_AT_ONCE = 3;

/** An answer does not echo a version, a label or an ARN as it was asked for. */
const PLAIN_NAME = /^[\w./-]+$/;

/**
 * Never throws: the caller reads a missing name again with `GetParameter`, whose error names the
 * cause, and which needs no `ssm:GetParameters` permission.
 */
export async function readSsmBatches(
  client: Pick<SSMClient, 'send'>,
  names: Iterable<string>
): Promise<SsmReads> {
  const reads = new Map<string, SsmRead>();
  const wanted = [...new Set(names)].filter((name) => PLAIN_NAME.test(name));
  if (wanted.length < 2) return reads;
  const batches: string[][] = [];
  for (let at = 0; at < wanted.length; at += NAMES_PER_CALL) {
    batches.push(wanted.slice(at, at + NAMES_PER_CALL));
  }
  let refused = false;
  const work = async (): Promise<void> => {
    for (let batch = batches.shift(); batch !== undefined && !refused; batch = batches.shift()) {
      try {
        const response = await client.send(new GetParametersCommand({ Names: batch }));
        for (const { Name, Value, Type } of response?.Parameters ?? []) {
          if (Name !== undefined && Value !== undefined) {
            reads.set(Name, { value: Value, type: Type });
          }
        }
      } catch {
        refused = true;
      }
    }
  };
  await Promise.all(Array.from({ length: CALLS_AT_ONCE }, work));
  return reads;
}
