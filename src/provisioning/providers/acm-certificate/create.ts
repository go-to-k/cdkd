import type { ACMCertificateProvider } from '../acm-certificate-provider.js';
import {
  RequestCertificateCommand,
  ResourceNotFoundException,
  type RequestCertificateRequest,
} from '@aws-sdk/client-acm';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { markCreatedBeforeFailure } from '../../auxiliary-failure.js';
import { reportCreatedResource, retractCreatedResource } from '../../created-resource-sink.js';
import { deferReadiness } from '../../deferred-readiness.js';
import { CdkdError, ProvisioningError } from '../../../utils/error-handler.js';
import { isPlainImportValue, VALUE_NOT_SHOWN } from '../../import-helpers.js';
import { logicalIdShown } from '../../composite-id.js';
import { refuseMalformedDesiredTags, type CfnTagEntry } from '../../tag-list.js';
import { acquireIdempotencyToken, type IdempotencyToken } from '../idempotency-token.js';
import type { ResourceCreateResult, CreateContext } from '../../../types/resource.js';
import { pasteableAwsCommand } from '../../replacement-protection-advice.js';
import { dnsValidationZones, sendCertificateDelete } from './shared.js';
import { continueAfterDeadline } from '../../../deployment/resource-deadline.js';
import { withoutRefusedEmptyLists } from '../../refused-empty-lists.js';

/**
 * Must make no AWS call: a destroy-then-create replacement runs this before deleting the old
 * certificate.
 */
export function createPreflight(
  this: ACMCertificateProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  _context?: CreateContext
): { tags: CfnTagEntry[]; domainName: string } {
  const tags = refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId);

  const domainName = properties['DomainName'] as string | undefined;
  if (!domainName) {
    throw new ProvisioningError(
      `DomainName is required for ACM certificate ${logicalId}`,
      resourceType,
      logicalId
    );
  }
  return { tags, domainName };
}

export async function create(
  this: ACMCertificateProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): Promise<ResourceCreateResult> {
  this.logger.debug(`Requesting ACM certificate ${logicalId}`);
  const { tags, domainName } = createPreflight.call(
    this,
    logicalId,
    resourceType,
    properties,
    context
  );

  const input: Record<string, unknown> = { DomainName: domainName };
  if (properties['ValidationMethod']) {
    input['ValidationMethod'] = properties['ValidationMethod'];
  }
  const alternativeNames = withoutRefusedEmptyLists(
    'AWS::CertificateManager::Certificate',
    properties,
    'create'
  )['SubjectAlternativeNames'];
  if (Array.isArray(alternativeNames)) {
    input['SubjectAlternativeNames'] = alternativeNames;
  }
  if (Array.isArray(properties['DomainValidationOptions'])) {
    // ACM requires both DomainName and ValidationDomain, so drop entries lacking one (CDK writes
    // HostedZoneId-only entries for DNS validation).
    const options = (properties['DomainValidationOptions'] as Array<Record<string, unknown>>)
      .filter((opt) => opt['DomainName'] && opt['ValidationDomain'])
      .map((opt) => ({
        DomainName: opt['DomainName'],
        ValidationDomain: opt['ValidationDomain'],
      }));
    if (options.length > 0) input['DomainValidationOptions'] = options;
  }
  if (properties['CertificateAuthorityArn']) {
    input['CertificateAuthorityArn'] = properties['CertificateAuthorityArn'];
  }
  if (properties['KeyAlgorithm']) {
    input['KeyAlgorithm'] = properties['KeyAlgorithm'];
  }
  if (properties['RootHierarchyType']) {
    input['RootHierarchyType'] = properties['RootHierarchyType'];
  }
  if (properties['CertificateUsage']) {
    input['CertificateUsage'] = properties['CertificateUsage'];
  }
  const options: Record<string, unknown> = {};
  if (properties['CertificateTransparencyLoggingPreference']) {
    options['CertificateTransparencyLoggingPreference'] =
      properties['CertificateTransparencyLoggingPreference'];
  }
  if (properties['CertificateExport']) {
    options['Export'] = properties['CertificateExport'];
  }
  if (Object.keys(options).length > 0) {
    input['Options'] = options;
  }
  if (tags.length > 0) {
    input['Tags'] = tags;
  }

  // The token makes create retries issue one certificate. ACM requires `\w+`, max 32 chars, so the
  // default hyphenated form is rejected.
  const idempotencyToken = acquireIdempotencyToken({
    scope: 'RequestCertificate',
    logicalId,
    maxLength: 32,
    charset: 'alphanumeric',
  });
  input['IdempotencyToken'] = idempotencyToken.value;

  let requestedArn: string | undefined;

  try {
    const response = await this.acmClient.send(
      new RequestCertificateCommand(input as unknown as RequestCertificateRequest)
    );
    const certificateArn = response.CertificateArn;
    if (!certificateArn) {
      throw new ProvisioningError(
        `RequestCertificate succeeded but no CertificateArn returned for ${logicalId}`,
        resourceType,
        logicalId
      );
    }
    requestedArn = certificateArn;
    reportCreatedResource(logicalId, resourceType, certificateArn);
    this.logger.debug(`Requested ACM certificate: ${certificateArn}`);

    const noWait = process.env['CDKD_NO_WAIT'] === 'true';
    if (!noWait) {
      await this.waitForCertificateIssued(
        certificateArn,
        logicalId,
        resourceType,
        dnsValidationZones(properties)
      );
    } else {
      this.logger.warn(
        `Skipping wait for ACM certificate ${logicalId} (CDKD_NO_WAIT=true). ` +
          `Downstream consumers (CloudFront / ALB) will fail until the cert reaches ISSUED.`
      );
      const zones = dnsValidationZones(properties);
      // --no-wait keeps a pending certificate while its DNS records are added by hand.
      deferReadiness(
        logicalId,
        resourceType,
        certificateArn,
        (signal) =>
          this.waitForCertificateIssued(certificateArn, logicalId, resourceType, zones, signal),
        { notAfterRefusal: true }
      );
    }

    // Do not release on a failure that leaves the certificate in place: the retry would get a new
    // token and request a duplicate.
    idempotencyToken.release();

    return {
      physicalId: certificateArn,
      attributes: {
        Arn: certificateArn,
        CertificateArn: certificateArn,
      },
    };
  } catch (error) {
    const retiredArn = requestedArn;
    const survivorNote = retiredArn
      ? await continueAfterDeadline(() =>
          this.cleanupRequestedCertificate(
            retiredArn,
            logicalId,
            idempotencyToken,
            context?.maskSecrets
          )
        )
      : undefined;
    if (requestedArn && survivorNote === undefined) {
      retractCreatedResource(logicalId, resourceType, requestedArn);
    }

    if (error instanceof CdkdError) {
      if (survivorNote === undefined) throw error;
      const thrown = new ProvisioningError(
        `${error.message} ${survivorNote}`,
        resourceType,
        logicalId,
        requestedArn,
        error
      );
      if (requestedArn) markCreatedBeforeFailure(thrown, logicalId, resourceType, requestedArn);
      throw thrown;
    }
    const cause = error instanceof Error ? error : undefined;
    const build = (text: string): ProvisioningError =>
      new ProvisioningError(
        `Failed to create ACM certificate ${logicalIdShown(logicalId)}: ` +
          (survivorNote !== undefined ? `${text} ${survivorNote}` : text),
        resourceType,
        logicalId,
        requestedArn,
        cause
      );
    if (!requestedArn || survivorNote === undefined) {
      throw this.wrapCaughtError(context?.maskSecrets, error, build);
    }
    const thrown = this.wrapCaughtError(context?.maskSecrets, error, build);
    markCreatedBeforeFailure(thrown, logicalId, resourceType, requestedArn);
    throw thrown;
  }
}

