import { escapeRegExp } from '../regexp.js';

/** Import from ../docker-cmd.js, not from here. */

export const REDACTED_ARGV_VALUE = '***';

/**
 * Values of these flags are masked. --secret and --build-context are deliberately absent: they
 * carry locators, not values.
 */
const ARGV_VALUE_BEARING_FLAGS: ReadonlySet<string> = new Set([
  '-e',
  '--env',
  '--opt',
  '--label',
  '--build-arg',
]);

const ARGV_PARAM_LIST_FLAGS: ReadonlySet<string> = new Set(['--cache-from', '--cache-to']);

/**
 * Allowlist, not denylist: params are comma-joined unquoted, so a secret containing ',' splits
 * into unnamed fragments. Matched case-insensitively.
 */
const ARGV_PARAM_LIST_LOCATOR_PARAMS: ReadonlySet<string> = new Set([
  'type',
  'mode',
  'compression',
  'compression-level',
  'force-compression',
  'ignore-error',
  'image-manifest',
  'oci-mediatypes',
  'timeout',
  'ref',
  'dest',
  'src',
  'digest',
  'tag',
  'region',
  'bucket',
  'name',
  'prefix',
  'manifests_prefix',
  'blobs_prefix',
  'use_path_style',
  'upload_parallelism',
  'touch_refresh',
  'account_name',
  'scope',
]);

/** URL params: userinfo, query (azblob SAS tokens) and fragment must be stripped. */
const ARGV_PARAM_LIST_URL_PARAMS: ReadonlySet<string> = new Set([
  'account_url',
  'endpoint_url',
  'url',
  'url_v2',
]);

/**
 * Returns the input unchanged only when nothing was stripped (callers rely on this); unparseable
 * values fail closed.
 */
