import { asRecord } from './shared.js';

type Bag = Record<string, unknown>;

/** CloudFormation generates a name for an empty one too, so `''` counts as no name. */
export function declaredName(...values: readonly unknown[]): string | undefined {
  return values.find((value) => value !== undefined && value !== null && value !== '') as
    | string
    | undefined;
}

/** Where each type declares its name: the nested block, then the top-level property. */
const NAME_PLACES: Readonly<Record<string, { block: string; topLevel?: string }>> = {
  'AWS::Glue::Connection': { block: 'ConnectionInput' },
  'AWS::Glue::Database': { block: 'DatabaseInput', topLevel: 'DatabaseName' },
  'AWS::Glue::Table': { block: 'TableInput', topLevel: 'Name' },
};

export function withoutEmptyName(resourceType: string, properties: Bag): Bag {
  const place = NAME_PLACES[resourceType];
  if (place === undefined) return properties;
  let out = properties;
  const block = asRecord(properties[place.block]);
  if (block?.['Name'] === '') {
    const { Name: _empty, ...rest } = block;
    out = { ...out, [place.block]: rest };
  }
  if (place.topLevel !== undefined && out[place.topLevel] === '') {
    out = { ...out };
    delete out[place.topLevel];
  }
  return out;
}
