/**
 * Must stay an external .mjs: otherwise Vitest wraps TypeScript in an interop Proxy that makes AST
 * walks much slower.
 */
import typescript from 'typescript-v6/lib/typescript.js';

const ts = typescript;
export default ts;
