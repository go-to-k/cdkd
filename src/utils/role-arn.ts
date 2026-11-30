import { STSClient, AssumeRoleCommand, type AssumeRoleCommandInput } from '@aws-sdk/client-sts';
import { getLogger } from './logger.js';
import {
  ambientCredentialConfig,
  clientDefaultsFor,
  credentialFingerprint,
} from './ambient-client-defaults.js';
import {
  awsClientDefaults,
  getAssumedRoleCredentials,
  setAssumedRoleCredentials,
  setPreAssumeEnvCredentials,
  SECOND_ROLE_PUBLISH_REFUSAL,
} from './aws-client-defaults.js';
import { canonicalizeRegion } from './aws-partition.js';
import { readEnvCredentials } from './caller-credentials.js';
import { describeAwsFailure } from './aws-failure-text.js';
import { displayAwsMessage, displayIdent, ROLE_ARN_MAX_CODE_POINTS } from './display-safe.js';

/**
 * Temporary AWS credentials produced by `sts:AssumeRole`. Shape mirrors the
 * `credentials` field that the AWS SDK v3 client constructors accept (the
 * S3State backend's `S3ClientOptions.credentials` lines up too), so a caller
 * can pass the value straight through to `new S3Client({ credentials })`.
 *
 * `expiration` is captured so the per-deploy cache below can detect when a
 * cached entry has aged out within the same process lifetime (rare — STS
 * default session is 1 hour and a single `cdkd deploy` run typically
 * completes well within that — but a long-running deploy of a >1h stack
 * would otherwise hit `ExpiredTokenException` on the next state read).
 */
export interface AwsCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken: string;
  expiration?: Date;
}

/**
 * Process-lifetime cache of assumed credentials keyed by RoleArn AND the
 * SOURCE identity the `sts:AssumeRole` hop runs as.
 *
 * Storing the in-flight `Promise` (rather than the resolved value) collapses
 * concurrent first-time callers into a single `sts:AssumeRole` request. After
 * the promise resolves we keep the same entry for subsequent callers so a
 * stack that references the same producer N times via `Fn::GetStackOutput`
 * only pays the STS hop once.
 *
 * Not keyed by region, because STS credentials are global — assumed
 * credentials work against any region's service endpoint. The downstream S3
 * client built from these credentials picks its own region via
 * `GetBucketLocation`.
 *
 * KEYED BY THE SOURCE IDENTITY TOO (issue
 * [#3588](https://github.com/go-to-k/cdkd/issues/3588)): the hop runs as the
 * ACTIVE `AwsClients`' credential configuration, and a library caller can
 * install (`setAwsClients`) two different explicit credentials in one process,
 * as can cdkd's own per-stack scopes. Keyed by RoleArn alone, the second would be handed
 * credentials the FIRST identity obtained — a role the second one may not even
 * be trusted to assume. The source half is `credentialFingerprint`'s (profile +
 * access key id, never secret material).
 *
 * **Expiration handling**: on every cache hit, the cached credentials'
 * `expiration` is compared against `Date.now()` with a 60-second safety
 * buffer to avoid the "STS expires 1-2s early due to clock skew" race.
 * Expired entries are evicted and a fresh AssumeRole is issued.
 *
 * **Rejection handling**: when the in-flight promise rejects (e.g.
 * transient STS throttle, AccessDenied), the cache entry is evicted so a
 * subsequent caller will retry. Without this, a single transient failure
 * would pin the rest of the deploy to the same error.
 */
const crossAccountCredentialsCache = new Map<string, Promise<AwsCredentials>>();

/**
 * Safety buffer applied when checking whether cached credentials are still
 * valid. STS occasionally reports `Expiration` 1-2 seconds AFTER the moment
 * the token actually stops working (clock skew between AWS's auth plane and
 * the local machine), so we evict the cache entry one minute BEFORE the
 * recorded expiration to keep long-running deploys safe.
 */
const CRED_EXPIRY_SAFETY_MS = 60_000;

/**
 * Reset the cross-account credentials cache. Used by tests to isolate cases;
 * production code never needs to call this.
 */
export function clearCrossAccountCredentialsCache(): void {
  crossAccountCredentialsCache.clear();
}

/**
 * Regex for an IAM role ARN. Accepts every published AWS partition
 * (`aws`, `aws-us-gov`, `aws-cn`, `aws-iso`, `aws-iso-b`, etc. — matched
 * loosely as `aws[a-z0-9-]*`) and any role-name shape including
 * service-linked roles with a `/path/` prefix
 * (e.g. `arn:aws:iam::111122223333:role/aws-service-role/.../AWSServiceRoleForX`).
 *
 * Capture group 1 is the partition, group 2 is the 12-digit account ID.
 */
const IAM_ROLE_ARN_RE = /^arn:(aws[a-z0-9-]*):iam::(\d{12}):role\/[\w+=,.@-]+(?:\/[\w+=,.@-]+)*$/;

