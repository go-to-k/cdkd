import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { cdkdRemedy, proseQuoted } from '../../utils/pasteable-command.js';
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
import {
  type CfnStackPlacement,
  NestedStackNotListedError,
  cdkdRecordNameOfCfnStack,
  cfnStackNameOfStackId,
  describeStacksPlacementReader,
} from './cfn-record-name.js';
import type { Export as CfnExport } from '@aws-sdk/client-cloudformation';

export interface CfnFallbackCacheDeps {
  readonly clients: ResolverClients;
  readonly resolverRegion: string;
  readonly logger: () => Pick<IntrinsicFunctionResolver['logger'], 'warn'>;
  readonly resolver: ResolverMasker;
}

export { cfnStackNameOfStackId };

export class CfnFallbackCache {
  readonly cfnExportsPromises = new Map<string, Promise<CfnExport[]>>();
  readonly cfnStackOutputsCache = new Map<string, Promise<Record<string, string> | undefined>>();
  readonly cfnRecordNames = new Map<string, Promise<string | undefined>>();
  /** A failed walk is retried on the next read, but warned once per stack. */
  readonly warnedRecordNames = new Set<string>();
  /** The placement each successful outputs read saw, keyed as `cfnStackOutputsCache`. */
  readonly cfnOutputsPlacements = new Map<string, CfnStackPlacement>();

  private readonly deps: CfnFallbackCacheDeps;

  constructor(deps: CfnFallbackCacheDeps) {
    this.deps = deps;
  }

  /** `onFailure` takes a failed listing in place of the warning. */
  async lookupCfnExport(
    exportName: string,
    context?: ResolverContext,
    onFailure?: (error: unknown) => void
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
      if (onFailure) {
        onFailure(error);
        return undefined;
      }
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
    const cacheKey = stackReadKey(region, stackName);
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

  /**
   * The cdkd record name of the stack an outputs read found: no further call unless it is nested.
   * `undefined` when the read named no stack id or the walk failed (warned).
   */
  async recordNameOfReadStack(
    stackName: string,
    region: string,
    subject: string
  ): Promise<string | undefined> {
    const placement = this.cfnOutputsPlacements.get(stackReadKey(region, stackName));
    if (placement === undefined) return undefined;
    return this.recordNameOfCfnStack(placement.stackId, region, subject, placement);
  }

  /**
   * The cdkd record name `cdkd import --migrate-from-cloudformation` gives this stack, so a read
   * of a nested child's export matches the migrated `<root>~<logicalId>` record. Never throws: a
   * failed walk warns and answers `undefined`.
   */
  async recordNameOfCfnStack(
    stackId: string,
    region: string,
    subject: string,
    placement?: CfnStackPlacement
  ): Promise<string | undefined> {
    if (
      placement !== undefined &&
      (placement.parentId === undefined || placement.parentId === '')
    ) {
      return cfnStackNameOfStackId(placement.stackId);
    }
    const key = stackReadKey(region, stackId);
    let walk = this.cfnRecordNames.get(key);
    if (!walk) {
      walk = (async () => {
        const client = this.deps.clients.getCfnClient(region);
        const readPlacement = describeStacksPlacementReader(client);
        return cdkdRecordNameOfCfnStack(
          placement ?? (await readPlacement(stackId)),
          client,
          readPlacement
        );
      })();
      this.cfnRecordNames.set(key, walk);
      const settled = walk;
      walk.catch(() => {
        if (this.cfnRecordNames.get(key) === settled) this.cfnRecordNames.delete(key);
      });
    }
    try {
      return await walk;
    } catch (error) {
      if (this.warnedRecordNames.has(key)) return undefined;
      this.warnedRecordNames.add(key);
      if (error instanceof NestedStackNotListedError) {
        // not-in-class(subject): the caller's masked display of the export or stack it read.
        this.deps
          .logger()
          .warn(
            `The CloudFormation stack behind ${subject} is a nested stack its parent does not list ` +
              `(${describeAwsFailure(error).summary}), so the read is recorded under its own name and ` +
              `does not protect it once its root stack is migrated with ` +
              `${proseQuoted(cdkdRemedy('cdkd import', '--migrate-from-cloudformation'), '`')}. If the parent stack is being updated, ` +
              `deploy this stack again once that update finishes.`
          );
      } else {
        // not-in-class(subject): the caller's masked display of the export or stack it read.
        this.deps
          .logger()
          .warn(
            `Could not tell whether the CloudFormation stack behind ${subject} is a nested stack ` +
              `(${describeAwsFailure(error).summary}). The read is recorded under that stack's own ` +
              `name, so once its root stack is migrated with ${proseQuoted(cdkdRemedy('cdkd import', '--migrate-from-cloudformation'), '`')}, ` +
              `destroying the root is not refused while this stack reads it. Grant ` +
              `cloudformation:DescribeStacks and cloudformation:DescribeStackResources, and, when the ` +
              `parent stack holds more than 100 resources, cloudformation:ListStackResources.`
          );
      }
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
      if (stack.StackId !== undefined) {
        this.cfnOutputsPlacements.set(stackReadKey(region, stackName), {
          stackId: stack.StackId,
          parentId: stack.ParentId,
        });
      }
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

function stackReadKey(region: string, stack: string): string {
  return injectiveKey(
    canonicalizeRegion(region),
    stack,
    credentialFingerprint(ambientCredentialConfig())
  );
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
