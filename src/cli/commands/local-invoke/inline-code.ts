import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import {
  displayAssemblyPath,
  renderAssemblyPathEscape,
  resolveAssemblyPath,
} from '../../../utils/assembly-path.js';
import { inlineResponseModuleFiles } from '../../../provisioning/providers/lambda-function/inline-response-module.js';

/** `Handler` is template-supplied and becomes a written filename: refuse paths that escape `dir`. */
export function resolveInlineCodeFilePath(
  dir: string,
  modulePath: string,
  fileExtension: string,
  handler: string
): string {
  const resolved = resolveAssemblyPath(dir, `${modulePath}${fileExtension}`);
  if (!resolved.contained) {
    // cdkd-raw-beside-safe: `renderAssemblyPathEscape` is a safe RENDERER, not
    // a value — it renders every path through `displayAssemblyPath` and the
    // rest of its text is this file's own literal. The population fence sees a
    // bare call beside a `displaySafe(...)` and cannot tell the two apart.
    throw new Error(
      `Handler ${displayAssemblyPath(handler)} names a module path that ` +
        `${renderAssemblyPathEscape(
          resolved,
          dir,
          'materialize it',
          `A Handler's module path names a file inside the function's own code directory; ` +
            `one that leaves it would write the inline Code.ZipFile body to an arbitrary ` +
            `path on this machine. Refusing to materialize it.`
        )}`
    );
  }
  return resolved.path;
}

/** The handler's file is written last, so a helper module never overwrites it. */
export function writeInlineCodeFiles(
  dir: string,
  filePath: string,
  source: string,
  fileExtension: string
): void {
  const files = [
    ...inlineResponseModuleFiles(source, fileExtension).map((file) => ({
      path: path.join(dir, file.name),
      content: file.content,
    })),
    { path: filePath, content: source },
  ];
  for (const file of files) {
    mkdirSync(path.dirname(file.path), { recursive: true });
    writeFileSync(file.path, file.content, 'utf-8');
  }
}

export function materializeInlineCode(
  handler: string,
  source: string,
  fileExtension: string
): string {
  const lastDot = handler.lastIndexOf('.');
  if (lastDot <= 0) {
    throw new Error(`Handler '${handler}' is malformed: expected '<modulePath>.<exportName>'.`);
  }
  const modulePath = handler.substring(0, lastDot);
  const dir = mkdtempSync(path.join(tmpdir(), 'cdkd-local-invoke-'));
  try {
    const filePath = resolveInlineCodeFilePath(dir, modulePath, fileExtension, handler);
    writeInlineCodeFiles(dir, filePath, source, fileExtension);
  } catch (e) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /** best-effort */
    }
    throw e;
  }
  return dir;
}
