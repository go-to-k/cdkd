/**
 * The SDK serializer drops unmodelled members. Declare only on `STICKY_CC_MIGRATION_EXEMPT` types.
 * Keep this a leaf module.
 */
export const SDK_UNMODELLED_NESTED_PATHS: Readonly<Record<string, readonly string[]>> = {
  'AWS::BedrockAgentCore::Evaluator': [
    'EvaluatorConfig.Derived.ModelConfig.BedrockEvaluatorModelConfig.PromptCachingConfig',
    'EvaluatorConfig.Derived.ModelConfig.BedrockEvaluatorModelConfig.PromptCachingConfig.Mode',
    'EvaluatorConfig.Derived.ModelConfig.ResponsesEvaluatorModelConfig.PromptCachingConfig',
    'EvaluatorConfig.Derived.ModelConfig.ResponsesEvaluatorModelConfig.PromptCachingConfig.Mode',
    'EvaluatorConfig.LlmAsAJudge.ModelConfig.BedrockEvaluatorModelConfig.PromptCachingConfig',
    'EvaluatorConfig.LlmAsAJudge.ModelConfig.BedrockEvaluatorModelConfig.PromptCachingConfig.Mode',
    'EvaluatorConfig.LlmAsAJudge.ModelConfig.ResponsesEvaluatorModelConfig.PromptCachingConfig',
    'EvaluatorConfig.LlmAsAJudge.ModelConfig.ResponsesEvaluatorModelConfig.PromptCachingConfig.Mode',
  ],
  // Never add `AWS::IAM::User`: Cloud Control re-sends the login password on every update,
  // resetting PasswordResetRequired.
  'AWS::Route53::HostedZone': [
    'HostedZoneConfig.HostedZoneTier',
    'HostedZoneFeatures.ChangeGuardrails',
    'HostedZoneFeatures.ChangeGuardrails.Name',
    'HostedZoneFeatures.ChangeGuardrails.Status',
    'HostedZoneFeatures.EnablePublicDNSFallback',
  ],
};

export function sdkUnmodelledNestedRationale(path: string): string {
  // Also the `--prefer-sdk-route` warning's reason, so it must name no route.
  return `${path} is not sent by cdkd's SDK provider`;
}

/** A template's type can name an `Object.prototype` member. */
function declaredPaths(resourceType: string): readonly string[] {
  return Object.hasOwn(SDK_UNMODELLED_NESTED_PATHS, resourceType)
    ? SDK_UNMODELLED_NESTED_PATHS[resourceType]!
    : [];
}

/** As `findSdkUnmodelledNestedProperties`, where an intrinsic in the value may supply the member. */
export function mayHoldSdkUnmodelledNestedMember(
  resourceType: string,
  property: string,
  value: unknown
): boolean {
  return declaredPaths(resourceType).some((path) => {
    const [top, ...rest] = path.split('.');
    return top === property && mayReachPath(value, rest);
  });
}

function mayReachPath(value: unknown, segments: readonly string[]): boolean {
  if (value === undefined || value === null) return false;
  if (Array.isArray(value)) return value.some((item) => mayReachPath(item, segments));
  if (typeof value !== 'object') return segments.length === 0;
  const node = value as Record<string, unknown>;
  const branches = node['Fn::If'];
  if (Array.isArray(branches)) {
    return branches.slice(1).some((branch) => mayReachPath(branch, segments));
  }
  if (node['Ref'] === 'AWS::NoValue') return false;
  if (Object.keys(node).some((key) => key === 'Ref' || key.startsWith('Fn::'))) return true;
  const [head, ...rest] = segments;
  return head === undefined || mayReachPath(node[head], rest);
}

export function findSdkUnmodelledNestedProperties(
  resourceType: string,
  templateProperties: Record<string, unknown> | undefined
): Array<{ property: string; rationale: string }> {
  const declared = declaredPaths(resourceType);
  if (templateProperties === undefined) return [];
  const routed = new Map<string, string>();
  for (const path of declared) {
    const [top, ...rest] = path.split('.');
    if (routed.has(top!)) continue;
    if (holdsPath(templateProperties[top!], rest)) {
      routed.set(top!, sdkUnmodelledNestedRationale(path));
    }
  }
  return [...routed].map(([property, rationale]) => ({ property, rationale }));
}

/**
 * Drops exactly what `findSdkUnmodelledNestedProperties` finds, and an object that leaves empty.
 * Returns the input itself when nothing applies.
 */
export function withoutSdkUnmodelledNestedMembers(
  resourceType: string,
  properties: Record<string, unknown>
): Record<string, unknown> {
  let written = properties;
  for (const path of declaredPaths(resourceType)) {
    const segments = path.split('.');
    if (holdsPath(written, segments)) written = withoutPath(written, segments) ?? {};
  }
  return written;
}

function withoutPath<T>(value: T, segments: readonly string[]): T | undefined {
  if (!holdsPath(value, segments)) return value;
  const [head, ...rest] = segments;
  if (head === undefined) return undefined;
  if (Array.isArray(value)) {
    return value.map((item: unknown) => withoutPath(item, segments) ?? {}) as T;
  }
  const { [head]: child, ...others } = value as Record<string, unknown>;
  const kept = withoutPath(child, rest);
  if (kept !== undefined) return { ...value, [head]: kept };
  return Object.keys(others).length > 0 ? (others as T) : undefined;
}

function holdsPath(value: unknown, segments: readonly string[]): boolean {
  if (value === undefined || value === null) return false;
  if (Array.isArray(value)) return value.some((item) => holdsPath(item, segments));
  if (segments.length === 0) return true;
  if (typeof value !== 'object') return false;
  const [head, ...rest] = segments;
  return holdsPath((value as Record<string, unknown>)[head!], rest);
}