/**
 * Upper bound on a role ARN cdkd will SEND to STS or accept as one: the
 * documented maximum of `AssumeRole`'s `RoleArn` parameter in the STS API
 * reference (issue [#2348](https://github.com/go-to-k/cdkd/issues/2348),
 * following cdk-local#607).
 *
 * The receiver's number rather than a tighter guess derived from IAM's own
 * limits: the job is stopping an UNBOUNDED value (a flag, a template literal, a
 * state record) from being sent and printed, not re-deriving IAM's schema.
 * Compared on UTF-16 units, exact for every value {@link isIamRoleArn} can
 * accept (printable ASCII only) and a safe over-approximation for the rest.
 */
export const IAM_ROLE_ARN_MAX_LENGTH = 2048;

/**
 * The SHAPE an IAM role ARN must have before cdkd sends it as
 * `AssumeRoleCommand.RoleArn` or adopts it as an execution role
 * (issue [#2348](https://github.com/go-to-k/cdkd/issues/2348)) — the same
 * pattern cdk-local owns as `isIamRoleArn`, which that package does not export.
 *
 * Deliberately LOOSER than {@link IAM_ROLE_ARN_RE} above, and the two answer
 * different questions. That one is a PARSE: `Fn::GetStackOutput` derives the
 * producer's state bucket from the 12-digit account it captures, so it must be
 * exact. This one is a BOUND on what may leave the process, and must not refuse
 * a role IAM itself accepts: IAM's path grammar admits `\u0021` through
 * `\u007F`, i.e. `( ) ! # $ % & * [ ]` that `IAM_ROLE_ARN_RE`'s `[\w+=,.@-]`
 * rejects. The class here is `[!-~]`, one character SHORT of that: DEL
 * (`\u007F`) is refused deliberately, since it is a terminal control
 * character and a role path carrying it is not worth rendering or sending.
 * The account stays `[0-9]+` because AWS rejects a wrong account far better
 * than a regex can. The partition is `[A-Za-z0-9-]+`, open-ended so a
 * partition AWS has not launched yet is not refused by name.
 *
 * ANCHORED AT BOTH ENDS. The pattern this replaced for `--assume-role`
 * (`/^arn:[^:]+:iam::\d+:role\//`) was anchored at the start only, so a value
 * carrying a newline, an ESC sequence or megabytes of anything after `role/`
 * passed; several resolution points asked even less (`startsWith('arn:')`).
 *
 * LINEAR: each quantified class is disjoint from the literal after it, and the
 * one that is not (`[!-~]+`) is the last element before `$`. The length bound in
 * {@link isIamRoleArn} runs BEFORE the match, so the pattern never sees an
 * unbounded string.
 */
const IAM_ROLE_ARN_SHAPE_RE = /^arn:[A-Za-z0-9-]+:iam::[0-9]+:role\/[!-~]+$/;

/**
 * The ONE answer to "is this a role ARN cdkd may send to STS?" (issue
 * [#2348](https://github.com/go-to-k/cdkd/issues/2348)). Every
 * `AssumeRoleCommand` send site refuses a value this rejects
 * ({@link assertSendableRoleArn}), and every point that resolves a role ARN from
 * a template, a state record or a flag asks it rather than paraphrasing it.
 */
export function isIamRoleArn(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  if (value.length > IAM_ROLE_ARN_MAX_LENGTH) return false;
  return IAM_ROLE_ARN_SHAPE_RE.test(value);
}

/**
 * The sentence a send site throws when {@link isIamRoleArn} refuses a value.
 * One spelling so every refusal reads the same. The value is rendered through
 * `displayIdent` with the role-ARN cap, which both sanitizes it and names how
 * many characters a cut withheld — the refused value is by construction one no
 * shape test accepted, so it is the most untrusted text on the line.
 */
export function refusedRoleArnMessage(value: unknown): string {
  // An EMPTY value (`--role-arn ""`) says so, rather than `displayIdent`'s
  // generic `<unrenderable>`, which reads as if the value were binary.
  return (
    // cdkd-raw-beside-safe: `IAM_ROLE_ARN_MAX_LENGTH` is this module's own
    // numeric constant, so it carries no caller-controlled bytes; the refused
    // value beside it is the untrusted operand and goes through `displayIdent`,
    // whose cut marker already names how many characters a long value withheld.
    // cdkd-arn-display: the raw operand is the LENGTH CONSTANT, a number, not an
    // ARN; its name carries `ROLE_ARN` only because it bounds one.
    `AssumeRole refused: the role ARN is not a well-formed IAM role ARN ` +
    `(expected arn:<partition>:iam::<account>:role/<name>, at most ${IAM_ROLE_ARN_MAX_LENGTH} characters): ` +
    `${shownRefusedValue(value)}. Nothing was sent to STS.`
  );
}

function shownRefusedValue(value: unknown): string {
  if (value === '') return '(empty)';
  return displayIdent(value, { maxCodePoints: ROLE_ARN_MAX_CODE_POINTS });
}

