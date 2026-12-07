/**
 * What `import ts from 'typescript-v6'` resolves to under Vitest (the
 * `test.alias` in vite.config.ts); `node scripts/*.ts` and the CI checks still
 * load the package directly.
 *
 * TypeScript is CommonJS, so Vitest hands every importer an interop Proxy and
 * rewrites each `ts.isX(node)` to `__vi_import_N__.default.isX(node)`: one Proxy
 * `get` trap per access, which also keeps V8 from inlining the AST predicates.
 * The scripts' AST walkers make millions of such accesses, so the same walk ran
 * ~5x slower under Vitest than under `node` (`loadReport()` of
 * gen-provider-replace-branches.ts: 46 s vs 8 s).
 *
 * This module is an external `.mjs` (`test.server.deps.external`), which
 * Vitest never wraps in that Proxy: importers read `default` off a plain ES
 * module namespace, and the walk runs at `node` speed. It re-exports the very
 * object the package exports, so nothing a test proves changes; the deep path
 * keeps this import out of the alias.
 */
import typescript from 'typescript-v6/lib/typescript.js';

const ts = typescript;
export default ts;
