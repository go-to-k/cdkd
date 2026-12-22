import { displayIdent, ROLE_ARN_MAX_CODE_POINTS } from '../../utils/display-safe.js';
import { isIamRoleArn } from '../../utils/role-arn.js';
import { shellBoundedDisplay } from '../../utils/pasteable-command.js';
import { nullPrototypeRecord } from '../../utils/own-keys.js';

export interface AssumeRoleOption {
  globalArn?: string;
  perLambda: Record<string, string>;
  bareAutoResolve?: boolean;
}

export function parseAssumeRoleToken(
  raw: string,
  previous: AssumeRoleOption | undefined
): AssumeRoleOption {
  // Null prototype: `constructor` / `toString` are legal logical ids.
  const acc: AssumeRoleOption = previous ?? { perLambda: nullPrototypeRecord<string>() };
  if (!acc.perLambda) acc.perLambda = nullPrototypeRecord<string>();

  // argv is untrusted: render via quotedArgv, never inside hand-written quotes ($( ) would run
  // when pasted).
  const shownRaw = quotedArgv(raw, ROLE_ARN_MAX_CODE_POINTS);
  // An ARN may contain '=' (role names allow it), so a value starting with 'arn:' is always the
  // bare form.
  const eqIndex = raw.trim().startsWith('arn:') ? -1 : raw.indexOf('=');
  if (eqIndex === -1) {
    const bare = raw.trim();
    if (!isIamRoleArn(bare)) {
      throw new Error(
        `Invalid --assume-role value ${shownRaw}: expected an IAM role ARN like arn:aws:iam::123456789012:role/MyRole, or LogicalId='<arn>'.`
      );
    }
    acc.globalArn = bare;
    return acc;
  }

  const logicalId = raw.substring(0, eqIndex).trim();
  const arn = raw.substring(eqIndex + 1).trim();
  if (!/^[A-Za-z][A-Za-z0-9]*$/.test(logicalId)) {
    throw new Error(
      `Invalid --assume-role value ${shownRaw}: left-hand side ${quotedArgv(logicalId)} must be a CloudFormation logical ID (alphanumeric, leading letter).`
    );
  }
  if (!isIamRoleArn(arn)) {
    throw new Error(
      `Invalid --assume-role value ${shownRaw}: right-hand side ${quotedArgv(arn, ROLE_ARN_MAX_CODE_POINTS)} must be an IAM role ARN like arn:aws:iam::123456789012:role/MyRole.`
    );
  }
  acc.perLambda[logicalId] = arn;
  return acc;
}

function quotedArgv(value: string, maxCodePoints?: number): string {
  const shown = displayIdent(value, maxCodePoints === undefined ? undefined : { maxCodePoints });
  // Test whitespace first, so a value that is displayIdent's own truncated output is still
  // refused.
  return !/\s/.test(value) && shown === value ? `"${value}"` : shellBoundedDisplay(shown);
}

export function normalizeStartApiAssumeRole(
  raw: AssumeRoleOption | undefined,
  autoResolve: boolean
): AssumeRoleOption | undefined {
  if (raw === undefined) {
    return autoResolve
      ? { perLambda: nullPrototypeRecord<string>(), bareAutoResolve: true }
      : undefined;
  }
  if (autoResolve && raw.globalArn) {
    throw new Error(
      // A valid role ARN may still contain $( ) or backticks, so it goes through quotedArgv.
      `--assume-role-auto auto-resolves EACH routed Lambda's own execution role, ` +
        `but --assume-role ${quotedArgv(raw.globalArn, ROLE_ARN_MAX_CODE_POINTS)} also names a single global default. ` +
        `These are mutually exclusive on the global slot. Either drop the global ARN ` +
        `to keep --assume-role-auto for every Lambda, or drop --assume-role-auto to keep the global default. ` +
        `Per-Lambda overrides (--assume-role '<LogicalId>'='<arn>') are compatible with either side.`
    );
  }
  if (autoResolve) raw.bareAutoResolve = true;
  return raw;
}

export function effectiveAssumeRoleArn(
  logicalId: string,
  opt: AssumeRoleOption | undefined
): string | undefined {
  if (!opt) return undefined;
  const perLambda = opt.perLambda;
  if (perLambda && Object.hasOwn(perLambda, logicalId)) return perLambda[logicalId];
  return opt.globalArn;
}