/**
 * Throw {@link refusedRoleArnMessage} unless `roleArn` is well-formed.
 * {@link sendableAssumeRoleCommand} calls it before it builds any command, so
 * no value reaches STS unchecked whichever path resolved it; a send site may
 * also call it EARLIER, before it builds a client. `makeError` lets a site keep
 * its own error class.
 */
export function assertSendableRoleArn(
  roleArn: unknown,
  makeError: (message: string) => Error = (message) => new Error(message)
): asserts roleArn is string {
  if (typeof roleArn !== 'string' || !isIamRoleArn(roleArn)) {
    throw makeError(refusedRoleArnMessage(roleArn));
  }
}

/**
 * The ONLY way `src/**` builds an `AssumeRoleCommand` (issue
 * [#2348](https://github.com/go-to-k/cdkd/issues/2348)): the command cannot
 * exist without its `RoleArn` having passed {@link assertSendableRoleArn}, so
 * "every send is guarded" is a property of this function rather than of each
 * call site's statement order. `tests/unit/utils/role-arn-shape.test.ts` fences
 * the other half — no `AssumeRole*Command` / `fromTemporaryCredentials` /
 * `.assumeRole(` anywhere else under `src/**`.
 *
 * Send sites still call {@link assertSendableRoleArn} earlier where that
 * refuses before a client is built or a `try` would re-word the refusal; this
 * is the backstop that makes forgetting that call harmless.
 */
export function sendableAssumeRoleCommand(
  input: AssumeRoleCommandInput,
  makeError?: (message: string) => Error
): AssumeRoleCommand {
  assertSendableRoleArn(input.RoleArn, makeError);
  return new AssumeRoleCommand(input);
}

/**
 * Validate an ARN a user typed as a flag VALUE (`--assume-role <arn>` on
 * `cdkd local invoke` / `local invoke-agentcore`): trimmed, then refused with a
 * thrown error rather than left to the send-site guard. Left there, the refusal
 * is caught by the command's STS-failure arm and quietly falls back to the
 * developer's shell credentials — the broader identity the flag was passed to
 * avoid (issue [#2348](https://github.com/go-to-k/cdkd/issues/2348)).
 */
export function explicitRoleArnOrThrow(
  flag: string,
  raw: string,
  makeError: (message: string) => Error = (message) => new Error(message)
): string {
  const trimmed = raw.trim();
  if (!isIamRoleArn(trimmed)) {
    // cdkd-raw-beside-safe: `flag` is a caller LITERAL (the flag's own name,
    // e.g. `'--assume-role'`); the untrusted value is rendered inside
    // `refusedRoleArnMessage` through `displayIdent`.
    throw makeError(`Invalid ${flag} value: ${refusedRoleArnMessage(raw)}`);
  }
  return trimmed;
}

/**
 * Refuse a role-ARN flag value at a command's ENTRY, without trimming — for
 * the flags whose value is sent as typed (`--ecr-role-arn`,
 * `--assume-task-role <arn>`), so the entry check is exactly the send-site
 * check, only earlier (issue [#2348](https://github.com/go-to-k/cdkd/issues/2348)).
 */
export function assertFlagRoleArn(
  flag: string,
  value: string,
  makeError: (message: string) => Error = (message) => new Error(message)
): void {
  // cdkd-raw-beside-safe: `flag` is a caller LITERAL (the flag's own name);
  // the untrusted value is rendered inside `refusedRoleArnMessage`.
  assertSendableRoleArn(value, (message) => makeError(`Invalid ${flag} value: ${message}`));
}

/**
 * Parse an IAM role ARN into its component parts.
 *
 * @param roleArn  The full role ARN to parse.
 * @returns        `{ partition, accountId }` on success, `null` on a
 *                 structurally-invalid input. The caller is responsible for
 *                 surfacing a clear error message when this returns `null`.
 */
export function parseIamRoleArn(roleArn: string): { partition: string; accountId: string } | null {
  // The length bound first, so the strict parse is a SUBSET of `isIamRoleArn`
  // in both dimensions, not only in charset.
  if (roleArn.length > IAM_ROLE_ARN_MAX_LENGTH) return null;
  const match = IAM_ROLE_ARN_RE.exec(roleArn);
  if (!match || !match[1] || !match[2]) return null;
  return { partition: match[1], accountId: match[2] };
}

