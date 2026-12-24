import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import type { IntrinsicFunctionResolver } from '../intrinsic-function-resolver.js';
import { injectiveKey } from '../../state/record-keys.js';
import {
  ambientCredentialConfig,
  credentialFingerprint,
} from '../../utils/ambient-client-defaults.js';
import { canonicalizeRegion } from '../../utils/aws-partition.js';
import { STACK_REF_MAX_CODE_POINTS, displayAwsMessage } from '../../utils/display-safe.js';
import { MAX_LISTED_AVAILABLE_OUTPUTS, type ResolverContext, quotedRender } from './support.js';
import type { ResolverClients } from './clients.js';
import {
  type ResolverMasker,
  displayMasked,
  displayMaskedIdent,
  logOperand,
} from './masking-display.js';
import { positionalNameMask } from './stack-output.js';
import { DescribeStacksCommand, ListExportsCommand } from '@aws-sdk/client-cloudformation';
import type { Export as CfnExport } from '@aws-sdk/client-cloudformation';

export interface CfnFallbackCacheDeps {
  readonly clients: ResolverClients;
  readonly resolverRegion: string;
  readonly logger: () => Pick<IntrinsicFunctionResolver['logger'], 'warn'>;
  readonly resolver: ResolverMasker;
}

/** The stack name of a CloudFormation `ExportingStackId` ARN, or `undefined` when it is not one. */
export function cfnStackNameOfStackId(stackId: string | undefined): string | undefined {
  if (stackId === undefined) return undefined;
  const match = /^arn:[^:]+:cloudformation:[^:]*:[^:]*:stack\/([^/]+)\/[^/]+$/.exec(stackId);
  return match?.[1];
}

export class CfnFallbackCache {
  readonly cfnExportsPromises = new Map<string, Promise<CfnExport[]>>();
  readonly cfnStackOutputsCache = new Map<string, Promise<Record<string, string> | undefined>>();

  private readonly deps: CfnFallbackCacheDeps;

  constructor(deps: CfnFallbackCacheDeps) {
    this.deps = deps;
  }

  async lookupCfnExport(
    exportName: string,
    context?: ResolverContext
  ): Promise<{ value: string; exportingStackId?: string } | undefined> {
    const listingKey = credentialFingerprint(ambientCredentialConfig());
    let listing = this.cfnExportsPromises.get(listingKey);
    if (!listing) {
      const fetched = this.fetchAllCfnExports();
      listing = fetched;
      this.cfnExportsPromises.set(listingKey, fetched);
      fetched.catch(() => {
        if (this.cfnExportsPromises.get(listingKey) === fetched) {
          this.cfnExportsPromises.delete(listingKey);
        }
      });
    }
    try {
      const exports = await listing;
      for (const exp of exports) {
        if (exp.Name === exportName && exp.Value !== undefined) {
          return {
            value: exp.Value,
            ...(exp.ExportingStackId && { exportingStackId: exp.ExportingStackId }),
          };
        }
      }
      return undefined;
    } catch (error) {
      // not-in-class(this.deps.resolverRegion): a region, operator-supplied (--region) or a
      // state-record field.
      this.deps
        .logger()
        .warn(
          `Fn::ImportValue: CloudFormation ListExports fallback failed for export ` +
            `${quotedRender(logOperand(this.deps.resolver, exportName, context, { render: 'plain' }), "'")} ` +
            `(region ${this.deps.resolverRegion}): ` +
            `${logOperand(this.deps.resolver, describeAwsFailure(error).detail, context, { render: 'plain' })}. ` +
            `Grant cloudformation:ListExports to resolve exports from CloudFormation-managed stacks, ` +
            `or pass --no-cfn-fallback to disable the fallback.`
        );
      return undefined;
    }
  }

  async fetchAllCfnExports(): Promise<CfnExport[]> {
    const client = this.deps.clients.getCfnClient(this.deps.resolverRegion);
    const exports: CfnExport[] = [];
    let nextToken: string | undefined;
    do {
      const res = await client.send(new ListExportsCommand({ NextToken: nextToken }));
      exports.push(...(res.Exports ?? []));
      nextToken = res.NextToken;
    } while (nextToken);
    return exports;
  }

