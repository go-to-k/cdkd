import type { TypeCase } from './sdk-wire-harness.js';
import { APPSYNC_CASES } from './sdk-wire-cases-7-appsync.js';
import { S3TABLES_CASES } from './sdk-wire-cases-7-s3tables.js';

/**
 * `LAMBDA_CASES` stays out: its `Code.ZipFile` carries wall-clock time, so the test file runs it
 * under a pinned `Date`.
 */
export const CASES_7: TypeCase[] = [...APPSYNC_CASES, ...S3TABLES_CASES];
