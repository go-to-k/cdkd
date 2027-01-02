import { DeleteCertificateCommand } from '@aws-sdk/client-acm';
import type { ACMCertificateProvider } from '../acm-certificate-provider.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { carriesDynamicReference } from '../../../deployment/intrinsic-resolver/context/log-twins.js';
import { withRetry } from '../../../deployment/retry.js';
import { startInterruptWatch } from '../../interrupt-watch.js';
import { createMaskedRetryLogger, type MaskerFn } from '../../masked-retry-logger.js';

/** Only the error name may decide oldResourceSurvivor; never read the message for it. */
export function certificateInUseByName(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current instanceof Error; depth++) {
    if (current.name === 'ResourceInUseException') return true;
    current = current.cause;
  }
  return false;
}

export function isCertificateInUseError(error: unknown): boolean {
  if (certificateInUseByName(error)) return true;
  // ACM's wording is "is in use", not "still in use".
  const message = describeAwsFailure(error).detail;
  return /ResourceInUseException|in use/i.test(message);
}

export const VALIDATION_RECORD_TTL = 300;

export function dnsValidationZones(properties: Record<string, unknown>): Map<string, string> {
  const zones = new Map<string, string>();
  const options = properties['DomainValidationOptions'];
  if (properties['ValidationMethod'] !== 'DNS' || !Array.isArray(options)) return zones;
  for (const option of options as Array<Record<string, unknown>>) {
    const domain = option['DomainName'];
    const zone = option['HostedZoneId'];
    if (typeof domain === 'string' && domain && typeof zone === 'string' && zone) {
      zones.set(domain, zone);
    }
  }
  return zones;
}

export function referencedValidationKeys(
  properties: Record<string, unknown> | undefined
): string[] {
  return ['ValidationMethod', 'DomainValidationOptions'].filter((key) =>
    carriesDynamicReference(properties?.[key])
  );
}

export const DELETE_CONFLICT_RETRY = {
  initialDelayMs: 1_000,
  maxDelayMs: 16_000,
  maxRetries: 5,
} as const;

/**
 * ACM's ConflictException only means another operation on the certificate is running; one in use
 * is refused with ResourceInUseException.
 */
export async function sendCertificateDelete(
  this: ACMCertificateProvider,
  certificateArn: string,
  logicalId: string,
  maskSecrets: MaskerFn | undefined
): Promise<void> {
  const watch = startInterruptWatch(`ACM certificate ${logicalId} delete`);
  try {
    await withRetry(
      () => this.acmClient.send(new DeleteCertificateCommand({ CertificateArn: certificateArn })),
      logicalId,
      {
        ...DELETE_CONFLICT_RETRY,
        stopAtResourceDeadline: true,
        isRetryable: (_text, error) => error instanceof Error && error.name === 'ConflictException',
        logger: createMaskedRetryLogger(this.logger, maskSecrets),
        isInterrupted: watch.isInterrupted,
        onInterrupted: watch.onInterrupted,
      }
    );
  } finally {
    watch.dispose();
  }
}
