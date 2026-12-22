/**
 * Mask only caller identity, keep the rest of AWS's text. Masks never span a space, so error
 * classifiers still match.
 */

export const CALLER_PRINCIPAL_MASK = '<caller-principal>';

export const ACCOUNT_ID_MASK = '<account-id>';

// IAM/STS name chars: no space, never ends in `.` or `,`, so a mask stops before sentence
// punctuation.
export const NAME = String.raw`[\w+=,.@-]*[\w+=@-]`;

export const PARTITION = String.raw`aws[a-z-]*`;

export const STS_SESSION_PRINCIPAL = new RegExp(
  String.raw`\barn:${PARTITION}:sts::\d{12}:(?:assumed-role/${NAME}/${NAME}|federated-user/${NAME})`,
  'g'
);

export const IAM_PRINCIPAL = String.raw`arn:${PARTITION}:iam::\d{12}:(?:(?:user|role)/(?:[!-.0-~]+/)*${NAME}|root)`;

export const IAM_DENIED_AFTER_USER = new RegExp(String.raw`(\bUser:\s*)${IAM_PRINCIPAL}`, 'g');

// Only these lead-ins: an IAM ARN in a resource position keeps its name.
export const IAM_DENIED_AFTER_LEAD_IN = new RegExp(
  String.raw`(\b(?:Not authorized|Access denied|AccessDenied):\s*)${IAM_PRINCIPAL}`,
  'gi'
);

export const IAM_DENIED_BEFORE_VERB = new RegExp(
  String.raw`\b${IAM_PRINCIPAL}(?=\s+is not authorized)`,
  'g'
);

export const PRINCIPAL_UNIQUE_ID = new RegExp(
  String.raw`\b(?:AROA|AIDA|ASIA|AKIA)[A-Z0-9]{16,17}\b(?::${NAME})?`,
  'g'
);

export const ACCOUNT_IN_ARN = new RegExp(
  String.raw`(\barn:${PARTITION}:[^:\s]*:[^:\s]*:)\d{12}(?=:)`,
  'g'
);

export const ACCOUNT_AFTER_WORD =
  /((?:\b(?:account(?:[ _-]?(?:id|number))?s?|principal(?:[ _-]?id)?|owner(?:[ _-]?id)?)\b|"AWS")[\s:='"#([]*)\d{12}(?![0-9A-Za-z])/gi;

export const ACCOUNT_LIST_NEXT = new RegExp(
  String.raw`(${ACCOUNT_ID_MASK}['"]\s*,\s*['"])\d{12}(?![0-9A-Za-z])`,
  'g'
);

// Must not match signed numbers, numeric ranges or the all-digit tail of a request-id UUID.
export const ACCOUNT_IN_NAME =
  /(?<![0-9A-Za-z])(?<![0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-)(?:(?<=[A-Za-z][-_]|\/)\d{12}(?![0-9A-Za-z])|\d{12}(?=[-_.:][A-Za-z]|\/))/g;

/** Apply to the raw AWS text, before displaySafe or any flattening. */
export function maskCallerIdentity(text: string): string {
  let masked = text
    .replace(STS_SESSION_PRINCIPAL, CALLER_PRINCIPAL_MASK)
    .replace(IAM_DENIED_AFTER_USER, `$1${CALLER_PRINCIPAL_MASK}`)
    .replace(IAM_DENIED_AFTER_LEAD_IN, `$1${CALLER_PRINCIPAL_MASK}`)
    .replace(IAM_DENIED_BEFORE_VERB, CALLER_PRINCIPAL_MASK)
    .replace(PRINCIPAL_UNIQUE_ID, CALLER_PRINCIPAL_MASK)
    .replace(ACCOUNT_IN_ARN, `$1${ACCOUNT_ID_MASK}`)
    .replace(ACCOUNT_AFTER_WORD, `$1${ACCOUNT_ID_MASK}`)
    .replace(ACCOUNT_IN_NAME, ACCOUNT_ID_MASK);
  let previous: string;
  do {
    previous = masked;
    masked = masked.replace(ACCOUNT_LIST_NEXT, `$1${ACCOUNT_ID_MASK}`);
  } while (masked !== previous);
  return masked;
}

/**
 * The hint must not contain any not-found phrase or retryable-error pattern: downstream matchers
 * test the message.
 */
export function handlerAuthFailureHint(statusMessage: string): string {
  const match = /\(Service:\s*([A-Za-z0-9._-]+)[,;]\s*Status Code:\s*403[,;)]/i.exec(statusMessage);
  if (!match) {
    return '';
  }
  const service = match[1] ?? '';
  if (/cloudcontrol/i.test(service)) {
    return '';
  }
  return (
    ` [hint: this 403 was returned by ${service} to the AWS-managed resource handler running the ` +
    `operation, not to cdkd directly — these credentials already passed Cloud Control's own auth ` +
    `to start it. If the equivalent ${service} API call succeeds with the same credentials, the ` +
    `resource handler itself is failing (an upstream AWS issue worth retrying later), not your ` +
    `local credential setup.]`
  );
}

export const MAX_LOGGED_MODEL_KEYS = 12;

/**
 * Log key names only, never values: the match requires the colon so bare string values are not
 * reported.
 */
export function describeJsonKeys(document: string): string {
  const keys: string[] = [];
  const seen = new Set<string>();
  const pattern = /"([^"\\]{1,64})"\s*:/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(document)) !== null) {
    const key = match[1]!;
    if (seen.has(key)) continue;
    seen.add(key);
    keys.push(key);
    if (keys.length >= MAX_LOGGED_MODEL_KEYS) break;
  }
  if (keys.length === 0) return 'no readable key names';
  const suffix =
    pattern.lastIndex < document.length && keys.length >= MAX_LOGGED_MODEL_KEYS ? ', ...' : '';
  return `keys: ${keys.join(', ')}${suffix}`;
}
