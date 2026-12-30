import { describe, it, expect } from 'vite-plus/test';
import { loadProviderRegistries } from '../../_provider-registries.js';
import {
  DELETE_IDENTITY_ATTRIBUTES,
  RECREATED_COPY_IDENTITY_TYPES,
  SURVIVOR_IDENTITY_ATTRIBUTES,
} from '../../../../src/deployment/recorded-identity-attributes.js';
import { SDK_PHYSICAL_ID_CLASSES } from '../../../../src/deployment/physical-id-classes.js';

const { realAws } = loadProviderRegistries();

const ADDED = Object.keys(RECREATED_COPY_IDENTITY_TYPES).filter(
  (type) => !Object.hasOwn(SURVIVOR_IDENTITY_ATTRIBUTES, type)
);

describe('RECREATED_COPY_IDENTITY_TYPES (#9741)', () => {
  it('keeps every survivor type with its field', () => {
    for (const [type, field] of Object.entries(SURVIVOR_IDENTITY_ATTRIBUTES)) {
      expect(RECREATED_COPY_IDENTITY_TYPES[type]).toBe(field);
    }
    expect(ADDED.length).toBeGreaterThan(0);
  });

  for (const type of ADDED) {
    it(`${type} has an SDK provider that reads the copy identity back`, () => {
      expect(realAws.getProviderType(type)).toBe('sdk');
      const provider = realAws.getProvider(type);
      expect(typeof provider.recreatedCopyIdentity).toBe('function');
    });

    it(`${type} widens no delete guard and names its resource by a reusable id`, () => {
      expect(Object.hasOwn(DELETE_IDENTITY_ATTRIBUTES, type)).toBe(false);
      const idClass = SDK_PHYSICAL_ID_CLASSES.find(([listed]) => listed === type)?.[1];
      expect(idClass).toBeDefined();
      expect(idClass).not.toBe('minted');
    });
  }
});
