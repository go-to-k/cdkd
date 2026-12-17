import { DescribeRepositoriesCommand } from '@aws-sdk/client-ecr';
import { pasteableAwsCommand, type PasteableAwsCommand } from '../replacement-protection-advice.js';

/**
 * go-to-k/cdkd#8546: what deleting an `AWS::ECR::ReplicationConfiguration`
 * leaves. Measured (Cloud Control, us-west-1 -> us-west-2): the delete puts
 * an empty configuration, and the destination repository ECR created on the
 * first replicated push, with every replicated image, stays and keeps
 * billing for storage.
 *
 * Read before the delete, while the rules still say where replication went:
 * every source repository a rule's filters match, then which of those names
 * exist in each destination region of the SAME registry. A repository of the
 * user's own with the same name also receives the copies, and nothing
 * records when replication began (to compare with a repository's
 * `createdAt`), so each is named as one replication MAY have created, to
 * check before deleting, and its command never carries `--force`. A destination in
 * another account's registry cannot be read with this identity: it is named
 * as not identified, with how to find it.
 */

interface Sender {
  send(command: unknown, options?: { abortSignal?: AbortSignal }): Promise<unknown>;
}

export interface EcrReplicaFindings {
  survivors: Array<{ what: string; commands: readonly PasteableAwsCommand[] }>;
  unidentified: string[];
}

interface Rule {
  destinations: Array<{ region: string; registryId: string | undefined }>;
  /** PREFIX_MATCH filters; empty means every repository. */
  prefixes: string[];
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

/** The rules of a replication configuration model (Cloud Control's or the record's). */
export function replicationRules(model: Record<string, unknown> | undefined): Rule[] {
  const config = model?.['ReplicationConfiguration'] as { Rules?: unknown } | undefined;
  if (!Array.isArray(config?.Rules)) return [];
  const rules: Rule[] = [];
  for (const raw of config.Rules as unknown[]) {
    const rule = raw as { Destinations?: unknown; RepositoryFilters?: unknown } | null;
    const destinations: Rule['destinations'] = [];
    for (const d of Array.isArray(rule?.Destinations) ? (rule.Destinations as unknown[]) : []) {
      const region = str((d as { Region?: unknown } | null)?.Region);
      if (region !== undefined) {
        destinations.push({ region, registryId: str((d as { RegistryId?: unknown }).RegistryId) });
      }
    }
    const prefixes: string[] = [];
    for (const f of Array.isArray(rule?.RepositoryFilters)
      ? (rule.RepositoryFilters as unknown[])
      : []) {
      const filter = str((f as { Filter?: unknown } | null)?.Filter);
      if (filter !== undefined) prefixes.push(filter);
    }
    if (destinations.length > 0) rules.push({ destinations, prefixes });
  }
  return rules;
}

/** Every repository name of a registry region, paginated. */
export async function repositoryNames(client: Sender, signal?: AbortSignal): Promise<string[]> {
  const names: string[] = [];
  let nextToken: string | undefined;
  do {
    const page = (await client.send(
      new DescribeRepositoriesCommand({ ...(nextToken !== undefined && { nextToken }) }),
      signal !== undefined ? { abortSignal: signal } : undefined
    )) as { repositories?: Array<{ repositoryName?: string }>; nextToken?: string };
    for (const r of page.repositories ?? []) {
      const name = str(r.repositoryName);
      if (name !== undefined) names.push(name);
    }
    nextToken = page.nextToken;
  } while (nextToken);
  return names;
}

/**
 * The destination repositories of `rules`, given the source region's
 * repository names and a reader of a destination region's names.
 * `registryId` is the configuration's own registry (its physical id).
 */
export async function ecrReplicaSurvivors(
  rules: readonly Rule[],
  registryId: string,
  sourceRepositories: readonly string[],
  destinationNames: (region: string) => Promise<string[]>,
  mask?: (text: string) => string
): Promise<EcrReplicaFindings> {
  const findings: EcrReplicaFindings = { survivors: [], unidentified: [] };
  const cmd = pasteableAwsCommand(mask);
  const wanted = new Map<string, Set<string>>();
  for (const rule of rules) {
    const matched = sourceRepositories.filter(
      (name) => rule.prefixes.length === 0 || rule.prefixes.some((p) => name.startsWith(p))
    );
    for (const d of rule.destinations) {
      if (d.registryId !== undefined && d.registryId !== registryId) {
        findings.unidentified.push(
          `the repositories replication created in another account's registry in ${d.region}; ` +
            `list them from that account with ` +
            cmd`aws ecr describe-repositories --region ${d.region}`.render()
        );
        continue;
      }
      const set = wanted.get(d.region) ?? new Set<string>();
      for (const name of matched) set.add(name);
      wanted.set(d.region, set);
    }
  }
  for (const [region, names] of wanted) {
    if (names.size === 0) continue;
    const present = new Set(await destinationNames(region));
    for (const name of [...names].sort()) {
      if (!present.has(name)) continue;
      findings.survivors.push({
        what:
          `ECR repository ${name} in ${region}, which may have been created by replication: ` +
          `check its images first (a repository of yours with that name receives the copies ` +
          `too); the delete refuses a repository that still holds images, and cdkd never ` +
          `prints the option that would force it`,
        // Never `--force`: it would delete every image of a repository that
        // is not replication's.
        commands: [
          cmd`aws ecr describe-images --repository-name ${name} --region ${region}`,
          cmd`aws ecr delete-repository --repository-name ${name} --region ${region}`,
        ],
      });
    }
  }
  return findings;
}

export const ECR_REPLICA_BILLING =
  'the replicated images keep billing for ECR storage until they are deleted';
