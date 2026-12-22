import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, expect } from 'vite-plus/test';
import { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import { loadProviderClasses, registerAllProviders } from '../../../src/provisioning/register-providers.js';
import {
  SDK_REMOVE_PROTECTION_TYPES,
  removeProtectionTypes,
} from '../../../src/provisioning/remove-protection-types.js';
import { ccProtectionRegistryTypes } from '../../../src/provisioning/cc-protection-properties.js';
import { PROTECTION_PROPERTY_BY_TYPE } from '../../../src/provisioning/protection-flags.js';
import {
  destroyRemoveProtectionHelp,
  stateDestroyRemoveProtectionHelp,
} from './remove-protection-help.js';
import { companionFiles } from '../../../scripts/provider-companion-files.ts';

const providerClasses = await loadProviderClasses();

const PROVIDERS_DIR = join(import.meta.dirname, '../../../src/provisioning/providers');

const files = readdirSync(PROVIDERS_DIR).filter((f) => f.endsWith('.ts'));
const source = new Map(
  files.map((f) => [
    f,
    [join(PROVIDERS_DIR, f), ...companionFiles(join(PROVIDERS_DIR, f))]
      .map((path) => readFileSync(path, 'utf8'))
      .join('\n'),
  ])
);

function fileOfClass(className: string): string | undefined {
  return files.find((f) => source.get(f)!.includes(`export class ${className} `));
}

function registeredTypeFiles(): Map<string, string> {
  const registry = new ProviderRegistry();
  registerAllProviders(registry, providerClasses);
  const out = new Map<string, string>();
  for (const type of registry.getRegisteredTypes()) {
    const file = fileOfClass(registry.getProvider(type).constructor.name);
    if (file) out.set(type, file);
  }
  return out;
}

/** Match the call-site spelling so a mention in a comment does not count. */
const readsFlag = (file: string): boolean =>
  /\bcontext\?\.removeProtection\b/.test(source.get(file)!);

describe('--remove-protection types match the providers (go-to-k/cdkd#2660)', () => {
  const typeFiles = registeredTypeFiles();

  it('resolves registered types to provider files (so the sweeps below read something)', () => {
    expect(typeFiles.size).toBeGreaterThanOrEqual(100);
  });

  it("every listed SDK type's registered provider reads removeProtection", () => {
    const wrong = SDK_REMOVE_PROTECTION_TYPES.filter((t) => {
      const file = typeFiles.get(t);
      return file === undefined || !readsFlag(file);
    });
    expect(wrong).toEqual([]);
  });

  it('every provider file that reads removeProtection registers a listed type', () => {
    const flipping = files.filter(readsFlag);
    // Floor: a regex that stops matching must not pass by finding no files.
    expect(flipping.length).toBeGreaterThanOrEqual(11);
    const listed = new Set(SDK_REMOVE_PROTECTION_TYPES);
    const unlisted = flipping.filter(
      (f) => ![...typeFiles].some(([type, file]) => file === f && listed.has(type))
    );
    expect(
      unlisted,
      'a provider honours --remove-protection but none of its types is in SDK_REMOVE_PROTECTION_TYPES'
    ).toEqual([]);
  });

  it('the SDK list and the Cloud Control registry do not overlap', () => {
    const cc = new Set(ccProtectionRegistryTypes());
    expect(SDK_REMOVE_PROTECTION_TYPES.filter((t) => cc.has(t))).toEqual([]);
  });

  for (const [label, help] of [
    ['cdkd destroy', destroyRemoveProtectionHelp()],
    ['cdkd state destroy', stateDestroyRemoveProtectionHelp()],
  ] as const) {
    it(`${label} --remove-protection help names every covered type`, () => {
      expect(removeProtectionTypes().filter((t) => !help.includes(t))).toEqual([]);
      expect(help).toContain('AWS::EMR::Cluster');
      expect(help).toContain('AWS::DynamoDB::GlobalTable');
      expect(help).toMatch(/, and AWS::[A-Za-z0-9]+::[A-Za-z0-9]+\.$/);
    });
  }

  it('docs/cli-destroy.md --remove-protection table has a row for every covered type', () => {
    const doc = readFileSync(join(import.meta.dirname, '../../../docs/cli-destroy.md'), 'utf8');
    expect(removeProtectionTypes().filter((t) => !doc.includes(`| \`${t}\` |`))).toEqual([]);
  });

  it('the destroy prompt can count every covered type', () => {
    expect(removeProtectionTypes().filter((t) => !(t in PROTECTION_PROPERTY_BY_TYPE))).toEqual(
      []
    );
  });
});
