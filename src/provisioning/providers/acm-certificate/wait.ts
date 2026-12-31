import type { ACMCertificateProvider } from '../acm-certificate-provider.js';
import { DescribeCertificateCommand, type DomainValidation } from '@aws-sdk/client-acm';
import { ChangeResourceRecordSetsCommand } from '@aws-sdk/client-route-53';
import { displayIdent, safeMsg } from '../../../utils/display-safe.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { getAwsClients } from '../../../utils/aws-clients.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { isPlainImportValue, VALUE_NOT_SHOWN } from '../../import-helpers.js';
import { logicalIdShown } from '../../composite-id.js';
import { commandHole } from '../../../utils/pasteable-command.js';
import { VALIDATION_RECORD_TTL } from './shared.js';
import { throwIfReadinessAborted } from '../../deferred-readiness.js';
import { deadlineSleep, throwIfDeadlineExpired } from '../../../deployment/resource-deadline.js';
import { waitReads } from '../../status-read-again.js';

/**
 * Both terminal throws carry the certificate ARN as `physicalId`; cleanup of the certificate
 * belongs to the caller.
 */
export async function waitForCertificateIssued(
  this: ACMCertificateProvider,
  certificateArn: string,
  logicalId: string,
  resourceType: string,
  zones: ReadonlyMap<string, string> = new Map(),
  signal?: AbortSignal
): Promise<void> {
  this.logger.debug(`Waiting for ACM certificate ${certificateArn} to reach ISSUED status...`);
  const written = new Map<string, Set<string>>();
  // The loop's own SIGINT check goes on without the certificate, so a failed read must not throw.
  const reads = waitReads(
    this.logger,
    `ACM certificate ${logicalIdShown(logicalId)}`,
    undefined,
    false
  );
  let interrupted = false;
  let lastValidationOptions: string | undefined;

  const sigintHandler = () => {
    interrupted = true;
  };
  process.on('SIGINT', sigintHandler);

  try {
    for (let attempt = 1; attempt <= this.maxPollAttempts; attempt++) {
      throwIfReadinessAborted(signal);
      if (interrupted) {
        this.logger.debug(
          `ACM certificate ${certificateArn} wait interrupted by SIGINT, proceeding`
        );
        return;
      }

      const resp = await reads.next(() =>
        this.acmClient.send(new DescribeCertificateCommand({ CertificateArn: certificateArn }))
      );
      const status = resp?.Certificate?.Status;
      const validations = resp?.Certificate?.DomainValidationOptions ?? [];

      if (status === 'ISSUED') {
        this.logger.debug(`ACM certificate ${certificateArn} is ISSUED`);
        return;
      }
      if (
        status === 'FAILED' ||
        status === 'VALIDATION_TIMED_OUT' ||
        status === 'INACTIVE' ||
        status === 'REVOKED' ||
        status === 'EXPIRED'
      ) {
        // Show logical id and ARN only when plain: a failed cleanup appends a pasteable delete
        // command to this line.
        const failureReason = resp?.Certificate?.FailureReason;
        throw new ProvisioningError(
          `ACM certificate ${logicalIdShown(logicalId)} ${isPlainImportValue(certificateArn) ? `(${certificateArn})` : VALUE_NOT_SHOWN} entered terminal status ${status} during validation` +
            (failureReason ? safeMsg` (FailureReason ${failureReason}). ` : '. ') +
            `Check ACM console / DNS records to diagnose.`,
          resourceType,
          logicalId,
          certificateArn
        );
      }

      // Reprint on change, never latch: ACM fills records late and per SAN domain, and this output
      // may be the only copy since the certificate gets deleted.
      if (status === 'PENDING_VALIDATION') {
        throwIfDeadlineExpired();
        await this.writeValidationRecords(
          validations,
          zones,
          written,
          certificateArn,
          logicalId,
          resourceType
        );
        const rendered = this.renderValidationOptions(
          validations.filter((v) => !(v.DomainName && zones.has(v.DomainName)))
        );
        if (rendered !== undefined && rendered !== lastValidationOptions) {
          this.logger.info(rendered);
          lastValidationOptions = rendered;
        }
      }

      this.logger.debug(
        `ACM certificate ${certificateArn} status: ${status} (attempt ${attempt}/${this.maxPollAttempts})`
      );

      const sleepEnd = Date.now() + this.pollIntervalMs;
      const tickMs = Math.min(1000, this.pollIntervalMs);
      while (Date.now() < sleepEnd && !interrupted && signal?.aborted !== true) {
        await deadlineSleep(tickMs);
      }
    }

    // Show ids only when plain and keep the duration placeholder quoted: a bare `<duration>`
    // redirects when pasted into a shell.
    throw new ProvisioningError(
      `ACM certificate ${logicalIdShown(logicalId)} ${isPlainImportValue(certificateArn) ? `(${certificateArn})` : VALUE_NOT_SHOWN} did not reach ISSUED status within ${(this.maxPollAttempts * this.pollIntervalMs) / 1000}s${reads.note()}. ` +
        (lastValidationOptions === undefined
          ? `AWS had not published this certificate's validation records before the wait ran out, so none were printed — ` +
            `re-run the deploy to request them again. `
          : `Add the validation records printed above to your DNS zone and re-run the deploy. `) +
        `ACM reuses a domain's validation CNAME across certificates, so records you add now validate the next attempt. ` +
        `To wait LONGER, raise CDKD_ACM_POLL_ATTEMPTS / CDKD_ACM_POLL_INTERVAL_MS — this cap is the provider's OWN ` +
        `and is what just fired; --resource-timeout alone will not lengthen it. Past ~30m also raise ` +
        `--resource-timeout AWS::CertificateManager::Certificate=${commandHole('duration')}, or the engine's per-resource deadline ` +
        `becomes the shorter of the two. Or set CDKD_NO_WAIT=true to keep the certificate and validate it out of band.`,
      resourceType,
      logicalId,
      certificateArn
    );
  } finally {
    process.removeListener('SIGINT', sigintHandler);
  }
}

