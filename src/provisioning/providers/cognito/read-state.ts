import { narrowMfaConfiguration } from './mfa-preflight.js';
import {
  type ResourceNotFound,
  RESOURCE_NOT_FOUND,
  type ResourceImportInput,
  type ResourceImportResult,
} from '../../../types/resource.js';
import {
  DescribeUserPoolCommand,
  ResourceNotFoundException,
  GetUserPoolMfaConfigCommand,
  ListUserPoolsCommand,
} from '@aws-sdk/client-cognito-identity-provider';
import {
  MFA_FACTOR_SMS,
  MFA_FACTOR_SOFTWARE_TOKEN,
  MFA_FACTOR_EMAIL_OTP,
  readEnabledMfas,
} from './mfa-request.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { derivePartitionAndUrlSuffix } from '../../../utils/aws-partition.js';
import { definedAttributes } from '../../attribute-map.js';
import type { CognitoUserPoolProvider } from '../cognito-provider.js';

/**
 * The DIFF-side half of the `MfaConfiguration` substitution record.
 *
 * Applied by `DiffCalculator` to BOTH comparison sides, so a template that
 * declares a malformed / blank `MfaConfiguration` compares equal to the state
 * record holding the value cdkd actually sent for it. Without this half, the
 * `effectiveProperties` above would make every later deploy read the
 * substitution back as a user-made change and re-run the update forever.
 *
 * Shares ONE helper with the provisioning path rather than re-deriving the
 * rule, per `.claude/rules/providers.md` -- state and template narrowed by
 * different code is how this fix would become the bug.
 */
export function canonicalizeDesiredProperties(
  this: CognitoUserPoolProvider,
  resourceType: string,
  properties: Record<string, unknown>
): Record<string, unknown> {
  if (resourceType !== 'AWS::Cognito::UserPool') return properties;
  return narrowMfaConfiguration(properties);
}

/**
 * The drift PAIR rule for a pool a pre-#7128 release left holding the
 * software-token or email-OTP factor (go-to-k/cdkd#7134, #7172, #7177).
 *
 * Before #7135, an update that removed every MFA factor under
 * `MfaConfiguration: OFF` sent `UpdateUserPool` OFF only, which keeps
 * `SoftwareTokenMfaConfiguration` enabled (measured, see
 * `clearsRemovedMfaConfig`). The readback captured right after that update
 * became the `observedProperties` baseline, so it records
 * `SOFTWARE_TOKEN_MFA` in `EnabledMfas` while `properties` declare no factor,
 * and drift compared the leftover against itself: clean.
 *
 * When the recorded `properties` declare no MFA factor nor email-OTP message
 * (WebAuthn properties alone count as none, #7177) and leave
 * `MfaConfiguration` absent or `OFF`, and the baseline reads `OFF` too,
 * the template asks for no software token, and CloudFormation ends an OFF
 * update without one (#7128's A/B). So the BASELINE's `EnabledMfas` loses
 * `SOFTWARE_TOKEN_MFA` and a live factor surfaces as drift. The readback is
 * never touched: `--accept` (which writes `awsValue` from these bags) records
 * the live list as read, and `drift --revert` (whose desired bag passes
 * through here) sends the list without the factor, which `update()` answers
 * with #7128's reset (`clearsRemovedMfaConfig`: previous = the live readback
 * holding the factor, desired = none, OFF), or, when the live pool holds a
 * WebAuthn block (so the readback-derived desired bag declares it), with the
 * full-replace `SetUserPoolMfaConfig` carrying that block and no factor.
 *
 * `EMAIL_OTP` is the same leftover (#7177). MEASURED us-east-1 2026-11-28 on
 * a throwaway Essentials pool sending through a temporarily verified SES email
 * identity: after OPTIONAL + `EmailMfaConfiguration`, `UpdateUserPool` OFF read
 * back `{EmailMfaConfiguration: {Message, Subject}, MfaConfiguration: OFF}`,
 * and a bare `SetUserPoolMfaConfig` OFF read back `{MfaConfiguration: OFF}`.
 * So the baseline loses `EMAIL_OTP` too, its message and subject read `''`
 * (the readback's value without the block), and the revert's reset clears
 * the block. `update()` keeps the live `EMAIL_OTP` on the previous side so
 * that reset is sent (`withoutOffFactorEchoes`).
 *
 * Only a baseline whose remaining factors are `SMS_MFA` (#7172: a pool that
 * went from OPTIONAL + SMS + token to OFF). `SMS_MFA` reads back from an
 * `SmsMfaConfiguration` no OFF call removes (measured), so it stays in the
 * baseline, matching the readback after the reset, and `update()` leaves it
 * out of the revert's request. The WebAuthn keys are left alone: the reset
 * carries the live WebAuthn block on purpose (`resetMfaConfigOff`).
 *
 * A pool the fixed release updated reads the same list on both sides, so
 * nothing changes. An `--accept`ed leftover is indistinguishable from the
 * pre-fix capture (both record the live list), so it keeps reporting: the
 * template cannot declare that state (OFF beside a factor block is refused,
 * `describeUnsupportedMfaCombination`), and reporting it is the side that
 * hides nothing.
 */
