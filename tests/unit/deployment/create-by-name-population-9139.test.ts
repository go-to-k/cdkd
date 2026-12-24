/**
 * go-to-k/cdkd#9139: every type whose unnamed SDK create records a create-by-name intent must
 * send exactly the name the intent records, or the collision advice and the destroy / deploy
 * warnings would name a resource that is not the one AWS made.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, expect } from 'vite-plus/test';
import { recordsCreateByName } from '../../../src/deployment/generated-name-guard.js';
import { fallbackNameRuleTypes } from '../../../src/provisioning/resource-name.js';
import { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import { loadProviderClasses, registerAllProviders } from '../../../src/provisioning/register-providers.js';

const PROVIDER_CLASSES = await loadProviderClasses();
const PROVIDERS_DIR = join(import.meta.dirname, '../../../src/provisioning/providers');

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) return sources(path);
    return path.endsWith('.ts') ? [readFileSync(path, 'utf8')] : [];
  });
}

describe('create-by-name intents name what the SDK create sends', () => {
  it('every recording type with an SDK provider derives its name with generatedNameFor', () => {
    const registry = new ProviderRegistry();
    registerAllProviders(registry, PROVIDER_CLASSES);
    const sdkTypes = new Set(registry.getRegisteredTypes());
    const recording = fallbackNameRuleTypes().filter((t) => sdkTypes.has(t) && recordsCreateByName(t));
    // A floor, measured: an empty population would pass every check below.
    expect(recording.length).toBeGreaterThanOrEqual(46);

    const text = sources(PROVIDERS_DIR).join('\n');
    const derivedBy = (type: string): boolean =>
      new RegExp(`generatedNameFor\\(\\s*'${type.replaceAll(':', '\\:')}'`).test(text);
    expect(recording.filter((t) => !derivedBy(t))).toEqual([]);
  });

  it('name-adopting, create-token and name-rewriting types never record one', () => {
    for (const type of [
      'AWS::SQS::Queue',
      'AWS::Logs::LogGroup',
      'AWS::EFS::FileSystem',
      'AWS::IAM::Role',
      'AWS::ElasticLoadBalancingV2::LoadBalancer',
      'AWS::Lambda::LayerVersion',
      'AWS::ECS::TaskDefinition',
      'AWS::IAM::Policy',
    ]) {
      expect(recordsCreateByName(type)).toBe(false);
    }
    expect(recordsCreateByName('AWS::Kinesis::Stream')).toBe(true);
    expect(recordsCreateByName('AWS::DynamoDB::Table')).toBe(true);
  });
});