function redactUrlLocator(value: string): string {
  if (value === '') return value;
  const authority = /^(?:[a-zA-Z][a-zA-Z0-9+.-]*:)?\/\//.exec(value);
  if (authority === null) return REDACTED_ARGV_VALUE;
  const prefix = authority[0];
  let rest = value.slice(prefix.length);

  // Cut at the LAST '@' of the whole remainder: userinfo may contain unescaped '/' or '?'.
  const lastAt = rest.lastIndexOf('@');
  if (lastAt >= 0) {
    rest = `${REDACTED_ARGV_VALUE}${rest.slice(lastAt)}`;
  } else {
    const host = rest.split(/[/?#]/)[0]!;
    // Exempt only a real bracketed IPv6 literal from the colon test; other bracketed text may be
    // user:password.
    const ipv6 = /^\[[0-9A-Fa-f:.]+\]/.exec(host);
    const bare = ipv6 ? host.slice(ipv6[0].length) : host;
    if (/:(?!\d{1,5}$)/.test(bare)) return REDACTED_ARGV_VALUE;
  }

  for (const delimiter of ['?', '#']) {
    const at = rest.indexOf(delimiter);
    if (at >= 0) rest = `${rest.slice(0, at)}${delimiter}${REDACTED_ARGV_VALUE}`;
  }
  return `${prefix}${rest}`;
}

function maskArgvFlagValue(flag: string, value: string): string | undefined {
  if (ARGV_VALUE_BEARING_FLAGS.has(flag)) {
    const eqIdx = value.indexOf('=');
    // >= 0, not > 0: an empty key (-e =value) still carries a secret value.
    return eqIdx >= 0 ? `${value.substring(0, eqIdx)}=${REDACTED_ARGV_VALUE}` : undefined;
  }
  if (ARGV_PARAM_LIST_FLAGS.has(flag)) {
    let masked = false;
    const rawParts = value.split(',');
    const parts = rawParts.map((part, index) => {
      // Once one part is masked, mask all later ones: they may be the tail of a secret containing
      // ','.
      if (part === '') return part;
      if (masked) return REDACTED_ARGV_VALUE;
      const eqIdx = part.indexOf('=');
      if (eqIdx < 0) {
        // A bare first part is buildx's image-ref shorthand; a bare part elsewhere continues the
        // previous value.
        if (index === 0) return part;
        masked = true;
        return REDACTED_ARGV_VALUE;
      }
      const name = part.substring(0, eqIdx);
      const normalized = name.trim().toLowerCase();
      if (ARGV_PARAM_LIST_URL_PARAMS.has(normalized)) {
        // An '@' in a later part means the ',' split severed this URL's userinfo.
        if (rawParts.slice(index + 1).some((later) => later.includes('@'))) {
          masked = true;
          return `${name}=${REDACTED_ARGV_VALUE}`;
        }
        const rawUrl = part.substring(eqIdx + 1);
        const safeUrl = redactUrlLocator(rawUrl);
        if (safeUrl === rawUrl) return part;
        masked = true;
        return `${name}=${safeUrl}`;
      }
      if (ARGV_PARAM_LIST_LOCATOR_PARAMS.has(normalized)) return part;
      masked = true;
      return `${name}=${REDACTED_ARGV_VALUE}`;
    });
    return masked ? parts.join(',') : undefined;
  }
  return undefined;
}

function maskAttachedShortFlag(arg: string): string | undefined {
  if (arg.startsWith('--') || !arg.startsWith('-')) return undefined;
  // pflag reads a shorthand cluster left to right (-itdeK=v), so the leftmost value-bearing letter
  // wins.
  let chosen: { at: number; flag: string } | undefined;
  for (const flag of ARGV_VALUE_BEARING_FLAGS) {
    if (flag.length !== 2 || !flag.startsWith('-') || flag[1] === '-') continue;
    const at = arg.indexOf(flag[1]!, 1);
    if (at < 0 || at === arg.length - 1) continue;
    if (chosen === undefined || at < chosen.at) chosen = { at, flag };
  }
  if (chosen === undefined) return undefined;
  const masked = maskArgvFlagValue(chosen.flag, arg.slice(chosen.at + 1));
  return masked === undefined ? undefined : `${arg.slice(0, chosen.at + 1)}${masked}`;
}

/** A cluster ending in the flag letter (-itde K=v) takes its value from the next argv element. */
function trailingShortFlagOfCluster(arg: string): string | undefined {
  if (arg.startsWith('--') || !arg.startsWith('-')) return undefined;
  const last = arg[arg.length - 1]!;
  for (const flag of ARGV_VALUE_BEARING_FLAGS) {
    if (flag.length === 2 && flag.startsWith('-') && flag[1] !== '-' && flag[1] === last) {
      return flag;
    }
  }
  return undefined;
}

export const ARGV_VALUE_TOKEN_RE = ((): RegExp => {
  const alternation = [...ARGV_VALUE_BEARING_FLAGS]
    .sort((a, b) => b.length - a.length || a.localeCompare(b))
    .map(escapeRegExp)
    .join('|');
  if (alternation.length === 0 || [...ARGV_VALUE_BEARING_FLAGS].some((f) => f.trim() === '')) {
    throw new Error(
      'ARGV_VALUE_BEARING_FLAGS is empty or holds an empty flag: the token scan would match every k=v'
    );
  }
  return new RegExp(`(^|\\s)(${alternation})(\\s+|=)([^\\s=]*)=\\S*`, 'g');
})();

export function redactDockerArgvValues(args: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const cur = args[i]!;
    const joinedEq = cur.indexOf('=');
    if (joinedEq > 0) {
      const maskedJoined = maskArgvFlagValue(
        cur.substring(0, joinedEq),
        cur.substring(joinedEq + 1)
      );
      if (maskedJoined !== undefined) {
        out.push(`${cur.substring(0, joinedEq)}=${maskedJoined}`);
        continue;
      }
    }
    const maskedAttached = maskAttachedShortFlag(cur);
    if (maskedAttached !== undefined) {
      out.push(maskedAttached);
      continue;
    }
    const next = args[i + 1];
    if (typeof next === 'string') {
      const pairFlag = ARGV_VALUE_BEARING_FLAGS.has(cur)
        ? cur
        : (trailingShortFlagOfCluster(cur) ?? cur);
      const maskedNext = maskArgvFlagValue(pairFlag, next);
      if (maskedNext !== undefined) {
        out.push(cur, maskedNext);
        i++;
        continue;
      }
    }
    out.push(cur);
  }
  return out;
}
