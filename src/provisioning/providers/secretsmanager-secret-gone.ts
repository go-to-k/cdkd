import { errorNamed } from '../resource-absence.js';

/**
 * Whether a Secrets Manager write failed because the secret is gone or
 * scheduled for deletion (Secrets Manager refuses every write to the latter).
 * Either way the secret holds no policy or rotation a delete must remove
 * (go-to-k/cdkd#8351).
 */
export function secretGoneOrDeleting(error: unknown): boolean {
  if (errorNamed(error, 'ResourceNotFoundException')) return true;
  if (!errorNamed(error, 'InvalidRequestException')) return false;
  const message = error instanceof Error ? error.message : '';
  return /marked for deletion/i.test(message);
}