/**
 * Assume an IAM role across accounts and return temporary credentials for
 * reading the producer account's cdkd state bucket.
 *
 * **Why a dedicated helper (instead of reusing `applyRoleArnIfSet`).** The
 * `--role-arn` flag publishes its assumed credentials process-wide, so
 * EVERY subsequent SDK client picks them up. That is the right
 * behavior for the CLI-wide flag, but the wrong behavior for cross-account
 * `Fn::GetStackOutput`: the producer's role should authorize ONLY the S3
 * state read, not the consumer's provisioning calls (which still run under
 * the consumer account's normal credentials). Threading the credentials
 * through a fresh `S3Client` via this helper keeps the scope narrow.
 *
 * **Why cache per RoleArn (and source identity) for the process lifetime.** A multi-resource
 * stack typically references `Fn::GetStackOutput` from many template sites
 * (every IAM policy / Lambda env / ALB listener that pulls a shared VPC ID
 * from a platform stack). Assuming the role once per deploy is sufficient;
 * the cached credentials are valid for the STS session lifetime (default
 * 1 hour) which dwarfs the typical deploy duration.
 *
 * **Cache miss / refresh paths.** On every call we look up the cached
 * entry. If it exists AND its `Expiration` is still further in the
 * future than {@link CRED_EXPIRY_SAFETY_MS}, we return it. Otherwise the
 * entry is evicted and a fresh AssumeRole hop runs — important for
 * deploys longer than the 1-hour STS session window (multi-stack
 * `--all` runs, big Custom-Resource trees, etc.).
 *
 * **Rejection handling.** When the underlying STS call throws (e.g.
 * transient throttle, AccessDenied, trust policy mismatch), the cache
 * entry is evicted INSIDE the IIFE before the error propagates, so a
 * subsequent caller will retry the AssumeRole hop rather than getting
 * pinned to the same rejection. Concurrent first-time callers still
 * share the SAME in-flight promise (so a single failure surfaces
 * uniformly), but the next caller after rejection gets a clean slate.
 */
export async function assumeRoleForCrossAccountStateRead(roleArn: string): Promise<AwsCredentials> {
  // ONE reading of the source identity, used for both the cache key and the
  // STS client below, so the entry is always filed under the identity that
  // actually obtained it.
  const sourceConfig = ambientCredentialConfig();
  const cacheKey = JSON.stringify([credentialFingerprint(sourceConfig), roleArn]);
  const cached = crossAccountCredentialsCache.get(cacheKey);
  if (cached) {
    // Concurrent callers MUST share the same in-flight promise —
    // including its rejection. We propagate cached.then's outcome
    // directly: on resolve, check the expiration and either return
    // the creds or fall through to a fresh AssumeRole; on reject,
    // the cached promise's error surfaces uniformly to every concurrent
    // caller rather than cascading retries within the same call.
    // Subsequent calls (after the rejection / expiration) will see
    // an evicted cache entry and trigger a fresh STS hop.
    const cachedCreds = await cached;
    // Cached entry is still valid if either:
    //   (a) no expiration was recorded (defensive — STS always returns
    //       Expiration in practice but the type is optional), OR
    //   (b) the recorded expiration is still further in the future
    //       than our safety buffer.
    if (
      !cachedCreds.expiration ||
      Date.now() < cachedCreds.expiration.getTime() - CRED_EXPIRY_SAFETY_MS
    ) {
      return cachedCreds;
    }
    // Expired (or within the safety buffer) — evict and fall through
    // to the fresh AssumeRole path below.
    crossAccountCredentialsCache.delete(cacheKey);
  }

  const promise = (async (): Promise<AwsCredentials> => {
    const logger = getLogger().child('role-arn');
    // The SAME binding the `--role-arn` path below has carried since issue
    // [#2170](https://github.com/go-to-k/cdkd/issues/2170), added here by issue
    // [#3397](https://github.com/go-to-k/cdkd/issues/3397). This function is
    // the CROSS-ACCOUNT `Fn::GetStackOutput` twin and its five renders were all
    // raw — one FILE adopting a rule in one of its two functions is the exact
    // shape `display-safe.ts`'s own header describes ("widened BY HAND one
    // module at a time and missing an instance every round"), and here the
    // module was not even the unit that got missed.
    //
    // `roleArn` is a LITERAL from the user's own template and NOTHING has
    // validated its shape at this point: `parseIamRoleArn` runs in the
    // resolver's `getCrossAccountStackState`, which is only one of this
    // function's callers.
    const displayRoleArn = displayIdent(roleArn, { maxCodePoints: ROLE_ARN_MAX_CODE_POINTS });
    logger.debug(`Assuming role for cross-account state read: ${displayRoleArn}`);

    // The SOURCE identity of the hop is the active `AwsClients`' (issue
    // #3588): an explicit `AwsClientConfig.credentials` has no environment
    // path, so `awsClientDefaults()` alone took this hop as the default chain.
    // Before the client is built, and inside the IIFE so the refusal takes the
    // same cache-eviction path as an STS rejection.
    assertSendableRoleArn(roleArn);
    const sts = new STSClient({ ...clientDefaultsFor(sourceConfig) });
    try {
      let response;
      try {
        response = await sts.send(
          sendableAssumeRoleCommand({
            RoleArn: roleArn,
            RoleSessionName: `cdkd-xacc-${Date.now()}`,
            DurationSeconds: 3600,
          })
        );
      } catch (err) {
        // Wrap STS errors with a trust-policy hint — the most common
        // cross-account misconfiguration is the producer's role not
        // allowing the consumer's principal in its trust policy, and
        // the raw SDK error ("AccessDenied: User ... is not authorized
        // to perform: sts:AssumeRole on resource: ...") is opaque to
        // anyone who hasn't seen it before.
        // `message` is sanitized BESIDE the ARN, not instead of it (issue
        // go-to-k/cdkd#3397). STS answers an unparseable `RoleArn` with a
        // `ValidationError` that ECHOES THE SUBMITTED VALUE VERBATIM, so
        // guarding only the interpolation two words left would leave the same
        // bytes arriving through the error text — the "sanitized one value and
        // rendered its NEIGHBOUR raw" shape
        // `tests/unit/cli/local-profile-display-population.test.ts` derives.
        // `displaySafe` for the message because AWS's own wording legitimately
        // carries non-ASCII, where `asciiOnly` would delete a whole sentence.
        // CAPPED as well as sanitized: STS echoes an unparseable RoleArn back
        // verbatim, so this message's length is the submitter's choice and an
        // oversized ARN would flood past the cap the ARN itself just paid.
        const message = displayAwsMessage(describeAwsFailure(err).detail);
        throw new Error(
          `AssumeRole into ${displayRoleArn} failed: ${message}. ` +
            `If this is a trust-policy issue, the producer's role must allow sts:AssumeRole ` +
            `from the consumer's principal. See https://cdkd.dev/cross-stack-internals/#iam-permissions for the trust-policy setup.`,
          { cause: err instanceof Error ? err : undefined }
        );
      }
      if (!response.Credentials) {
        throw new Error(
          `AssumeRole for cross-account Fn::GetStackOutput returned no credentials (RoleArn=${displayRoleArn})`
        );
      }
      const { AccessKeyId, SecretAccessKey, SessionToken, Expiration } = response.Credentials;
      if (!AccessKeyId || !SecretAccessKey || !SessionToken) {
        throw new Error(
          `AssumeRole response missing required credentials fields for cross-account state read (RoleArn=${displayRoleArn})`
        );
      }
      // cdkd-raw-beside-safe: `Expiration` is an STS-returned `Date` and
      // `toISOString()` emits a fixed ISO-8601 form, so the raw operand carries
      // no caller-controlled bytes at all -- the literal `'unknown'` fallback
      // even less. The ARN beside it is the untrusted value and is sanitized.
      logger.info(
        `Assumed role for cross-account state read: ${displayRoleArn} (session expires ${
          Expiration?.toISOString() ?? 'unknown'
        })`
      );
      return {
        accessKeyId: AccessKeyId,
        secretAccessKey: SecretAccessKey,
        sessionToken: SessionToken,
        ...(Expiration && { expiration: Expiration }),
      };
    } finally {
      sts.destroy();
    }
  })().catch((err) => {
    // Evict the cache entry on rejection so subsequent calls retry the
    // STS hop instead of getting pinned to a transient failure. The
    // identity check (=== promise) guards against an edge case where a
    // concurrent caller has already started a fresh AssumeRole after
    // detecting expiration — in that case we don't want to clobber the
    // new entry.
    if (crossAccountCredentialsCache.get(cacheKey) === promise) {
      crossAccountCredentialsCache.delete(cacheKey);
    }
    throw err;
  });

  crossAccountCredentialsCache.set(cacheKey, promise);
  return promise;
}

