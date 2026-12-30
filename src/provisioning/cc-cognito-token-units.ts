import type { JsonPatchOp } from './json-patch-generator.js';

const UNITS = 'TokenValidityUnits';
const UNIT_OF = {
  AccessTokenValidity: 'AccessToken',
  IdTokenValidity: 'IdToken',
  RefreshTokenValidity: 'RefreshToken',
} as const;
type Validity = keyof typeof UNIT_OF;

/**
 * Cognito reads each validity in the unit it holds, and a unit applies to the number it holds:
 * a patch of one alone is wrong when the other was changed outside cdkd.
 */
export function withDeclaredTokenLifetimes(
  resourceType: string,
  patch: JsonPatchOp[],
  desired: Readonly<Record<string, unknown>>
): JsonPatchOp[] {
  if (resourceType !== 'AWS::Cognito::UserPoolClient') return patch;
  const isWritten = (key: string): boolean =>
    patch.some((op) => op.op !== 'remove' && op.path === `/${key}`);
  const validities = Object.keys(UNIT_OF) as Validity[];
  if (![UNITS, ...validities].some(isWritten)) return patch;
  const isDeclared = (bag: unknown, key: string): boolean =>
    typeof bag === 'object' &&
    bag !== null &&
    Object.hasOwn(bag, key) &&
    (bag as Record<string, unknown>)[key] != null;
  // A number without a declared unit stays unsent: AWS may hold it in another unit.
  const missing = [
    ...validities.filter((key) => isDeclared(desired[UNITS], UNIT_OF[key])),
    UNITS,
  ].filter((key) => isDeclared(desired, key) && !patch.some((op) => op.path === `/${key}`));
  return [
    ...patch,
    ...missing.map((key) => ({ op: 'add' as const, path: `/${key}`, value: desired[key] })),
  ];
}
