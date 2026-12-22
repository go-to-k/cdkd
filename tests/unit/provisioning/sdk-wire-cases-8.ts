import type { TypeCase } from './sdk-wire-harness.js';
import { ACM_CASES } from './sdk-wire-cases-8-acm.js';
import { CLOUDFRONT_CASES } from './sdk-wire-cases-8-cloudfront.js';
import { LAMBDAWEB_CASES } from './sdk-wire-cases-8-lambdaweb.js';

/**
 * `ACM_CASES` stays out: its create polls with a sleep that the test file zeroes by env var for
 * those cases only.
 */
export const CASES_8: TypeCase[] = [...CLOUDFRONT_CASES, ...LAMBDAWEB_CASES];
