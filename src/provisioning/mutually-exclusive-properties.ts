/** Add only combinations AWS rejects: a wrong rule blocks a valid template with no override. */

export interface MutuallyExclusiveRule {
  /** For AWS::EC2::Route, order must match the provider's `||` precedence. */
  readonly properties: readonly string[];
  readonly rationale: string;
  readonly firstDeclaredWins?: boolean;
}

export const MUTUALLY_EXCLUSIVE_PROPERTIES: ReadonlyMap<string, readonly MutuallyExclusiveRule[]> =
  new Map<string, readonly MutuallyExclusiveRule[]>([
    [
      'AWS::EC2::Route',
      [
        {
          properties: [
            'DestinationCidrBlock',
            'DestinationIpv6CidrBlock',
            'DestinationPrefixListId',
          ],
          rationale:
            'CloudFormation and the EC2 CreateRoute API accept exactly one destination per route.',
          firstDeclaredWins: true,
        },
      ],
    ],
  ]);

export interface MutuallyExclusiveViolation {
  readonly resourceType: string;
  readonly rule: MutuallyExclusiveRule;
  readonly declared: string[];
  readonly winnerCertain: boolean;
}

function isUnresolvedIntrinsic(value: unknown): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  return keys.length === 1 && (keys[0] === 'Ref' || keys[0]!.startsWith('Fn::'));
}

/** Truthiness matches the provider's `||` chain. Intrinsics may resolve to AWS::NoValue. */
function isDeclared(value: unknown): boolean {
  if (isUnresolvedIntrinsic(value)) return false;
  return Boolean(value);
}

export function findMutuallyExclusiveViolations(
  resourceType: string,
  templateProperties: Record<string, unknown> | undefined
): MutuallyExclusiveViolation[] {
  if (!templateProperties) return [];
  const rules = MUTUALLY_EXCLUSIVE_PROPERTIES.get(resourceType);
  if (!rules) return [];
  return findViolationsForRules(resourceType, rules, templateProperties);
}

export function findViolationsForRules(
  resourceType: string,
  rules: readonly MutuallyExclusiveRule[],
  templateProperties: Record<string, unknown>
): MutuallyExclusiveViolation[] {
  const violations: MutuallyExclusiveViolation[] = [];
  for (const rule of rules) {
    const declared = rule.properties.filter((property) => isDeclared(templateProperties[property]));
    if (declared.length <= 1) continue;
    const winnerCertain = !rule.properties
      .slice(0, rule.properties.indexOf(declared[0]!))
      .some((property) => isUnresolvedIntrinsic(templateProperties[property]));
    violations.push({ resourceType, rule, declared, winnerCertain });
  }
  return violations;
}

/** Don't promise the live resource is unaffected: removing keys can replace a route. */
export function buildMutuallyExclusiveMessage(
  logicalId: string,
  violation: MutuallyExclusiveViolation
): string {
  const { resourceType, rule, declared, winnerCertain } = violation;
  const winnerNote =
    rule.firstDeclaredWins && winnerCertain
      ? ` cdkd would send only ${declared[0]}; ${declared.slice(1).join(' / ')} would be dropped. ` +
        `Deleting the dropped keys changes nothing cdkd sends — but if the LIVE resource was created ` +
        `from one of them, making ${declared[0]} the sole value is a create-only change that REPLACES it.`
      : '';
  return (
    `  - ${logicalId} (${resourceType}) declares ${declared.join(' and ')}\n` +
    `      ${rule.rationale}${winnerNote}\n` +
    `      Declare at most one of: ${rule.properties.join(' / ')}`
  );
}