/**
 * Never delete these records with the certificate: every certificate for the domain shares them,
 * and CloudFormation leaves them.
 */
export async function writeValidationRecords(
  this: ACMCertificateProvider,
  validations: DomainValidation[],
  zones: ReadonlyMap<string, string>,
  written: Map<string, Set<string>>,
  certificateArn: string,
  logicalId: string,
  resourceType: string
): Promise<void> {
  for (const validation of validations) {
    throwIfDeadlineExpired();
    const zone = validation.DomainName ? zones.get(validation.DomainName) : undefined;
    const record = validation.ResourceRecord;
    if (!zone || !record?.Name || !record.Value) {
      continue;
    }
    if (written.get(zone)?.has(record.Name)) continue;
    try {
      throwIfDeadlineExpired();
      await getAwsClients().route53.send(
        new ChangeResourceRecordSetsCommand({
          HostedZoneId: zone,
          ChangeBatch: {
            Changes: [
              {
                Action: 'UPSERT',
                ResourceRecordSet: {
                  Name: record.Name,
                  Type: 'CNAME',
                  TTL: VALIDATION_RECORD_TTL,
                  ResourceRecords: [{ Value: record.Value }],
                },
              },
            ],
          },
        })
      );
    } catch (error) {
      throw new ProvisioningError(
        safeMsg`ACM certificate ${displayIdent(logicalId)} could not get its DNS validation record ${displayIdent(record.Name)} written to hosted zone ${displayIdent(zone)}: ${describeAwsFailure(error).summary}. The caller needs route53:ChangeResourceRecordSets on that zone.`,
        resourceType,
        logicalId,
        certificateArn,
        error instanceof Error ? error : undefined
      );
    }
    const inZone = written.get(zone) ?? new Set<string>();
    inZone.add(record.Name);
    written.set(zone, inZone);
    this.logger.info(
      safeMsg`Wrote DNS validation record ${displayIdent(record.Name)} to hosted zone ${displayIdent(zone)} for ${displayIdent(validation.DomainName)}`
    );
  }
}

export function renderValidationOptions(
  this: ACMCertificateProvider,
  validations: DomainValidation[]
): string | undefined {
  const lines: string[] = [
    'ACM certificate is PENDING_VALIDATION. Add the following DNS records to validate:',
  ];
  for (const v of validations) {
    if (v.ValidationMethod === 'DNS' && v.ResourceRecord) {
      const r = v.ResourceRecord;
      lines.push(`  ${v.DomainName} — ${r.Type} ${r.Name} with value ${r.Value}`);
    } else if (v.ValidationMethod === 'EMAIL' && (v.ValidationEmails ?? []).length > 0) {
      lines.push(
        `  ${v.DomainName} — confirmation email sent to: ${v.ValidationEmails!.join(', ')}`
      );
    }
  }
  // A header alone returns `undefined`, so the caller does not record it as already shown.
  return lines.length === 1 ? undefined : lines.join('\n');
}