export function canonicalizeDriftPair(
  this: CognitoUserPoolProvider,
  resourceType: string,
  baseline: Record<string, unknown>,
  aws: Record<string, unknown>,
  properties: Record<string, unknown> = {}
): Promise<{ baseline: Record<string, unknown>; aws: Record<string, unknown> }> {
  const unchanged = Promise.resolve({ baseline, aws });
  if (resourceType !== 'AWS::Cognito::UserPool') return unchanged;
  const declared = properties['MfaConfiguration'];
  if (declared !== undefined && declared !== 'OFF') return unchanged;
  // A declared factor or email-OTP message is the template's to compare. A
  // WebAuthn-only declaration is not (#7177): the revert's full-replace call
  // carries that block and no factor, which clears the leftovers too.
  if (
    readEnabledMfas(properties).declaresFactor ||
    !!properties['EmailAuthenticationMessage'] ||
    !!properties['EmailAuthenticationSubject']
  ) {
    return unchanged;
  }
  if (baseline['MfaConfiguration'] !== 'OFF') return unchanged;
  const recorded = baseline['EnabledMfas'];
  if (!Array.isArray(recorded)) return unchanged;
  const remaining = recorded.filter(
    (factor) => factor !== MFA_FACTOR_SOFTWARE_TOKEN && factor !== MFA_FACTOR_EMAIL_OTP
  );
  // Nothing to clear, or a member beside the leftovers that the revert would
  // send under OFF, which the pre-flight refuses
  // (`describeUnsupportedMfaCombination`), so the rule would advertise a
  // revert that cannot succeed.
  if (remaining.length === recorded.length) return unchanged;
  if (remaining.some((factor) => factor !== MFA_FACTOR_SMS)) return unchanged;
  const next: Record<string, unknown> = { ...baseline, EnabledMfas: remaining };
  if (recorded.includes(MFA_FACTOR_EMAIL_OTP)) {
    for (const key of ['EmailAuthenticationMessage', 'EmailAuthenticationSubject']) {
      if (key in baseline) next[key] = '';
    }
  }
  return Promise.resolve({ baseline: next, aws });
}

/**
 * Read the AWS-current Cognito User Pool configuration in CFn-property shape.
 *
 * Issues `DescribeUserPool` and surfaces the keys cdkd's `create()` accepts.
 * AWS-managed fields (Arn, Id, CreationDate, LastModifiedDate, EstimatedNumberOfUsers,
 * etc.) are filtered at the wire layer.
 *
 * **Note**: Cognito only supports `AWS::Cognito::UserPool` in this provider;
 * `UserPoolClient`, `UserPoolGroup`, and other Cognito sub-resources go
 * through the CC API fallback (which has its own `readCurrentState`).
 *
 * `UserPoolTags` is surfaced from the same `DescribeUserPool` response —
 * Cognito's CFn property is a tag-name → value map (NOT an array of
 * `{Key, Value}`), so we keep the map shape and just filter out CDK's
 * `aws:*` auto-tags. The result key is omitted when no user tags remain.
 *
 * Returns `RESOURCE_NOT_FOUND` when the pool is gone (`ResourceNotFoundException`).
 */
