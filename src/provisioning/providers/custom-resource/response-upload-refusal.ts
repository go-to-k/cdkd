/**
 * A custom resource handler whose cfn-response upload to cdkd's ResponseURL
 * was refused with HTTP 403 (go-to-k/cdkd#8065).
 *
 * CloudFormation's ResponseURL is signed by CloudFormation's own bucket.
 * cdkd's is a pre-signed S3 PUT signed with the DEPLOYING credentials
 * (`generateResponseURL`), and the handler sends it from the Lambda
 * function's network. A policy that conditions those credentials on the
 * caller's SOURCE (`aws:SourceIp`, `aws:SourceVpce`, `aws:VpcSourceIp`), or
 * temporary credentials that expire before the handler responds, refuse that
 * PUT, while cdkd's own placeholder PUT from the deploying host succeeds.
 * The handler then reports only its HTTP client's wording, which names
 * nothing a user can act on.
 *
 * The signatures below are the 403 as each handler family renders it,
 * MEASURED against a real S3 403 (an expired pre-signed PUT, which writes
 * nothing). `response-upload-refusal-cdk-sources.test.ts` pins every
 * aws-cdk-lib-shipped template against the handler sources and classifies
 * every aws-cdk-lib handler that PUTs to `ResponseURL`, so a CDK wording
 * change or a new handler fails CI instead of silently dropping the hint.
 *
 * A LEAF: no imports, so the provider and its tests read one list.
 */

/** Where a signature can reach cdkd. */
export type ResponseUploadRefusalChannel =
  /** The handler THROWS it: the invoke's `FunctionError` payload (and the tail). */
  | 'thrown'
  /** The handler only LOGS it and returns: the invoke's log tail alone. */
  | 'log';

export interface ResponseUploadRefusalSignature {
  /** The text a 403 renders, matched as a case-sensitive substring. */
  readonly text: string;
  /**
   * Match only as the WHOLE message of a log line (after Lambda's
   * tab-separated `timestamp\trequestId\tLEVEL\t` prefix), for a spelling too
   * generic to match as a substring of arbitrary handler output.
   */
  readonly wholeLine?: true;
  readonly channel: ResponseUploadRefusalChannel;
  /** Which handlers render it (documentation; the CDK-source test pins it). */
  readonly handlers: string;
}

export const RESPONSE_UPLOAD_REFUSAL_SIGNATURES: readonly ResponseUploadRefusalSignature[] = [
  {
    // `new Error(\`Unsuccessful HTTP response: ${statusCode}\`)`, thrown after
    // the handler's own retries.
    text: 'Unsuccessful HTTP response: 403',
    channel: 'thrown',
    handlers:
      'aws-cdk-lib nodejs-entrypoint (CustomResourceProvider: Custom::VpcRestrictDefaultSG, ' +
      'S3/ECR/Synthetics auto-delete, S3 object copy) and the custom-resources Provider framework',
  },
  {
    // `new Error(\`Server returned error ${statusCode}: ${statusMessage}\`)`;
    // the handler catches the SUCCESS refusal, logs it, and throws on the
    // FAILED report's refusal.
    text: 'Server returned error 403:',
    channel: 'thrown',
    handlers: 'aws-cdk-lib ACM DnsValidatedCertificate handler',
  },
  {
    // `print("send(..) failed executing request.urlopen(..): " + str(e))`,
    // urllib's `HTTPError` rendering `HTTP Error 403: Forbidden`.
    text: 'failed executing request.urlopen(..): HTTP Error 403',
    channel: 'log',
    handlers: 'aws-cdk-lib S3 bucket notifications handler (Python)',
  },
  {
    // `logger.exception("| unable to send response: %s" % sanitize_message(str(e)))`;
    // `sanitize_message` URL-quotes, so the spaces arrive as `%20`.
    text: '| unable to send response: HTTP%20Error%20403',
    channel: 'log',
    handlers: 'aws-cdk-lib BucketDeployment handler (Python)',
  },
  {
    // The Lambda inline `cfn-response` module (a ZipFile handler's
    // `require('cfn-response')` / `import cfnresponse`): Node logs
    // `"Status code: " + parseInt(statusCode)`, Python
    // `print("Status code:", response.status)`. Neither raises on a 403.
    // Not shipped in aws-cdk-lib, so not pinned there.
    text: 'Status code: 403',
    wholeLine: true,
    channel: 'log',
    handlers: 'the Lambda inline cfn-response module (Node.js and Python)',
  },
];

