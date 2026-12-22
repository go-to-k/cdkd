/** Keep this module import-free. */

export const TIMEOUT_FLAG_RESOURCE_TYPE =
  /^[A-Z][A-Za-z0-9]+::[A-Z][A-Za-z0-9]+::[A-Z][A-Za-z0-9]+$/;

/** CloudFormation registry's `TypeName` limit. */
export const RESOURCE_TYPE_MAX_LENGTH = 204;

const RESOURCE_TYPE_SHAPE =
  /^(?:[A-Z][A-Za-z0-9]+(?:::[A-Z][A-Za-z0-9]+)+|Custom::[A-Za-z0-9_@-]+)$/;

export function hasResourceTypeShape(value: string): boolean {
  return value.length <= RESOURCE_TYPE_MAX_LENGTH && RESOURCE_TYPE_SHAPE.test(value);
}
