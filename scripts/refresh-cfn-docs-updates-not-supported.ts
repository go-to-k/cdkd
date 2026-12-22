import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const SNAPSHOT_PATH = resolve(repoRoot, 'tests/fixtures/cfn-docs-updates-not-supported.json');
const REGISTRY_SNAPSHOT = resolve(repoRoot, 'tests/fixtures/cfn-registry-create-only-paths.json');

export const DOCS_ORIGIN = 'https://docs.aws.amazon.com';
export const DOCS_BASE = `${DOCS_ORIGIN}/AWSCloudFormation/latest/TemplateReference/`;
const MIN_TYPE_PAGES = 1500;
/** Set near 0.8 of the real line count, so a layout change on struct pages alone also fails. */
const MIN_UPDATE_LINES = 36000;
const MAX_PAGE_BYTES = 5 * 1024 * 1024;
const CONCURRENCY = 8;
const ATTEMPTS = 6;

/**
 * A value outside this set must fail the refresh, or a reworded category silently drops
 * candidates.
 */
export const KNOWN_UPDATE_REQUIRES: ReadonlySet<string> = new Set([
  'No interruption',
  'Some interruptions',
  'Replacement',
  'Updates are not supported.',
]);

export interface DocsNotSupportedSnapshot {
  readonly _comment: readonly string[];
  readonly source: string;
  readonly pages: Readonly<Record<string, readonly string[]>>;
}

export function typePageSlug(type: string): string {
  const [, service, resource] = type.split('::');
  return `aws-resource-${service!.toLowerCase()}-${resource!.toLowerCase()}`;
}

export function structPageSlug(type: string, structName: string): string {
  const [, service, resource] = type.split('::');
  return `aws-properties-${service!.toLowerCase()}-${resource!.toLowerCase()}-${structName.toLowerCase()}`;
}

export function parsePage(html: string): {
  updateRequires: ReadonlyMap<string, string>;
  links: readonly string[];
} {
  const updateRequires = new Map<string, string>();
  const block =
    /<dt id="cfn-[^"]*"><span[^>]*><code[^>]*>([A-Za-z0-9_]+)<\/code>[\s\S]*?<\/dt>\s*<dd>([\s\S]*?)<\/dd>/g;
  for (const m of html.matchAll(block)) {
    const line = /<em>Update requires<\/em>:\s*([\s\S]*?)<\/p>/.exec(m[2]!);
    if (!line) continue;
    updateRequires.set(m[1]!, line[1]!.replace(/<[^>]+>/g, '').trim());
  }
  const links = [...new Set([...html.matchAll(/href="\.\/(aws-properties-[a-z0-9-]+)\.html"/g)].map((m) => m[1]!))];
  return { updateRequires, links };
}

export function isNotSupported(updateRequires: string): boolean {
  return updateRequires === 'Updates are not supported.';
}

async function fetchPage(slug: string): Promise<string | undefined> {
  const url = `${DOCS_BASE}${slug}.html`;
  let lastError: unknown;
  for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
    try {
      // The reference redirects a type with no page to its index, so a redirect or 404 means an
      // absent page.
      const res = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(30_000) });
      if (res.status === 404 || (res.status >= 300 && res.status < 400)) return undefined;
      if (!res.ok) {
        const after = Number(res.headers.get('retry-after'));
        throw Object.assign(new Error(`HTTP ${res.status}`), {
          waitMs: Number.isFinite(after) && after > 0 ? Math.min(after, 60) * 1000 : undefined,
        });
      }
      const declared = Number(res.headers.get('content-length'));
      if (Number.isFinite(declared) && declared > MAX_PAGE_BYTES) {
        throw new Error(`page over ${MAX_PAGE_BYTES} bytes`);
      }
      const body = await res.text();
      if (body.length > MAX_PAGE_BYTES) throw new Error(`page over ${MAX_PAGE_BYTES} bytes`);
      return body;
    } catch (err) {
      lastError = err;
      const waitMs = (err as { waitMs?: number }).waitMs ?? 1000 * 2 ** (attempt - 1);
      if (attempt < ATTEMPTS) await new Promise((r) => setTimeout(r, waitMs));
    }
  }
  throw new Error(`${url}: ${(lastError as Error).message}`);
}

