/**
 * The Firehose structs a template may declare EMPTY (`{}`) although the
 * Firehose API requires one of their members (go-to-k/cdkd#7902).
 *
 * The CloudFormation schema leaves the member optional, so the template
 * passes CloudFormation's validation. Forwarding the empty struct makes
 * Firehose refuse the request (`... failed to satisfy constraint: Member must
 * not be null`). CloudFormation accepts it: measured against CloudFormation
 * (go-to-k/cdkd#7683 batch 8), an update from `{ Enabled: false }` to `{}`
 * succeeds and live keeps `Enabled: false`. A request without the struct
 * gives that result: `UpdateDestination` keeps what it omits, and
 * `CreateDeliveryStream` applies the service default. The measurement cannot
 * tell "left out" from "filled with the default", because `false` is also the
 * service default. Neither struct can be enabled on a stream the SDK route
 * creates: Firehose refuses `Enabled: true` for both on DirectPut and
 * KinesisStreamAsSource ("Iceberg schema evolution can not be enabled for the
 * request type of stream", measured through CloudFormation), and a database
 * source stays on Cloud Control. So `true` -> `{}` cannot occur here. If it
 * could, a rollback replay to a recorded `{}` would leave a live `true`.
 *
 * Every struct on this list is left out of the request when it declares none
 * of `members` ({@link declaresNoMember}). A struct holding a member is sent
 * as before. The population test
 * (`tests/unit/provisioning/firehose-empty-struct-sdk-required-7902.test.ts`)
 * builds a request from `{}` at every required-free struct in the schema and
 * fails on any struct that reaches the wire without a member the SDK requires.
 */

import { declaresNoMember } from '../../empty-struct-refusal.js';

/** Each struct's schema path, with the members it can declare. */
export const OMITTED_WHEN_EMPTY: ReadonlyMap<string, readonly string[]> = new Map([
  ['IcebergDestinationConfiguration.SchemaEvolutionConfiguration', ['Enabled']],
  ['IcebergDestinationConfiguration.TableCreationConfiguration', ['Enabled']],
]);

/**
 * `true` when the struct at `path` is on {@link OMITTED_WHEN_EMPTY} and
 * declares none of its members, so the request leaves it out.
 */
export function omittedWhenEmpty(path: string, value: unknown): boolean {
  const members = OMITTED_WHEN_EMPTY.get(path);
  if (members === undefined) throw new Error(`${path} is not on OMITTED_WHEN_EMPTY`);
  return declaresNoMember(value, members);
}
