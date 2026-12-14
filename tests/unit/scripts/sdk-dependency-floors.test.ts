import { readFileSync } from 'node:fs';
import { expect, it } from 'vite-plus/test';
import { parseAllDocuments } from 'yaml';

it('keeps runtime AWS SDK and Smithy floors at the versions used to build the CLI (#5948)', () => {
  const root = new URL('../../../', import.meta.url);
  const { dependencies } = JSON.parse(readFileSync(new URL('package.json', root), 'utf8')) as {
    dependencies: Record<string, string>;
  };
  // pnpm can write a separate package-manager document before the project lock.
  const documents = parseAllDocuments(readFileSync(new URL('pnpm-lock.yaml', root), 'utf8'));
  expect(documents.flatMap((doc) => doc.errors)).toEqual([]);
  const importer = ['importers', '.', 'dependencies'];
  const lock = documents.find((doc) => doc.hasIn(importer));
  expect(lock).toBeDefined();
  const names = Object.keys(dependencies).filter(
    (name) => name.startsWith('@aws-sdk/') || name.startsWith('@smithy/')
  );
  expect(names).toContain('@aws-sdk/client-s3');
  expect(names).toContain('@smithy/signature-v4');
  for (const name of names) {
    const version = lock?.getIn([...importer, name, 'version']);
    expect(typeof version, name).toBe('string');
    // A resolved peer group follows the version in parentheses.
    expect(dependencies[name], name).toBe(`^${String(version).split('(')[0]}`);
  }
});
