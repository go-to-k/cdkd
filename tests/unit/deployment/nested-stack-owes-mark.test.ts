import { expect, it } from 'vite-plus/test';
import {
  markStackBoundary,
  nestedStackOwes,
} from '../../../src/deployment/prior-attempt-scope.js';
import { maskSecretsInError } from '../../../src/deployment/secret-redaction.js';

it.each([true, false])('a masked copy of an error still says whether its nested stack owes a secret: %s', (owing) => {
  const failed = markStackBoundary(new Error('refused alphaalpha'), false, { owing });
  const masked = maskSecretsInError(failed, new Map([['alphaalpha', '{{resolve:x}}']]));
  expect(masked).not.toBe(failed);
  expect(masked.message).not.toContain('alphaalpha');
  expect(nestedStackOwes(new Error('outer', { cause: masked }))).toBe(owing);
});
