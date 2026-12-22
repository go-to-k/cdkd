/** The unsettled names left to check once an update confirmed some of its lists itself. */
export function namesToConfirm(
  names: ReadonlySet<string> | undefined,
  result: { readonly confirmedLists?: readonly string[] } | undefined
): ReadonlySet<string> {
  const confirmed = result?.confirmedLists ?? [];
  return new Set([...(names ?? [])].filter((name) => !confirmed.includes(name)));
}
