/**
 * go-to-k/cdkd#7977: id-form checks for the SDK providers' `readResourceAbsence`
 * (an ARN's region, an SQS queue URL's host). A Lambda or EventBridge read
 * addressed by an ARN of another region can answer `ResourceNotFoundException` from the client's own
 * region, so an ARN id is read only when it names `expectedRegion`. A LEAF but
 * for `canonicalizeRegion` and `errorNamed`.
 */
import { canonicalizeRegion } from '../../utils/aws-partition.js';
import { errorNamed } from '../resource-absence.js';

/** Whether `arn` is `arn:<partition>:<service>:<expectedRegion>:<account>:<rest>` and `rest` matches. */
export function arnInRegion(
  arn: string,
  service: string,
  expectedRegion: string,
  rest: RegExp
): boolean {
  const match = /^arn:[^:]+:([^:]+):([^:]+):(\d{12}):(.+)$/.exec(arn);
  if (!match || match[1] !== service || !rest.test(match[4]!)) return false;
  const expected = canonicalizeRegion(expectedRegion.trim());
  return expected !== '' && canonicalizeRegion(match[2]!) === expected;
}

/**
 * Whether `url` is an SQS queue URL (`https://sqs.<region>.amazonaws.com[.cn]/<account>/<name>`
 * or the legacy `https://<region>.queue.amazonaws.com[.cn]/...`) whose host names
 * `expectedRegion`: the SDK sends a queue-URL call to that host.
 */
export function sqsQueueUrlInRegion(url: string, expectedRegion: string): boolean {
  const match =
    /^https:\/\/(?:sqs\.([a-z0-9-]+)\.amazonaws\.com(?:\.cn)?|([a-z0-9-]+)\.queue\.amazonaws\.com(?:\.cn)?)\/\d{12}\/[\w-]+(?:\.fifo)?$/.exec(
      url
    );
  const urlRegion = match?.[1] ?? match?.[2];
  const expected = canonicalizeRegion(expectedRegion.trim());
  return !!urlRegion && expected !== '' && canonicalizeRegion(urlRegion) === expected;
}

/**
 * Whether a Lambda `FunctionName` value (a name, a partial ARN or a function
 * ARN, each optionally qualified) can be read for absence in `expectedRegion`:
 * a full ARN must name that region, the other forms resolve against the client.
 */
export function lambdaFunctionInRegion(value: string, expectedRegion: string): boolean {
  if (value.startsWith('arn:')) {
    return arnInRegion(value, 'lambda', expectedRegion, /^function:[A-Za-z0-9_-]+(?::[^:]+)?$/);
  }
  return /^(?:\d{12}:function:)?[A-Za-z0-9_-]+(?::[A-Za-z0-9$_-]+)?$/.test(value);
}

/** The Lambda / EventBridge typed not-found, by name. */
export function isResourceNotFound(error: unknown): boolean {
  return errorNamed(error, 'ResourceNotFoundException');
}