/**
 * The region `applyRoleArnIfSet`'s `sts:AssumeRole` hop is sent to (issue
 * go-to-k/cdkd#7374).
 *
 * The same order as `resolveEffectiveRegion` in `src/cli/region-options.ts`,
 * which `src/utils/**` cannot import: `--region` -> `AWS_REGION` ->
 * `AWS_DEFAULT_REGION` -> the SDK chain (the profile's `region =`) ->
 * `us-east-1`. The SDK chain alone never reads `AWS_DEFAULT_REGION`, so a CI
 * job exporting only that variable failed here with "Region is missing" while
 * the rest of the command resolved the variable.
 *
 * The `us-east-1` step matches the AWS CDK CLI. The region only picks the STS
 * endpoint — assumed credentials work in every region of their partition — so
 * a command that needs no region (`synth`, `list`) runs with `--role-arn` as it
 * does without. Outside the `aws` partition `us-east-1` cannot answer, so that
 * case refuses and names the fix instead.
 */
async function resolveAssumeRoleRegion(
  optionRegion: string | undefined,
  roleArn: string,
  displayRoleArn: string
): Promise<string> {
  const named = canonicalizeRegion(
    optionRegion || process.env['AWS_REGION'] || process.env['AWS_DEFAULT_REGION']
  );
  if (named) return named;

  const probe = new STSClient({ ...awsClientDefaults({ ignoreAssumedRole: true }) });
  try {
    const fromChain = canonicalizeRegion(await probe.config.region());
    if (fromChain) return fromChain;
  } catch (err) {
    // A client with no resolvable region REJECTS: "nothing configured". Any
    // other rejection (an unreadable config file) lands here too, so it is
    // named at debug level rather than hidden behind the fallback.
    getLogger()
      .child('role-arn')
      .debug(
        `The SDK chain resolved no region: ${displayAwsMessage(err instanceof Error ? err.message : String(err))}`
      );
  } finally {
    probe.destroy();
  }

  // `assertSendableRoleArn` has run, so the value is `arn:<partition>:iam::...`.
  const partition = roleArn.split(':')[1];
  if (partition !== 'aws') {
    throw new Error(
      `AssumeRole for ${displayRoleArn} needs a region in its partition, and none is ` +
        'configured: pass --region or set AWS_REGION.'
    );
  }
  getLogger()
    .child('role-arn')
    .debug('No region configured for the AssumeRole call; using us-east-1.');
  return 'us-east-1';
}

