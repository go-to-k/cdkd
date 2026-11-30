/**
 * go-to-k/cdkd#7400: the request `StackId` a custom resource was CREATED
 * with, as recorded on its state record (`ResourceState.customResourceStackId`)
 * and handed back on its `Update` / `Delete`.
 *
 * A handler can key what it writes on `StackId` (CDK's
 * `Custom::S3BucketNotifications` prefixes each configuration Id with it and
 * deletes every configuration under that prefix), so the value must stay
 * stable for the resource's lifetime: a later `Update` / `Delete` sends the
 * RECORDED value, never a recomputed one (a stack's `AWS::StackId` can change,
 * e.g. once it gains a signal receiver, go-to-k/cdkd#6705).
 *
 * Anything but a non-empty string reads as ABSENT, which means a record an
 * earlier cdkd wrote: its configurations were written under the legacy
 * `syntheticStackId(logicalId, ...)`, and that is what it keeps receiving.
 * A LEAF.
 */
export function recordedCustomResourceStackIdOf(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/** The record field for `value`: nothing when it is absent or malformed. */
export function customResourceStackIdField(value: unknown): { customResourceStackId?: string } {
  const recorded = recordedCustomResourceStackIdOf(value);
  return recorded === undefined ? {} : { customResourceStackId: recorded };
}
