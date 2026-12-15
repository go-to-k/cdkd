/**
 * Refused Cloud Control removals outside the measurement scope (#8310).
 * Each needs a prerequisite unavailable in the test environment. These are
 * neither CloudFormation verdicts nor entries in the pending baseline.
 */
export const CC_WRITE_ONLY_REMOVAL_EXCLUSIONS: Readonly<Record<string, string>> = {
  'AWS::CertificateManager::Certificate.ValidationMethod':
    'An issued test certificate requires a domain approved for validation.',
  'AWS::DynamoDB::GlobalTable.GlobalTableSourceArn':
    'Joining a multi-account global table requires another account for the source table.',
  'AWS::EC2::ClientVpnEndpoint.DevicePostureOptions':
    'KMS denied endpoint creation for the test principal, including from the AWS CLI. Changing account permissions is outside this test.',
  'AWS::EC2::Subnet.EnableLniAtDeviceIndex':
    'A local network interface requires a subnet on an Outposts server.',
  'AWS::EC2::Volume.OutpostArn':
    'Creating an EBS volume on an Outpost requires an Outpost.',
  'AWS::Glue::Catalog.CatalogProperties':
    'Glue rejected the native catalog from the L2 construct. The test environment has no Lake Formation and Redshift setup for a federated catalog.',
  'AWS::Glue::Catalog.OverwriteChildResourcePermissionsWithDefault':
    'Glue rejected the native catalog from the L2 construct. The test environment has no Lake Formation and Redshift setup for a federated catalog.',
  'AWS::ServiceCatalog::PortfolioShare.AcceptLanguage':
    'Sharing the portfolio requires a recipient in a second account.',
};
