/**
 * Capture every property the CloudFormation template reference marks
 * "Update requires: Updates are not supported." into
 * `tests/fixtures/cfn-docs-updates-not-supported.json` (go-to-k/cdkd#8047).
 *
 * `@aws-cdk/aws-service-spec` reads the same reference but keeps only its
 * "Replacement" / "Some interruptions" categories (`causesReplacement`), so
 * a property documented as not updatable, while the registry schema leaves it
 * mutable, is no spec-replacement candidate (`spec-replacement-candidates.ts`)
 * and cdkd sends its change as an in-place update. An
 * `AWS::CloudFront::KeyValueStore`'s `ImportSource` was one: CloudFormation
 * replaces the store on it, while cdkd recorded the change as applied (#8047).
 *
 * The crawl starts at each registry type's page (the type list of
 * `cfn-registry-create-only-paths.json`) and follows every linked property
 * page (`aws-properties-*.html`), so nested struct members are captured too.
 * Only pages holding a match are written, keyed by the page slug: a struct's
 * page is `aws-properties-<service>-<resource>-<struct name>`, lower case,
 * which the candidate derivation maps back to the spec's struct.
 *
 * Network-only and outside `gen:all-matrices`, like the registry captures;
 * the daily `cfn-schema-refresh` job runs it on Mondays and on a manual
 * dispatch only (13k requests), keeping the last successful capture between. Fails closed on a crawl that
 * reached too few pages, or a page layout the parse no longer reads (too few
 * "Update requires" lines): an empty capture would silently drop the
 * candidates it exists to surface.
 */

import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const SNAPSHOT_PATH = resolve(repoRoot, 'tests/fixtures/cfn-docs-updates-not-supported.json');
const REGISTRY_SNAPSHOT = resolve(repoRoot, 'tests/fixtures/cfn-registry-create-only-paths.json');

export const DOCS_ORIGIN = 'https://docs.aws.amazon.com';
export const DOCS_BASE = `${DOCS_ORIGIN}/AWSCloudFormation/latest/TemplateReference/`;
/** Fewer type pages than this is a broken crawl, never a refresh. */
const MIN_TYPE_PAGES = 1500;
/**
 * Fewer parsed "Update requires" lines than this is a layout the parse no
 * longer reads: about 0.8 of the 45,646 measured on 2026-12-11, so a layout
 * change on the struct pages alone (most of the lines) also fails.
 */
const MIN_UPDATE_LINES = 36000;
const MAX_PAGE_BYTES = 5 * 1024 * 1024;
const CONCURRENCY = 8;
const ATTEMPTS = 6;

/**
 * Every "Update requires" value the reference uses. A value outside this set
 * fails the refresh: a reworded or new category could otherwise stop matching
 * {@link isNotSupported} and drop its candidates without a trace.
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
  /** Page slug -> the properties on it documented as not updatable, sorted. */
  readonly pages: Readonly<Record<string, readonly string[]>>;
}

/** The type page slug of a registry type, as the reference names it. */
export function typePageSlug(type: string): string {
  const [, service, resource] = type.split('::');
  return `aws-resource-${service!.toLowerCase()}-${resource!.toLowerCase()}`;
}

/** The page slug of a struct of `type`, as the reference names it. */
export function structPageSlug(type: string, structName: string): string {
  const [, service, resource] = type.split('::');
  return `aws-properties-${service!.toLowerCase()}-${resource!.toLowerCase()}-${structName.toLowerCase()}`;
}

/** What one page says: every property's "Update requires" value, and the linked property pages. */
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
      // Never followed: the reference answers a type it has no page for (a
      // registry type not yet documented) with a redirect to its index, so a
      // redirect or a 404 is an absent page.
      const res = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(30_000) });
      if (res.status === 404 || (res.status >= 300 && res.status < 400)) return undefined;
      if (!res.ok) {
        // A throttle names its own wait; honour it (capped) before backing off.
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
  // Workers drain a queue the others extend. A worker that finds it empty
  // stops even while another is still fetching; the last one left drains what
  // it pushes itself, so no page is lost, only parallelism at the tail.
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
