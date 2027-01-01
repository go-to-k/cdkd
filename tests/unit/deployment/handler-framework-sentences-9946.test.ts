/**
 * go-to-k/cdkd#9946 (recurrence of #8106): the class-closure test for "a handler failure that gives
 * no reason is taken for one that does". The population is every sentence the CloudFormation
 * handler framework can render (`ExceptionMessages.java` of cloudformation-cli-java-plugin), not
 * the sentences seen so far: each row says whether it gives a reason.
 */
import { describe, expect, it } from 'vite-plus/test';
import { withRetry } from '../../../src/deployment/retry.js';
import {
  isOpaqueHandlerFailure,
  isOpaqueHandlerText,
} from '../../../src/deployment/retryable-errors/fresh-principal-provenance.js';

type Verdict = 'reasonless' | 'explains' | 'code explains';

/** [code, template, verdict]; `%s` is filled below. */
const FRAMEWORK_MESSAGES: readonly (readonly [code: string, template: string, verdict: Verdict])[] = [
  ['NotStabilized', "Resource of type '%s' with identifier '%s' did not stabilize.", 'reasonless'],
  ['GeneralServiceException', "Error occurred during operation '%s'.", 'reasonless'],
  ['ServiceInternalError', "Internal error reported from downstream service during operation '%s'.", 'reasonless'],
  ['InternalFailure', 'Internal error occurred.', 'reasonless'],
  ['HandlerInternalFailure', 'Internal error occurred in the handler.', 'reasonless'],
  ['InvalidRequest', 'Invalid request provided: %s', 'reasonless'],
  // The network is its own reason, whatever the role's age.
  ['NetworkFailure', "Network failure occurred during operation '%s'.", 'code explains'],
  ['Unknown', 'Unknown error occurred.', 'code explains'],
  ['AccessDenied', "Access denied for operation '%s'.", 'explains'],
  ['UnauthorizedTaggingOperation', 'Unauthorized tagging operation', 'explains'],
  ['AlreadyExists', "Resource of type '%s' with identifier '%s' already exists.", 'explains'],
  ['InvalidCredentials', 'Invalid credentials provided.', 'explains'],
  ['NotFound', "Resource of type '%s' with identifier '%s' was not found.", 'explains'],
  ['NotUpdatable', "Resource of type '%s' with identifier '%s' is not updatable with parameters provided.", 'explains'],
  ['ResourceConflict', "Resource of type '%s' with identifier '%s' has a conflict. Reason: %s.", 'explains'],
  ['ServiceLimitExceeded', "Limit exceeded for resource of type '%s'. Reason: %s", 'explains'],
  ['Throttling', "Rate exceeded for operation '%s'.", 'explains'],
  ['InvalidTypeConfiguration', "Invalid TypeConfiguration provided for type '%s'. Reason: %s", 'explains'],
];

const TYPE = 'AWS::AppSync::SourceApiAssociation';
const IDENTIFIERS = [
  'null',
  '',
  'abc-123',
  'arn:aws:appsync:us-east-1:111122223333:apis/a/sourceApiAssociations/b',
  'left|right',
];

function render(template: string, identifier: string, operation = 'CREATE'): string {
  let args = [operation];
  if (template.includes('of type')) args = [TYPE, identifier, 'busy'];
  return template.replace(/%s/g, () => args.shift() ?? '');
}

const failure = (text: string, code: string, physicalId: string | undefined = 'remnant'): Error =>
  Object.assign(new Error(`CREATE failed for G: ${text}`), {
    name: 'CloudControlOperationFailedError',
    ccOperation: 'CREATE',
    ccErrorCode: code,
    logicalId: 'G',
    physicalId,
  });

/** What a handler appends, prepends or puts into the quoted operation when it does know why. */
const REASONS = [
  'The role is not trusted',
  'AccessDenied',
  'Quota exceeded',
  'certificate must be in us-east-1',
  'Secret not found',
];

describe("the handler framework's sentences (#9946)", () => {
  const cases = FRAMEWORK_MESSAGES.flatMap(([code, template, verdict]) =>
    IDENTIFIERS.map((id) => [code, render(template, id), verdict] as const)
  );

  it.each(cases)('%s: "%s" is %s', (code, text, verdict) => {
    expect(isOpaqueHandlerFailure(failure(text, code))).toBe(verdict === 'reasonless');
    if (verdict === 'explains') expect(isOpaqueHandlerText(text)).toBe(false);
  });

  const reasonless = FRAMEWORK_MESSAGES.filter(([, , verdict]) => verdict === 'reasonless');

  it.each(
    reasonless.flatMap(([code, template]) => REASONS.map((reason) => [code, template, reason] as const))
  )('%s: "%s" with the reason "%s" is not reasonless', (code, template, reason) => {
    const text = render(template, 'null');
    const spelled = [`${text} ${reason}`, `${reason}: ${text}`];
    if (/operation '%s'|provided: %s/.test(template)) spelled.push(render(template, 'null', reason));
    for (const each of spelled) expect(isOpaqueHandlerFailure(failure(each, code))).toBe(false);
  });

  it('a sentence in place of the identifier is a reason', () => {
    const text = render(FRAMEWORK_MESSAGES[0]![1], 'role cannot be assumed');
    expect(isOpaqueHandlerFailure(failure(text, 'NotStabilized'))).toBe(false);
  });
});

describe('a create that "did not stabilize" over a fresh role (#9946)', () => {
  const text = render(FRAMEWORK_MESSAGES[0]![1], 'null');
  const NOW = 10_000_000;
  const run = async (createdAtMs: number | undefined, physicalId: string | undefined) => {
    let calls = 0;
    const outcome = await withRetry(
      async () => {
        if (++calls === 1) {
          const error = failure(text, 'NotStabilized');
          throw Object.assign(error, { physicalId });
        }
        return 'made';
      },
      'G',
      {
        // The association reaches the role only through the merged API.
        freshPrincipalAtMs: ({ indirect }) => (indirect === true ? createdAtMs : undefined),
        now: () => NOW,
        sleep: async () => {},
      }
    ).catch(() => 'failed');
    return { calls, outcome };
  };

  it('is sent again while the role is seconds old', async () => {
    expect(await run(NOW - 5_000, 'assoc')).toEqual({ calls: 2, outcome: 'made' });
  });

  it.each([
    ['no role was written by this deploy', undefined, 'assoc'],
    ['the role is older than the window', NOW - 600_000, 'assoc'],
    ['a made resource could not be named, so a replay could orphan it', NOW - 5_000, undefined],
  ])('fails at once when %s', async (_why, createdAtMs, physicalId) => {
    expect(await run(createdAtMs, physicalId)).toEqual({ calls: 1, outcome: 'failed' });
  });
});
