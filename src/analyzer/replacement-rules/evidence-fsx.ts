import { type ReplacementEvidence, nested, replace, update } from './evidence-rows.ts';

export const FSX_FILE_SYSTEM_EVIDENCE: ReadonlyArray<readonly [string, ReplacementEvidence]> = [
  ['AWS::FSx::FileSystem#LustreConfiguration.CopyTagsToBackups', replace('cfn-measured', 7083)],
  ['AWS::FSx::FileSystem#LustreConfiguration.DeploymentType', replace('cfn-measured', 7083)],
  ['AWS::FSx::FileSystem#LustreConfiguration.DriveCacheType', replace('cfn-measured', 7083)],
  ['AWS::FSx::FileSystem#LustreConfiguration.ExportPath', replace('cfn-measured', 7083)],
  ['AWS::FSx::FileSystem#LustreConfiguration.ImportPath', replace('cfn-measured', 7083)],
  ['AWS::FSx::FileSystem#LustreConfiguration.ImportedFileChunkSize', replace('cfn-measured', 7083)],
  [
    'AWS::FSx::FileSystem#LustreConfiguration.PerUnitStorageThroughput',
    update('cfn-measured', 7083),
  ],
  ['AWS::FSx::FileSystem#LustreConfiguration', nested('cfn-measured', 7083)],
  ['AWS::FSx::FileSystem#OpenZFSConfiguration.DeploymentType', replace('cfn-measured', 7083)],
  [
    'AWS::FSx::FileSystem#OpenZFSConfiguration.EndpointIpAddressRange',
    replace('cfn-measured', 7083),
  ],
  ['AWS::FSx::FileSystem#OpenZFSConfiguration.PreferredSubnetId', replace('cfn-measured', 7083)],
  [
    'AWS::FSx::FileSystem#OpenZFSConfiguration.RootVolumeConfiguration.CopyTagsToSnapshots',
    replace('cfn-measured', 7083),
  ],
  [
    'AWS::FSx::FileSystem#OpenZFSConfiguration.RootVolumeConfiguration.DataCompressionType',
    replace('cfn-measured', 7083),
  ],
  [
    'AWS::FSx::FileSystem#OpenZFSConfiguration.RootVolumeConfiguration.NfsExports',
    replace('cfn-measured', 7083),
  ],
  [
    'AWS::FSx::FileSystem#OpenZFSConfiguration.RootVolumeConfiguration.ReadOnly',
    replace('cfn-measured', 7083),
  ],
  [
    'AWS::FSx::FileSystem#OpenZFSConfiguration.RootVolumeConfiguration.RecordSizeKiB',
    replace('cfn-measured', 7083),
  ],
  [
    'AWS::FSx::FileSystem#OpenZFSConfiguration.RootVolumeConfiguration.UserAndGroupQuotas',
    replace('cfn-measured', 7083),
  ],
  ['AWS::FSx::FileSystem#OpenZFSConfiguration', nested('cfn-measured', 7083)],
  ['AWS::FSx::FileSystem#OntapConfiguration.DeploymentType', replace('cfn-measured', 7083)],
  ['AWS::FSx::FileSystem#OntapConfiguration.EndpointIpAddressRange', replace('cfn-measured', 7083)],
  ['AWS::FSx::FileSystem#OntapConfiguration.PreferredSubnetId', replace('cfn-measured', 7083)],
  ['AWS::FSx::FileSystem#OntapConfiguration', nested('cfn-measured', 7083)],
  ['AWS::FSx::FileSystem#WindowsConfiguration.ActiveDirectoryId', replace('cfn-measured', 7083)],
  ['AWS::FSx::FileSystem#WindowsConfiguration.CopyTagsToBackups', replace('cfn-measured', 7083)],
  ['AWS::FSx::FileSystem#WindowsConfiguration.DeploymentType', replace('cfn-measured', 7083)],
  ['AWS::FSx::FileSystem#WindowsConfiguration.PreferredSubnetId', replace('cfn-measured', 7083)],
  [
    'AWS::FSx::FileSystem#WindowsConfiguration.SelfManagedActiveDirectoryConfiguration.DomainName',
    replace('cfn-measured', 7083),
  ],
  [
    'AWS::FSx::FileSystem#WindowsConfiguration.SelfManagedActiveDirectoryConfiguration.FileSystemAdministratorsGroup',
    replace('cfn-measured', 7083),
  ],
  [
    'AWS::FSx::FileSystem#WindowsConfiguration.SelfManagedActiveDirectoryConfiguration.OrganizationalUnitDistinguishedName',
    replace('cfn-measured', 7083),
  ],
  ['AWS::FSx::FileSystem#WindowsConfiguration', nested('cfn-measured', 7083)],
];
