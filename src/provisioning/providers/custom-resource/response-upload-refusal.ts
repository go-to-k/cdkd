export type ResponseUploadRefusalChannel = 'thrown' | 'log';

export interface ResponseUploadRefusalSignature {
  readonly text: string;
  readonly wholeLine?: true;
  readonly channel: ResponseUploadRefusalChannel;
  readonly handlers: string;
}

const signaturesFor = (status: 400 | 403): readonly ResponseUploadRefusalSignature[] => [
  {
    text: `Unsuccessful HTTP response: ${status}`,
    channel: 'thrown',
    handlers:
      'aws-cdk-lib nodejs-entrypoint (CustomResourceProvider: Custom::VpcRestrictDefaultSG, ' +
      'S3/ECR/Synthetics auto-delete, S3 object copy, S3 BucketDeployment TS handler) and the ' +
      'custom-resources Provider framework',
  },
  {
    text: `Server returned error ${status}:`,
    channel: 'thrown',
    handlers: 'aws-cdk-lib ACM DnsValidatedCertificate handler',
  },
  {
    text: `failed executing request.urlopen(..): HTTP Error ${status}`,
    channel: 'log',
    handlers: 'aws-cdk-lib S3 bucket notifications handler (Python)',
  },
  {
    // The handler URL-quotes this message, so spaces arrive as %20.
    text: `| unable to send response: HTTP%20Error%20${status}`,
    channel: 'log',
    handlers: 'aws-cdk-lib BucketDeployment handler (Python)',
  },
  {
    text: `Status code: ${status}`,
    wholeLine: true,
    channel: 'log',
    handlers: 'the Lambda inline cfn-response module (Node.js and Python)',
  },
];

export const RESPONSE_UPLOAD_REFUSAL_SIGNATURES = signaturesFor(403);

/** S3 answers 400 (`ExpiredToken`) once the signing credentials expired. */
export const RESPONSE_UPLOAD_EXPIRED_SIGNATURES = signaturesFor(400);

export const RESPONSE_UPLOAD_STATUS_IGNORED_HANDLERS: readonly string[] = [
  'aws-cdk-lib LogRetention handler (Custom::LogRetention)',
  'aws-cdk-lib AwsCustomResource handler (Custom::AWS)',
];

export const PROVIDER_FRAMEWORK_LOG_PREFIX = '[provider-framework]';

/**
 * Provider framework tails are excluded: they log user data, and the framework's own refusal is
 * thrown instead.
 */
export function tailCarriesResponseUploadRefusal(
  tail: string | undefined,
  urlExpired = false
): boolean {
  if (tail === undefined || tail.includes(PROVIDER_FRAMEWORK_LOG_PREFIX)) return false;
  return carriesResponseUploadRefusal(tail, urlExpired);
}

export const RESPONSE_UPLOAD_REFUSAL_DOCS_URL =
  'https://cdkd.dev/troubleshooting-deploy/#custom-resource-response-upload-refused-with-http-403';

/**
 * Handler output is untrusted: only decide here, never copy it into a thrown message. A 400 counts
 * only past the URL's expiry: before it, the line is about another request of the handler.
 */
export function carriesResponseUploadRefusal(
  text: string | undefined,
  urlExpired = false
): boolean {
  if (text === undefined || text.length === 0) return false;
  const signatures = urlExpired
    ? [...RESPONSE_UPLOAD_REFUSAL_SIGNATURES, ...RESPONSE_UPLOAD_EXPIRED_SIGNATURES]
    : RESPONSE_UPLOAD_REFUSAL_SIGNATURES;
  for (const sig of signatures) {
    if (sig.wholeLine === true) {
      for (const line of text.split(/\r?\n/)) {
        if (logLineMessage(line) === sig.text) return true;
      }
    } else if (text.includes(sig.text)) {
      return true;
    }
  }
  return false;
}

function logLineMessage(line: string): string {
  const trimmed = line.trim();
  if (trimmed.startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (typeof parsed === 'object' && parsed !== null) {
        const message = (parsed as Record<string, unknown>)['message'];
        if (typeof message === 'string') return message.trim();
      }
    } catch {
      // Not JSON: fall through to the text format.
    }
  }
  const fields = line.split('\t');
  return (fields[fields.length - 1] ?? '').trim();
}

/**
 * Keep constant and free of phrases the retry, auth-propagation and already-deleted classifiers
 * match.
 */
export const RESPONSE_UPLOAD_REFUSAL_HINT =
  'cdkd: the handler could not upload its response to the pre-signed response URL (HTTP 403, ' +
  'or HTTP 400 once the signing credentials expired). ' +
  'Unlike CloudFormation, cdkd signs that URL with your deploy credentials, and the handler ' +
  "sends the upload from the Lambda function's network, not from your host. Common causes: a policy " +
  'condition on the request source (aws:SourceIp, aws:SourceVpce or aws:VpcSourceIp) in an ' +
  'identity policy, permissions boundary, session policy, SCP or RCP that applies to those ' +
  'credentials; or temporary credentials that expired before the handler responded. ' +
  'Deploy from a host the condition allows (AWS CloudShell, if the policy exempts it), or with ' +
  `credentials without that condition that outlast the handler. See ${RESPONSE_UPLOAD_REFUSAL_DOCS_URL}`;

export const RESPONSE_UPLOAD_TIMEOUT_POINTER =
  'If the handler did send a response, its upload to the pre-signed response URL may have ' +
  `been refused (HTTP 403, or HTTP 400 once your deploy credentials expired); see ${RESPONSE_UPLOAD_REFUSAL_DOCS_URL}`;