/**
 * aws-cdk-lib handlers that PUT to `ResponseURL` but never read the status
 * code (`https.request(options, resolve)`): a 403 leaves no trace cdkd can
 * read, so only the response-wait timeout's pointer reaches the user.
 */
export const RESPONSE_UPLOAD_STATUS_IGNORED_HANDLERS: readonly string[] = [
  'aws-cdk-lib LogRetention handler (Custom::LogRetention)',
  'aws-cdk-lib AwsCustomResource handler (Custom::AWS)',
];

/**
 * The prefix the custom-resources Provider framework writes on every log line
 * (`util.log`). Its dispatch tail is never read as a refused upload: the
 * framework's own refusal throws, and its async dispatch logs user data.
 */
export const PROVIDER_FRAMEWORK_LOG_PREFIX = '[provider-framework]';

/**
 * Whether an invoke's decoded log TAIL shows a refused response upload. A
 * Provider framework tail never does: the framework's own refusal is THROWN
 * (it reaches cdkd as the FunctionError payload, read without this
 * exclusion), and its dispatch logs the user's properties, onEvent result
 * and Data, where the same text is DATA.
 */
export function tailCarriesResponseUploadRefusal(tail: string | undefined): boolean {
  if (tail === undefined || tail.includes(PROVIDER_FRAMEWORK_LOG_PREFIX)) return false;
  return carriesResponseUploadRefusal(tail);
}

/** The troubleshooting entry every hint below points at. */
export const RESPONSE_UPLOAD_REFUSAL_DOCS_URL =
  'https://cdkd.dev/troubleshooting-deploy/#custom-resource-response-upload-refused-with-http-403';

/**
 * Whether handler output (a `FunctionError` payload or a decoded log tail)
 * carries a refused response upload. Handler output is untrusted, so this
 * only DECIDES; the text itself never reaches a thrown message from here.
 */
export function carriesResponseUploadRefusal(text: string | undefined): boolean {
  if (text === undefined || text.length === 0) return false;
  for (const sig of RESPONSE_UPLOAD_REFUSAL_SIGNATURES) {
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

/**
 * A Lambda log line's own message: the `message` field of a JSON-format line
 * (`LoggingConfig.LogFormat: JSON`), else the text after the last tab of
 * the text-format `timestamp\trequestId\tLEVEL\t` prefix.
 */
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
 * The cdkd-authored explanation appended when a signature matched. A
 * CONSTANT, so nothing handler-supplied reaches a persisted message through
 * it, and free of every phrase cdkd's retry, authorization-propagation and
 * already-deleted classifiers match by substring (pinned in
 * `response-upload-refusal.test.ts`).
 */
export const RESPONSE_UPLOAD_REFUSAL_HINT =
  'cdkd: the handler could not upload its response to the pre-signed response URL (HTTP 403). ' +
  'Unlike CloudFormation, cdkd signs that URL with your deploy credentials, and the handler ' +
  "sends the upload from the Lambda function's network, not from your host. Common causes: a policy " +
  'condition on the request source (aws:SourceIp, aws:SourceVpce or aws:VpcSourceIp) in an ' +
  'identity policy, permissions boundary, session policy, SCP or RCP that applies to those ' +
  'credentials; or temporary credentials whose session ended before the handler responded. ' +
  'Deploy from a host the condition allows (AWS CloudShell, if the policy exempts it), or with ' +
  `credentials without that condition. See ${RESPONSE_UPLOAD_REFUSAL_DOCS_URL}`;

/**
 * Appended to every response-wait timeout: the handlers that ignore the
 * status code, the async Provider framework (whose upload runs in a Step
 * Functions-driven Lambda cdkd never reads), and an SNS-backed handler all
 * leave the refusal invisible to cdkd. A pointer, worded as a possibility.
 */
export const RESPONSE_UPLOAD_TIMEOUT_POINTER =
  'If the handler did send a response, its upload to the pre-signed response URL may have ' +
  `been refused (HTTP 403); see ${RESPONSE_UPLOAD_REFUSAL_DOCS_URL}`;
