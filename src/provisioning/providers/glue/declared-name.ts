/** CloudFormation generates a name for an empty one too, so `''` counts as no name. */
export function declaredName(...values: readonly unknown[]): string | undefined {
  return values.find((value) => value !== undefined && value !== null && value !== '') as
    | string
    | undefined;
}