export async function readCurrentState(
  this: CognitoUserPoolProvider,
  physicalId: string,
  _logicalId: string,
  resourceType: string
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  if (resourceType !== 'AWS::Cognito::UserPool') return undefined;

  let resp;
  try {
    resp = await this.getClient().send(new DescribeUserPoolCommand({ UserPoolId: physicalId }));
  } catch (err) {
    if (err instanceof ResourceNotFoundException) return RESOURCE_NOT_FOUND;
    throw err;
  }
  const pool = resp.UserPool;
  if (!pool) return undefined;

  // Cognito UserPool is mutated via UpdateUserPool, which accepts most
  // fields below; Schema only grows (AddCustomAttributes), and
  // UsernameAttributes / AliasAttributes / UsernameConfiguration have no
  // UpdateUserPool member (see `createTimeOnlyChanges`). Always emit user-controllable top-level keys with
  // placeholders so a console-side ADD on a property the pool wasn't
  // templated with at deploy time surfaces as drift.
  const result: Record<string, unknown> = {};
  if (pool.Name !== undefined) result['UserPoolName'] = pool.Name;
  result['AutoVerifiedAttributes'] = pool.AutoVerifiedAttributes
    ? [...pool.AutoVerifiedAttributes]
    : [];
  result['UsernameAttributes'] = pool.UsernameAttributes ? [...pool.UsernameAttributes] : [];
  result['AliasAttributes'] = pool.AliasAttributes ? [...pool.AliasAttributes] : [];
  result['Policies'] = pool.Policies ?? {};
  if (pool.SchemaAttributes && pool.SchemaAttributes.length > 0) {
    // Schema is immutable on create — only emit when present so a pool
    // without a custom schema doesn't surface an empty Schema array as
    // a phantom diff.
    result['Schema'] = pool.SchemaAttributes;
  }
  result['LambdaConfig'] = pool.LambdaConfig ?? {};
  result['MfaConfiguration'] = pool.MfaConfiguration ?? 'OFF';
  result['AdminCreateUserConfig'] = pool.AdminCreateUserConfig ?? {};
  result['AccountRecoverySetting'] = pool.AccountRecoverySetting ?? {};
  result['UserAttributeUpdateSettings'] = pool.UserAttributeUpdateSettings ?? {};
  result['DeletionProtection'] = pool.DeletionProtection ?? 'INACTIVE';
  result['EmailConfiguration'] = pool.EmailConfiguration ?? {};
  result['SmsConfiguration'] = pool.SmsConfiguration ?? {};
  result['VerificationMessageTemplate'] = pool.VerificationMessageTemplate ?? {};
  result['UsernameConfiguration'] = pool.UsernameConfiguration ?? {};
  result['DeviceConfiguration'] = pool.DeviceConfiguration ?? {};
  result['UserPoolAddOns'] = pool.UserPoolAddOns ?? {};
  result['EmailVerificationMessage'] = pool.EmailVerificationMessage ?? '';
  result['EmailVerificationSubject'] = pool.EmailVerificationSubject ?? '';
  result['SmsAuthenticationMessage'] = pool.SmsAuthenticationMessage ?? '';
  result['SmsVerificationMessage'] = pool.SmsVerificationMessage ?? '';
  // UserPoolTags is a map in CFn (NOT an array of {Key, Value}). Filter
  // aws:* auto-tags but keep the map shape to match what cdkd state holds.
  // Always emit (even when empty) so a console-side tag ADD on an
  // initially-untagged pool surfaces as drift.
  const userTags: Record<string, string> = {};
  if (pool.UserPoolTags) {
    for (const [k, v] of Object.entries(pool.UserPoolTags)) {
      if (!k.startsWith('aws:')) userTags[k] = v;
    }
  }
  result['UserPoolTags'] = userTags;
  // UserPoolTier rides on DescribeUserPool; defaults to ESSENTIALS per AWS.
  result['UserPoolTier'] = pool.UserPoolTier ?? 'ESSENTIALS';
  // Reported on every pool (measured 2026-11-01, issue #2762: `AWS_OWNED_KEY`
  // and `ORIGINAL` when nothing was declared). Unlike its siblings no `{}`
  // placeholder: `UpdateUserPool` refuses an empty block of either, so
  // `drift --revert` could not send one back.
  if (pool.KeyConfiguration) result['KeyConfiguration'] = pool.KeyConfiguration;
  if (pool.IssuerConfiguration) result['IssuerConfiguration'] = pool.IssuerConfiguration;
  // Absent on a pool that never set it; once set, always reported (`Disabled`
  // after a removal, `OpenDcrEnabled: false` filled in). No `{}` placeholder:
  // AWS reads an empty block as registration turned ON, so a revert sending
  // one back would enable it (`dcrConfigurationUpdate` in update.ts).
  if (pool.DcrConfiguration) result['DcrConfiguration'] = pool.DcrConfiguration;
  // Reported on every pool, LITE included, as all four levels with the
  // default names (`urn:cognito:loa:<n>`) merged in (measured 2026-12-12, PR
  // #8109). Emitted as read: `create()` / `update()` send only the custom
  // levels (`customAcrLevels`), so a revert of this shape lands on any tier.
  if (pool.AcrConfiguration) result['AcrConfiguration'] = pool.AcrConfiguration;

  // EnabledMfas / email-OTP message+subject / WebAuthn config live on the
  // separate GetUserPoolMfaConfig API, not DescribeUserPool. Fetch them and
  // reconstruct the CFn-shape properties. A pool with no MFA factors and no
  // WebAuthn config returns empty/absent sub-blocks; emit the keys so a
  // console-side ADD surfaces as drift, mirroring the always-emit policy
  // above. A pool gone under this secondary call (`ResourceNotFoundException`)
  // skips the MFA-derived keys; any other failure (a permission gap on the MFA
  // API, a throttle) throws (go-to-k/cdkd#6759), so `cdkd drift` reports
  // `readFailed` rather than leaving MFA uncompared.
  try {
    const mfa = await this.getClient().send(
      new GetUserPoolMfaConfigCommand({ UserPoolId: physicalId })
    );
    // Reconstructed in a fixed canonical order (SMS -> SOFTWARE_TOKEN ->
    // EMAIL_OTP). A template that lists EnabledMfas in a different order can
    // surface a spurious array-order drift; the canonical order is documented
    // so authors can match it. (A future order-insensitive array compare in
    // drift-calculator would remove the caveat entirely.)
    const enabledMfas: string[] = [];
    if (mfa.SmsMfaConfiguration) enabledMfas.push(MFA_FACTOR_SMS);
    if (mfa.SoftwareTokenMfaConfiguration?.Enabled) enabledMfas.push(MFA_FACTOR_SOFTWARE_TOKEN);
    // The block IS the factor -- the model at `MFA_FACTOR_EMAIL_OTP` (issue
    // #1924): there is no enable flag to consult, so a block carrying only a
    // message still reports EMAIL_OTP, which is what AWS enabled.
    if (mfa.EmailMfaConfiguration) enabledMfas.push(MFA_FACTOR_EMAIL_OTP);
    result['EnabledMfas'] = enabledMfas;
    result['EmailAuthenticationMessage'] = mfa.EmailMfaConfiguration?.Message ?? '';
    result['EmailAuthenticationSubject'] = mfa.EmailMfaConfiguration?.Subject ?? '';
    result['WebAuthnRelyingPartyID'] = mfa.WebAuthnConfiguration?.RelyingPartyId ?? '';
    result['WebAuthnUserVerification'] = mfa.WebAuthnConfiguration?.UserVerification ?? '';
    // Issue #2064. MEASURED 2026-09-23: absent on a fresh pool (no
    // WebAuthnConfiguration at all), hence the same '' placeholder as its
    // two siblings -- but a pool with ANY WebAuthn block reads back an
    // explicit value, `SINGLE_FACTOR` when only a relying party was set.
    // Drift compares against the observed read-back, so that explicit
    // default is on both sides of the comparison.
    result['WebAuthnFactorConfiguration'] = mfa.WebAuthnConfiguration?.FactorConfiguration ?? '';
  } catch (mfaErr) {
    if (!(mfaErr instanceof ResourceNotFoundException)) throw mfaErr;
    this.logger.debug(
      `GetUserPoolMfaConfig failed for ${physicalId}, skipping MFA-derived drift keys: ${describeAwsFailure(mfaErr).detail}`
    );
  }
  return result;
}

