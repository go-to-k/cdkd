/**
 * Firehose rejects these structs sent as `{}`; CloudFormation accepts `{}` and keeps the live
 * value, so leave them out.
 */

import { declaresNoMember } from '../../empty-struct-refusal.js';

export const OMITTED_WHEN_EMPTY: ReadonlyMap<string, readonly string[]> = new Map([
  ['IcebergDestinationConfiguration.SchemaEvolutionConfiguration', ['Enabled']],
  ['IcebergDestinationConfiguration.TableCreationConfiguration', ['Enabled']],
]);

export function omittedWhenEmpty(path: string, value: unknown): boolean {
  const members = OMITTED_WHEN_EMPTY.get(path);
  if (members === undefined) throw new Error(`${path} is not on OMITTED_WHEN_EMPTY`);
  return declaresNoMember(value, members);
}
