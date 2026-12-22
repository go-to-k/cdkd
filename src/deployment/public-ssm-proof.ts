import { IntrinsicFunctionResolver } from './intrinsic-function-resolver.js';
import type { ResolverContext } from './intrinsic-resolver/context.js';
import { resolveDynamicReferences } from './intrinsic-resolver/dynamic-refs.js';
import type { RecordedSecretValues } from './secret-redaction/pairs.js';
import { dynamicReferenceTokens } from './secret-redaction/redact-path.js';
import { isSingleDynamicReferenceToken } from './secret-redaction/rules.js';
import {
  provenPublicValue,
  recordProvenPublicExpression,
  wholeStringLeavesOf,
} from './secret-redaction/mask-only.js';
import {
  classifyReplaySecretRegion,
  regionLessSecretName,
} from './secret-region-classification.js';
import type { ProducerRegionEvidence } from './producer-regions-scope.js';
import { safeMsg } from '../utils/display-safe.js';

export class PublicSsmProver {
  private resolver: IntrinsicFunctionResolver | undefined;
  private readonly verdicts = new Map<string, Promise<string | undefined>>();
  private readonly region: string;
  private readonly loadEvidence: () => Promise<ProducerRegionEvidence>;
  private evidence: Promise<ProducerRegionEvidence> | undefined;
  private readonly logger: { debug(message: string): void };

  constructor(
    region: string,
    loadEvidence: () => Promise<ProducerRegionEvidence>,
    logger: { debug(message: string): void }
  ) {
    this.region = region;
    this.loadEvidence = loadEvidence;
    this.logger = logger;
  }

  async proofBagFor(source: unknown): Promise<RecordedSecretValues> {
    const bag: RecordedSecretValues = new Map();
    for (const token of mixedLeafSsmTokens(source)) {
      const value = await this.publicValue(token);
      if (value !== undefined) recordProvenPublicExpression(bag, token, value);
    }
    return bag;
  }

  private publicValue(token: string): Promise<string | undefined> {
    let verdict = this.verdicts.get(token);
    if (!verdict) {
      verdict = this.lookUp(token);
      this.verdicts.set(token, verdict);
    }
    return verdict;
  }

  private async lookUp(token: string): Promise<string | undefined> {
    let regions: readonly string[] = [];
    if (regionLessSecretName(token) !== undefined) {
      this.evidence ??= this.loadEvidence().catch(() => ({ regions: [], complete: false }));
      const evidence = await this.evidence;
      if (!evidence.complete) return undefined;
      regions = evidence.regions;
    }
    if (classifyReplaySecretRegion(token, this.region, regions).kind !== 'local') {
      return undefined;
    }
    this.resolver ??= new IntrinsicFunctionResolver(this.region);
    const probe: RecordedSecretValues = new Map();
    const context: ResolverContext = {
      template: { Resources: {} },
      resources: {},
      recordedSecretValues: probe,
      skipDynamicReferences: true,
    };
    try {
      await resolveDynamicReferences(this.resolver, token, context);
    } catch (err) {
      // Log the error name only: its message can carry the parameter name.
      const name = err instanceof Error ? err.name : typeof err;
      this.logger.debug(
        safeMsg`Could not prove an ssm dynamic reference public (${name}); a leaf embedding it ` +
          `keeps its {{resolve:...}} expression in observedProperties.`
      );
      return undefined;
    }
    return provenPublicValue(probe, token);
  }
}

function mixedLeafSsmTokens(source: unknown): Set<string> {
  const tokens = new Set<string>();
  for (const leaf of wholeStringLeavesOf(source)) {
    if (isSingleDynamicReferenceToken(leaf)) continue;
    for (const token of dynamicReferenceTokens(leaf)) {
      if (token.startsWith('{{resolve:ssm:')) tokens.add(token);
    }
  }
  return tokens;
}
