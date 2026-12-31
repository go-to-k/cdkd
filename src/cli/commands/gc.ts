import { Command, Option } from 'commander';
import { cliArgParser } from '../arg-parser.js';
import { commonOptions } from '../options.js';
import { withErrorHandling } from '../../utils/error-handler.js';
import { gcCommand, type GcOptions } from './gc/command.js';

export { collectAssetReferences, type AssetReferences } from './gc/asset-references.js';
export {
  listResponsePlaceholderCandidates,
  promptGcConfirm,
  type ResponsePlaceholderCandidate,
} from './gc/candidates.js';
export { gcCommand, type GcOptions } from './gc/command.js';

const DEFAULT_OLDER_THAN_MS = 30 * 24 * 60 * 60 * 1000;

/** Zero must be rejected: it disables the age guard that protects in-flight publishes. */
export function parseOlderThan(value: string): number {
  const match = /^(\d+(?:\.\d+)?)([dh])$/.exec(value.trim());
  if (!match) {
    throw new Error(
      `Invalid --older-than "${value}": expected '<number>d' or '<number>h' (e.g. 30d, 12h)`
    );
  }
  const num = Number(match[1]);
  if (!Number.isFinite(num) || num <= 0) {
    throw new Error(`Invalid --older-than "${value}": must be greater than zero`);
  }
  const multiplier = match[2] === 'd' ? 24 * 60 * 60 * 1000 : 60 * 60 * 1000;
  return Math.round(num * multiplier);
}

// gc deletes user data: resolve every ambiguity toward NOT deleting.
export function createGcCommand(): Command {
  const cmd = new Command('gc')
    .description(
      "Experimental. Garbage-collect unreferenced objects / images from ONE region's cdkd-owned asset " +
        'storage (asset bucket + container-asset ECR repo), plus abandoned custom-resource ' +
        'response placeholders in the state bucket (account-wide). References are collected ' +
        'from every cdkd state file; CDK bootstrap storage is never touched (use cdk gc).'
    )
    .option(
      '--state-bucket <bucket>',
      'S3 bucket holding cdkd state (default: cdkd-state-{accountId})'
    )
    .addOption(
      new Option(
        '--older-than <duration>',
        'Never delete an object / image newer than this age, even when unreferenced ' +
          '(protects in-flight publishes and recent rollback targets). Accepts <n>d / <n>h.'
      )
        .default(DEFAULT_OLDER_THAN_MS, '30d')
        .argParser(cliArgParser(parseOlderThan))
    )
    .option('--dry-run', 'Print the reclaim plan (per-item list + totals) without deleting', false)
    .addOption(
      new Option(
        '--region <region>',
        'Region whose cdkd asset storage to garbage-collect ' +
          '(defaults to AWS_REGION, then AWS_DEFAULT_REGION, then your AWS ' +
          "profile's region, then us-east-1)"
      )
    )
    .action(
      withErrorHandling(async (options: GcOptions): Promise<void> => {
        await gcCommand(options);
      })
    );

  commonOptions.forEach((opt) => cmd.addOption(opt));

  return cmd;
}