/**
 * Never throws. Deleting loses no DNS work (ACM reuses the CNAME); recording it in state would
 * make the next deploy see NO_CHANGE.
 */
export async function cleanupRequestedCertificate(
  this: ACMCertificateProvider,
  certificateArn: string,
  logicalId: string,
  idempotencyToken: IdempotencyToken,
  maskSecrets: ((text: string) => string) | undefined
): Promise<string | undefined> {
  try {
    await sendCertificateDelete.call(this, certificateArn, logicalId, maskSecrets);
    this.logger.info(
      `Deleted the ACM certificate ${certificateArn} that the failed create of ${logicalId} requested, ` +
        `so nothing is left behind. DNS validation records you have already added stay valid for the retry.`
    );
    // Release the token, or a retry within an hour gets the ARN of the deleted certificate back.
    idempotencyToken.release();
    return undefined;
  } catch (cleanupError) {
    // Match by name too: a re-thrown error can lose the SDK class.
    if (
      cleanupError instanceof ResourceNotFoundException ||
      (cleanupError instanceof Error && cleanupError.name === 'ResourceNotFoundException')
    ) {
      this.logger.info(
        `The ACM certificate ${certificateArn} that the failed create of ${logicalId} requested was already gone; nothing to clean up.`
      );
      idempotencyToken.release();
      return undefined;
    }
    const mask = maskSecrets ?? ((text: string) => text);
    const cleanupFailure = describeAwsFailure(cleanupError);
    const cleanupHead = `Could not delete the ACM certificate ${certificateArn} that the failed create of ${logicalId} requested: `;
    if (cleanupFailure.redacted) {
      this.logger.debug(mask(`${cleanupHead}${cleanupFailure.detail}`));
    }
    this.logger.warn(
      mask(
        `${cleanupHead}${cleanupFailure.redacted ? cleanupFailure.summary : cleanupFailure.detail}`
      )
    );
    // Keep the token (the certificate survives) and keep AWS's text out of the note: retry
    // classification substring-matches the thrown message.
    return (
      `The certificate ${isPlainImportValue(certificateArn) ? certificateArn : VALUE_NOT_SHOWN} this attempt created could NOT be deleted, ` +
      `and cdkd is not tracking it -- retire it with ` +
      `${pasteableAwsCommand()`aws acm delete-certificate --certificate-arn ${certificateArn} --region ${this.regionOfArn(certificateArn)}`.render()} ` +
      `(the reason is in the warning above).`
    );
  }
}