  async lookupCfnStackOutputs(
    stackName: string,
    region: string,
    context: ResolverContext | undefined,
    loggedRegionText: string
  ): Promise<Record<string, string> | undefined> {
    const cacheKey = injectiveKey(
      canonicalizeRegion(region),
      stackName,
      credentialFingerprint(ambientCredentialConfig())
    );
    let fetch = this.cfnStackOutputsCache.get(cacheKey);
    if (!fetch) {
      fetch = this.fetchCfnStackOutputs(stackName, region);
      this.cfnStackOutputsCache.set(cacheKey, fetch);
      fetch.catch(() => {
        if (this.cfnStackOutputsCache.get(cacheKey) === fetch) {
          this.cfnStackOutputsCache.delete(cacheKey);
        }
      });
    }
    try {
      return await fetch;
    } catch (error) {
      const message = describeAwsFailure(error).detail;
      const resolver = this.deps.resolver;
      const cfnNameMask = positionalNameMask(resolver, [
        [stackName, logOperand(resolver, stackName, context, { render: 'plain' })],
        [region, logOperand(resolver, loggedRegionText, context, { render: 'plain' })],
      ]);
      this.deps.logger().warn(
        // stackName may be a resolved secret or hold control characters: mask and strip it
        // wherever printed.
        `Fn::GetStackOutput: CloudFormation DescribeStacks fallback failed for stack ` +
          `${logOperand(resolver, stackName, context, { render: (text) => displayMaskedIdent(resolver, text, context, STACK_REF_MAX_CODE_POINTS) })} ` +
          `(${logOperand(resolver, loggedRegionText, context, { render: (text) => displayMaskedIdent(resolver, text, context) })}): ` +
          `${logOperand(resolver, message, context, { render: (text) => displayAwsMessage(displayMasked(resolver, cfnNameMask ? cfnNameMask(text) : text, context)) })}. ` +
          `Grant cloudformation:DescribeStacks to resolve outputs from CloudFormation-managed ` +
          `stacks, or pass --no-cfn-fallback to disable the fallback.`
      );
      return undefined;
    }
  }

  async fetchCfnStackOutputs(
    stackName: string,
    region: string
  ): Promise<Record<string, string> | undefined> {
    try {
      const client = this.deps.clients.getCfnClient(region);
      const res = await client.send(new DescribeStacksCommand({ StackName: stackName }));
      const stack = res.Stacks?.[0];
      if (!stack) return undefined;
      const outputs: Record<string, string> = {};
      for (const out of stack.Outputs ?? []) {
        if (out.OutputKey && out.OutputValue !== undefined) {
          // allow-template-keyed-bag-read: `OutputKey` is a CloudFormation output
          // LOGICAL ID, which CFn constrains to alphanumerics -- so it cannot be
          // `__proto__` and the write never reaches the inherited setter. (It IS
          // template text, the producer stack's; the constraint is what makes it
          // safe, not the provenance.)
          outputs[out.OutputKey] = out.OutputValue;
        }
      }
      return outputs;
    } catch (error) {
      // Require the typed name too: a credentials error containing the phrase must not become a
      // silent miss.
      if (
        error instanceof Error &&
        error.name === 'ValidationError' &&
        /does not exist/i.test(error.message)
      ) {
        return undefined;
      }
      throw error;
    }
  }
}

/** Producer output keys can hold plaintext secrets and reach CI logs: keep them masked and capped. */
export function describeAvailableOutputs(
  masker: ResolverMasker,
  keys: string[],
  context?: ResolverContext
): string {
  if (keys.length === 0) return '(none)';
  const shown = keys.slice(0, MAX_LISTED_AVAILABLE_OUTPUTS);
  const rendered = shown.map((k) => displayMasked(masker, k, context)).join(', ');
  const hidden = keys.length - shown.length;
  return hidden > 0 ? `${rendered} (+${hidden} more)` : rendered;
}
