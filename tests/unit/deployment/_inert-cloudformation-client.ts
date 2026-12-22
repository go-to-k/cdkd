/**
 * Reading cloudFormation throws: a real client without credentials calls IMDS. Import dynamically,
 * as vi.mock is hoisted.
 */

type AwsClientsModule = typeof import('../../../src/utils/aws-clients.js');

export async function withInertCloudFormationClient(
  importOriginal: <T = AwsClientsModule>() => Promise<T>
): Promise<AwsClientsModule> {
  const actual = await importOriginal<AwsClientsModule>();
  return {
    ...actual,
    getAwsClients: (...args) =>
      new Proxy(actual.getAwsClients(...args), {
        get: (target, key) => {
          if (key === 'cloudFormation') {
            throw new Error('test stub: no real AWS client (cloudFormation)');
          }
          return Reflect.get(target, key) as unknown;
        },
      }),
  };
}