/**
 * The attribute map a user pool records, derived as `create()` / `update()`
 * derive it (issue #3627): the resolver served the pool id for
 * `ProviderName` / `ProviderURL` after an import.
 */
export async function userPoolAttributes(
  this: CognitoUserPoolProvider,
  userPoolId: string,
  arn: string | undefined
): Promise<Record<string, unknown>> {
  const region = await this.getClient().config.region();
  const { urlSuffix } = derivePartitionAndUrlSuffix(region);
  return definedAttributes({
    Arn: arn,
    ProviderName: `cognito-idp.${region}.${urlSuffix}/${userPoolId}`,
    ProviderURL: `https://cognito-idp.${region}.${urlSuffix}/${userPoolId}`,
    UserPoolId: userPoolId,
  });
}

/**
 * Adopt an existing Cognito User Pool into cdkd state.
 *
 * User Pool physical id is the AWS-generated `<region>_<random>` id.
 * Lookup chain:
 *  1. `--resource` override → `DescribeUserPool` to verify.
 *  2. `Properties.UserPoolName` (when CDK template carries it) →
 *     `ListUserPools` walk + name match.
 *
 * The `aws:cdk:path` tag match that used to ride the same `ListUserPools`
 * walk is gone (issue #1134): AWS rejects `aws:`-prefixed tag writes, so
 * that tag never exists on a real resource and the walk could not match.
 * Auto-mode import resolves ids from CloudFormation's
 * `DescribeStackResources` or the template's physical name; without a
 * `UserPoolName` there is nothing to match.
 */
