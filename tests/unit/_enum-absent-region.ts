/**
 * Must stay absent from the SDK's `BucketLocationConstraint` enum, or the region-filter fences
 * pass vacuously. Never use `us-east-1`.
 */
export const ENUM_ABSENT_REGION = 'us-iso-east-1';

/** Mis-cased spelling of `ENUM_ABSENT_REGION`; change both together. */
export const ENUM_ABSENT_REGION_MISCASED = 'US-Iso-East-1';