/**
 * Resolve the role-arn argument (CLI flag or `CDKD_ROLE_ARN` env var) and,
 * when set, assume the role and write the resulting temporary credentials
 * into `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` / `AWS_SESSION_TOKEN`
 * for the rest of the process.
 *
 * **Why not threaded credentials.** cdkd constructs ~13 independent
 * `AwsClients` instances across deploy / destroy / state / import / etc.
 * paths (each with its own region, sometimes — e.g. the state-bucket
 * client lives in a different region from the provisioning clients).
 * Threading a `credentials` object through every site is high churn for
 * an opt-in flag, so the assumed credentials are published ONCE, at the
 * command's entry, through two channels that between them reach every
 * consumer:
 *
 * 1. `setAssumedRoleCredentials` (`src/utils/aws-client-defaults.ts`) —
 *    every SDK client under `src/**` is required to spread
 *    `awsClientDefaults(...)` FIRST, so all of them receive the role as an
 *    EXPLICIT `credentials` value, which outranks a `profile` on the same
 *    config. That helper's header carries the full reasoning.
 * 2. The `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` / `AWS_SESSION_TOKEN`
 *    env vars — for the consumers channel 1 cannot reach: cdk-local's own
 *    SDK clients and the CDK app subprocess, which inherit this process's
 *    environment.
 *
 * **Why channel 1 exists, and why `AWS_PROFILE` is nonetheless LEFT ALONE.**
 * Channel 2 used to be the whole mechanism, and it is silently inert
 * whenever a profile is selected: `@aws-sdk/credential-provider-node`
 * skips the env-var provider once `AWS_PROFILE` is set, so
 * `--profile ci --role-arn <r>` assumed the role, reported it assumed,
 * and then ran every call as `ci` — potentially in a different account
 * (issue [#3130](https://github.com/go-to-k/cdkd/issues/3130)). Deleting
 * `AWS_PROFILE` would not have fixed that on its own (cdkd also passes
 * `profile` as an explicit client-config key, which outranks the
 * environment), and it costs something real: `AWS_PROFILE` is the only
 * region source `Synthesizer.resolveSdkDefaultRegion` has when the user
 * exported a profile rather than passing `--profile`, so clearing it would
 * silently drop the CDK app's `CDK_DEFAULT_REGION` and synthesize an
 * env-agnostic stack for a different region than the profile named.
 *
 * **The one consumer channel 2 must NOT reach.** `cdkd local *` copies the
 * same three environment variables into the emulated Lambda / AgentCore
 * container, so the role reached the USER'S OWN CODE — which is what
 * `--assume-role` is for, and never what `--role-arn` asked for. Channel 1's
 * `ignoreAssumedRole` opt-out cannot express that here, because the value is
 * not a client config but three variables whose original contents the
 * overwrite below destroys. So the caller's own triple is SNAPSHOTTED first
 * (`setPreAssumeEnvCredentials`), and the local surface's forwarding sites
 * restore it — or, when the caller had none, strip the role's.
 * `src/utils/caller-credentials.ts` owns that decision and its reasoning.
 *
 * So the split is by ROLE, not by channel: `--role-arn` decides the
 * IDENTITY (channel 1, every client under `src/**`), and the profile keeps
 * the two jobs an assumed role cannot do — answering the `AssumeRole`
 * below, and supplying shared-config settings such as the region. The
 * bound that leaves: with both in play, a client built OUTSIDE `src/**`
 * still resolves the profile, because channel 2 stays inert for it.
 *
 * **What the assumed role must carry.** Unlike `cdk deploy`, cdkd does
 * NOT route through CloudFormation. There is no cfn-exec-role to
 * delegate to. Every IAM / EC2 / Lambda / etc. API call is issued from
 * the cdkd process directly. The role you pass to `--role-arn` (or set
 * in `CDKD_ROLE_ARN`) must therefore carry the actions for the resource
 * types being deployed plus cdkd's own bookkeeping set (Cloud Control,
 * `cloudformation:DescribeType` / `ListExports` / `DescribeStacks`,
 * `sts:GetCallerIdentity`, the state and asset storage) — i.e. exactly what the
 * caller's own principal would otherwise have needed, not
 * `AdministratorAccess`. CDK CLI's `cdk-hnb659fds-deploy-role-*` is NOT
 * sufficient — that role only carries CFn + asset-publish permissions.
 *
 * **Once per process, enforced at both ends.** Every command handler calls this
 * exactly once, at its entry, and a second call cannot quietly work: the
 * `AssumeRole` hop below opts out of the published role (so it is answered by
 * the identity the user started with, never by role A assuming role B — a chain
 * AWS caps at one hour and refuses unless B's trust policy names A), and
 * `setAssumedRoleCredentials` then REFUSES the second publish outright. Both
 * are needed: the opt-out alone would let two identities coexist, and the
 * refusal alone would leave the hop chaining.
 *
 * Default session duration is 1 hour. For longer-running deploys, the
 * caller should re-issue the cdkd command (the in-flight credentials
 * stay valid until expiry, but a re-run is the simplest recovery for
 * the rare case where a deploy outlives them). Nothing refreshes them —
 * `AssumedRoleCredentials.expiration` is carried for the log line, not acted
 * on; that field's doc in `aws-client-defaults.ts` records the bound.
 */