export async function importImpl(
  this: CognitoUserPoolProvider,
  input: ResourceImportInput
): Promise<ResourceImportResult | null> {
  if (input.knownPhysicalId) {
    try {
      const resp = await this.getClient().send(
        new DescribeUserPoolCommand({ UserPoolId: input.knownPhysicalId })
      );
      return {
        physicalId: input.knownPhysicalId,
        attributes: await this.userPoolAttributes(input.knownPhysicalId, resp.UserPool?.Arn),
      };
    } catch (err) {
      if (err instanceof ResourceNotFoundException) return null;
      throw err;
    }
  }

  const desiredName =
    typeof input.properties?.['UserPoolName'] === 'string'
      ? input.properties['UserPoolName']
      : undefined;
  if (!desiredName) return null;

  // Match the template's UserPoolName against each pool's Name.
  let marker: string | undefined;
  do {
    const list = await this.getClient().send(
      new ListUserPoolsCommand({ MaxResults: 60, ...(marker && { NextToken: marker }) })
    );
    for (const pool of list.UserPools ?? []) {
      if (pool.Id && pool.Name === desiredName) {
        let resp;
        try {
          resp = await this.getClient().send(new DescribeUserPoolCommand({ UserPoolId: pool.Id }));
        } catch (err) {
          // Deleted between the list and the describe: not found, like the
          // override branch above.
          if (err instanceof ResourceNotFoundException) return null;
          throw err;
        }
        return {
          physicalId: pool.Id,
          attributes: await this.userPoolAttributes(pool.Id, resp.UserPool?.Arn),
        };
      }
    }
    marker = list.NextToken;
  } while (marker);
  return null;
}