export function buildSnapshot(pages: ReadonlyMap<string, readonly string[]>): DocsNotSupportedSnapshot {
  const sorted: Record<string, readonly string[]> = {};
  for (const slug of [...pages.keys()].sort()) sorted[slug] = [...pages.get(slug)!].sort();
  return {
    _comment: [
      'Every property the CloudFormation template reference marks "Update requires: Updates are',
      'not supported.", by page slug (go-to-k/cdkd#8047). Read OFFLINE by',
      'scripts/spec-replacement-candidates.ts, beside the spec\'s causesReplacement.',
      'Refresh: `vp run gen:cfn-docs-updates-not-supported` (network).',
    ],
    source: DOCS_BASE,
    pages: sorted,
  };
}

async function main(): Promise<void> {
  const registry = JSON.parse(readFileSync(REGISTRY_SNAPSHOT, 'utf8')) as {
    types: Record<string, unknown>;
  };
  const typeSlugs = Object.keys(registry.types)
    .filter((t) => t.startsWith('AWS::'))
    .map(typePageSlug);
  const queue = [...new Set(typeSlugs)];
  const seen = new Set(queue);
  const hits = new Map<string, string[]>();
  let typePages = 0;
  let updateLines = 0;
  let missing = 0;
  const unknown: string[] = [];
  const worker = async (): Promise<void> => {
    for (let slug = queue.shift(); slug !== undefined; slug = queue.shift()) {
      const html = await fetchPage(slug);
      if (html === undefined) {
        missing++;
        continue;
      }
      if (slug.startsWith('aws-resource-')) typePages++;
      const { updateRequires, links } = parsePage(html);
      updateLines += updateRequires.size;
      for (const [property, value] of updateRequires) {
        if (!KNOWN_UPDATE_REQUIRES.has(value)) unknown.push(`${slug}#${property}: ${value}`);
      }
      const notSupported = [...updateRequires].filter(([, v]) => isNotSupported(v)).map(([k]) => k);
      if (notSupported.length > 0) hits.set(slug, notSupported);
      for (const link of links) {
        if (!seen.has(link)) {
          seen.add(link);
          queue.push(link);
        }
      }
    }
  };
  // A worker that finds the queue empty exits; the one still fetching drains what it pushes, so no
  // page is lost.
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  if (queue.length > 0) throw new Error(`${queue.length} pages left unfetched`);
  if (unknown.length > 0) {
    throw new Error(
      `"Update requires" values outside KNOWN_UPDATE_REQUIRES (reworded or new; classify each): ` +
        unknown.slice(0, 20).join('; ')
    );
  }
  if (typePages < MIN_TYPE_PAGES) {
    throw new Error(`only ${typePages} type pages fetched (minimum ${MIN_TYPE_PAGES})`);
  }
  if (updateLines < MIN_UPDATE_LINES) {
    throw new Error(
      `only ${updateLines} "Update requires" lines parsed (minimum ${MIN_UPDATE_LINES}): the page layout changed`
    );
  }
  const snapshot = buildSnapshot(hits);
  const tmp = `${SNAPSHOT_PATH}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(snapshot, null, 2)}\n`);
  renameSync(tmp, SNAPSHOT_PATH);
  process.stderr.write(
    `cfn-docs-updates-not-supported: ${seen.size} pages crawled (${typePages} type pages, ` +
      `${missing} absent), ${updateLines} "Update requires" lines, ${hits.size} pages with a match.\n`
  );
}

if (Boolean(process.argv[1]) && resolve(process.argv[1]!) === fileURLToPath(import.meta.url)) {
  main().catch((err: unknown) => {
    process.stderr.write(`cfn-docs-updates-not-supported: failed — ${(err as Error).message}\n`);
    process.exit(1);
  });
}
