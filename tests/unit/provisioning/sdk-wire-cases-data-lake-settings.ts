import {
  ACCOUNT,
  createOnlyOf,
  setOutputOverrides,
  type Bag,
  type Throw,
  type TypeCase,
} from './sdk-wire-harness.js';
import { LakeFormationDataLakeSettingsProvider } from '../../../src/provisioning/providers/lakeformation-data-lake-settings-provider.js';

const TYPE = 'AWS::LakeFormation::DataLakeSettings';
const principal = (name: string) => ({
  DataLakePrincipalIdentifier: `arn:aws:iam::${ACCOUNT}:role/${name}`,
});

function provider(): LakeFormationDataLakeSettingsProvider {
  const made = new LakeFormationDataLakeSettingsProvider();
  made.writeLoop.sleep = async () => {};
  return made;
}

const ENTRY_MEMBERS = [
  ...['Admins', 'ReadOnlyAdmins', 'ExternalDataFilteringAllowList'].map(
    (key) => `${key}.0.DataLakePrincipalIdentifier`
  ),
  ...['CreateDatabaseDefaultPermissions', 'CreateTableDefaultPermissions'].flatMap((key) => [
    `${key}.0.Permissions`,
    `${key}.0.Principal`,
    `${key}.0.Principal.DataLakePrincipalIdentifier`,
  ]),
];
const KEPT =
  'MutationType APPEND never takes a value out: CloudFormation keeps a removed one too (measured, go-to-k/cdkd#8998)';
const KEPT_PATHS = [
  'Admins',
  'Admins.0',
  'AllowExternalDataFiltering',
  'AllowFullTableExternalDataAccess',
  'AuthorizedSessionTagValueList',
  'AuthorizedSessionTagValueList.0',
  'CreateDatabaseDefaultPermissions',
  'CreateDatabaseDefaultPermissions.0',
  'CreateTableDefaultPermissions',
  'CreateTableDefaultPermissions.0',
  'ExternalDataFilteringAllowList',
  'ExternalDataFilteringAllowList.0',
  'Parameters',
  'Parameters.SET_CONTEXT',
  'ReadOnlyAdmins',
  'ReadOnlyAdmins.0',
  'TrustedResourceOwners',
  'TrustedResourceOwners.0',
];
const MODE = 'it picks the route and is no member of PutDataLakeSettings; APPEND is the default';
const INCOMPLETE_ENTRY: Throw = {
  why: 'an entry without its schema-required member is refused before any call, not dropped from the list',
  says: /does not have the shape it needs/,
};

/** The live settings hold the previous bag, then whatever the last put sent. */
function arm(_id: string, previous: Bag): void {
  const { Admins, MutationType: _mode, ...rest } = structuredClone(previous);
  let live: Record<string, unknown> = {
    ...rest,
    DataLakeAdmins: Array.isArray(Admins) ? Admins : [],
  };
  setOutputOverrides({
    GetDataLakeSettingsCommand: () => ({ DataLakeSettings: structuredClone(live) }),
    PutDataLakeSettingsCommand: (input) => {
      live = structuredClone(input['DataLakeSettings']) as Record<string, unknown>;
      return {};
    },
  });
}

export const CASES_DATA_LAKE_SETTINGS: TypeCase[] = [
  {
    resourceType: TYPE,
    provider,
    physicalId: `${ACCOUNT}|main`,
    createOnly: createOnlyOf(TYPE),
    arm,
    exempt: {},
    targets: [],
    bags: [
      {
        name: 'every declared property',
        expectedSilent: {
          ...Object.fromEntries(KEPT_PATHS.map((path) => [`update-remove:${path}`, KEPT])),
          ...Object.fromEntries(
            ['create', 'create-vary', 'update-add', 'update-remove', 'update-vary'].map(
              (direction) => [`${direction}:MutationType`, MODE]
            )
          ),
        },
        expectedRemovalThrows: Object.fromEntries(
          ['create', 'update-add', 'update-remove'].flatMap((direction) =>
            ENTRY_MEMBERS.map((path) => [`${direction}:${path}`, INCOMPLETE_ENTRY])
          )
        ),
        bag: {
          MutationType: 'APPEND',
          Admins: [principal('admin')],
          ReadOnlyAdmins: [principal('reader')],
          ExternalDataFilteringAllowList: [{ DataLakePrincipalIdentifier: '444455556666' }],
          AuthorizedSessionTagValueList: ['tag'],
          TrustedResourceOwners: ['444455556666'],
          CreateDatabaseDefaultPermissions: [
            {
              Principal: { DataLakePrincipalIdentifier: 'IAM_ALLOWED_PRINCIPALS' },
              Permissions: ['ALL'],
            },
          ],
          CreateTableDefaultPermissions: [
            {
              Principal: { DataLakePrincipalIdentifier: 'IAM_ALLOWED_PRINCIPALS' },
              Permissions: ['ALL'],
            },
          ],
          Parameters: { SET_CONTEXT: 'TRUE' },
          AllowExternalDataFiltering: true,
          AllowFullTableExternalDataAccess: true,
        },
      },
    ],
  },
];