export async function applyRoleArnIfSet(opts: {
  roleArn: string | undefined;
  region: string | undefined;
}): Promise<void> {
  // `--role-arn ""` is an explicit value, not an absent one (issue #2348): a
  // CI line `--role-arn "$DEPLOY_ROLE"` with the variable unset must refuse,
  // not run the whole command as the caller's own (often admin) identity. An
  // EMPTY `CDKD_ROLE_ARN` stays "unset", the usual reading of an environment
  // variable.
  const roleArn =
    opts.roleArn !== undefined ? opts.roleArn : process.env['CDKD_ROLE_ARN'] || undefined;
  if (roleArn === undefined) return;

  // BEFORE the hop, not after it. `setAssumedRoleCredentials` refuses a second
  // publish too, but by the time that refusal fires this function has already
  // issued a real `sts:AssumeRole`, SNAPSHOTTED role A's triple as if it were
  // "the caller's own identity" — the value the `cdkd local` surface hands an
  // emulated workload — and overwritten `process.env` with role B's. Every
  // channel is corrupted before the guard trips, so the later refusal protects
  // only the bag. The two together are belt-and-braces on one invariant, with
  // this end deciding that NOTHING happens at all.
  //
  // The text is SHARED with the publish-side refusal rather than re-spelled:
  // one invariant must not grow two explanations that can drift apart.
  if (getAssumedRoleCredentials() !== undefined) {
    throw new Error(SECOND_ROLE_PUBLISH_REFUSAL);
  }

  const logger = getLogger().child('role-arn');
  // `roleArn` is user-controlled text (a CLI argument or `CDKD_ROLE_ARN`) on its
  // way to a terminal, and this line fires BEFORE any validation of it — the
  // same class the warning below withholds the profile name for.
  //
  // `displayIdent` rather than the `displaySafe(…, { asciiOnly: true })` this
  // site carried from issue #2170 until issue go-to-k/cdkd#3397, so this file
  // holds ONE spelling once its cross-account sibling above acquired a binding
  // of its own. `displayIdent` is the rule issue
  // [#3390](https://github.com/go-to-k/cdkd/issues/3390) settled for the ARN
  // class, and it adds a length cap (`asciiOnly` has none, and this value is
  // unbounded) plus a JSON-quoted BOUNDARY once the value stops looking like an
  // identifier.
  //
  // THE COST, stated rather than implied away (go-to-k/cdkd#3408 code review
  // measured it): a COMMON ARN renders byte-identically, but "every legitimate
  // ARN does" is FALSE. IAM's path grammar is `\u0021`-`\u007F`,
  // which admits `( ) ! # $ % & * [ ]` — none of them in `PLAIN_IDENT` — so
  // `arn:aws:iam::123456789012:role/team(a)/MyRole` renders JSON-QUOTED where
  // `asciiOnly` left it bare. That is a display change on a legal value, and it
  // is accepted rather than avoided: quoting is `displayIdent`'s signal that a
  // value is not a plain identifier, which for an ARN carrying shell-active
  // characters is the correct thing to say. A reader who needs the bare form
  // has it in the AWS console; a reader who needs to know the value is unusual
  // had no way to tell before.
  const displayRoleArn = displayIdent(roleArn, { maxCodePoints: ROLE_ARN_MAX_CODE_POINTS });
  logger.debug(`Assuming role ${displayRoleArn}...`);

  // Nothing validated `--role-arn` / `CDKD_ROLE_ARN` before this point (issue
  // #2348): refuse a malformed value here rather than sending it to STS.
  assertSendableRoleArn(roleArn);

  // `ignoreAssumedRole` because this hop must be answered by the identity the
  // user STARTED with — a profile, the environment, an instance role — not by a
  // role this same function published earlier in the process, which would CHAIN
  // (role A assuming role B): AWS caps a chained session at one hour and
  // refuses it outright unless B's trust policy names A.
  //
  // The guard at the top of this function now makes that state unreachable, so
  // this is the inner of three fences rather than the one doing the work. It is
  // kept because it is the only one that would still hold if a role were ever
  // published by something other than this function, and because it is inert on
  // the reachable path: with no role published yet, the opt-out changes nothing
  // the helper returns.
  const sts = new STSClient({
    ...awsClientDefaults({ ignoreAssumedRole: true }),
    region: await resolveAssumeRoleRegion(opts.region, roleArn, displayRoleArn),
  });
  try {
    // CAUGHT AND SANITIZED, since go-to-k/cdkd#3408 round 2. This function had
    // `try { ... } finally { sts.destroy() }` with NO catch, so an STS rejection
    // escaped with its message verbatim — while its twin
    // `assumeRoleForCrossAccountStateRead` catches and sanitizes for exactly the
    // stated reason that STS ECHOES THE SUBMITTED RoleArn back. The two halves
    // of one class, and only one had the guard.
    //
    // Still needed after `assertSendableRoleArn` above (issue #2348): that
    // guard bounds the SUBMITTED value to printable ASCII, but this message is
    // AWS's text, which a proxy or a hostile endpoint controls independently.
    // `formatError` renders the message and `ConsoleLogger.formatMessage`
    // sanitizes only a call's extra ARGS, never the message text.
    //
    // `cause` is threaded UNMASKED so the retry classifiers' `$metadata` walk
    // still sees the original — the rule `layout-deployment-secrets.md` records
    // for every provider that wraps an AWS failure.
    let response;
    try {
      response = await sts.send(
        sendableAssumeRoleCommand({
          RoleArn: roleArn,
          RoleSessionName: `cdkd-${Date.now()}`,
          DurationSeconds: 3600,
        })
      );
    } catch (err) {
      throw new Error(
        `AssumeRole for ${displayRoleArn} failed: ${displayAwsMessage(describeAwsFailure(err).detail)}`,
        { cause: err instanceof Error ? err : undefined }
      );
    }
    if (!response.Credentials) {
      throw new Error(`AssumeRole returned no credentials for role ${displayRoleArn}`);
    }
    const { AccessKeyId, SecretAccessKey, SessionToken, Expiration } = response.Credentials;
    if (!AccessKeyId || !SecretAccessKey || !SessionToken) {
      throw new Error(`AssumeRole response missing credentials fields for role ${displayRoleArn}`);
    }
    // Channel 2's carve-out (see this function's header): `cdkd local *` copies
    // this triple into the emulated container. Snapshot what it held BEFORE the
    // overwrite below —
    // after it, the caller's own identity is unrecoverable, and it is the only
    // identity the local surface may hand to a workload cdkd merely emulates.
    // `undefined` when the caller resolves through SSO / IMDS / a container
    // role; `src/utils/caller-credentials.ts` turns that into "strip the triple"
    // rather than "inherit the role". See that module's header.
    setPreAssumeEnvCredentials(readEnvCredentials());
    process.env['AWS_ACCESS_KEY_ID'] = AccessKeyId;
    process.env['AWS_SECRET_ACCESS_KEY'] = SecretAccessKey;
    process.env['AWS_SESSION_TOKEN'] = SessionToken;
    // Channel 1 (see this function's header): every SDK client under `src/**`
    // now receives these as an explicit `credentials` value, which beats a
    // `profile` passed on the same client config.
    setAssumedRoleCredentials({
      accessKeyId: AccessKeyId,
      secretAccessKey: SecretAccessKey,
      sessionToken: SessionToken,
      ...(Expiration && { expiration: Expiration }),
    });
    // cdkd-raw-beside-safe: the same verdict as its cross-account twin above --
    // an STS-returned `Date` in a fixed ISO-8601 form, carrying no
    // caller-controlled bytes, beside the sanitized ARN.
    logger.info(
      `Assumed role ${displayRoleArn} (session expires ${Expiration?.toISOString() ?? 'unknown'})`
    );
    // An empty `AWS_PROFILE` selects no profile — the SDK ignores it — so
    // warning on one would describe a conflict that does not exist. Matches
    // the `!== ''` guard `awsClientDefaults` already applies.
    const selectedProfile = process.env['AWS_PROFILE'];
    if (selectedProfile !== undefined && selectedProfile !== '') {
      // The one part of the combination cdkd CANNOT reconcile, said out loud so
      // the silent case of issue #3130 cannot come back in a narrower form: a
      // program cdkd launches inherits this environment, where a selected
      // profile still outranks the credential triple above. The profile NAME is
      // deliberately not interpolated — it is user-controlled text on its way
      // to a terminal — and neither is the flag, since the role may have come
      // from `CDKD_ROLE_ARN`.
      logger.warn(
        'AWS_PROFILE is set and a role has been assumed. The AWS calls cdkd makes to ' +
          'deploy and read state run as the role. The profile still decides the region, ' +
          'it is what your CDK app resolves during synthesis, and — when you passed ' +
          '`--profile` rather than exporting it — it is the identity a `cdkd local` ' +
          'emulated function or task is given. See ' +
          'https://cdkd.dev/cli-reference/#profile-vs-role-arn'
      );
    }
  } finally {
    sts.destroy();
  }
}
