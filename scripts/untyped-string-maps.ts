/**
 * The members an SDK provider hands to an SDK field typed as a map of strings, whose registry
 * schema says only `object`. CloudFormation sends a number or boolean there as text, as it does in
 * a map the schema types. Any other untyped object keeps its types: an event pattern needs its
 * number. `tests/unit/provisioning/untyped-string-maps-9604.test.ts` holds the reviewed rest and
 * checks both against the SDK's own types.
 */
export const UNTYPED_STRING_MAPS: Readonly<Record<string, readonly string[]>> = {
  'AWS::ApiGatewayV2::Route': ['RequestModels'],
  'AWS::ApiGatewayV2::Stage': ['StageVariables', 'Tags'],
  'AWS::Glue::Connection': [
    'ConnectionInput.AthenaProperties',
    'ConnectionInput.AuthenticationConfiguration.CustomAuthenticationCredentials',
    'ConnectionInput.AuthenticationConfiguration.OAuth2Properties.TokenUrlParametersMap',
    'ConnectionInput.ConnectionProperties',
    'ConnectionInput.PythonProperties',
    'ConnectionInput.SparkProperties',
    'Tags',
  ],
  'AWS::Glue::Crawler': ['Tags'],
  'AWS::Glue::Database': ['DatabaseInput.Parameters'],
  'AWS::Glue::Job': ['DefaultArguments', 'NonOverridableArguments', 'Tags'],
  'AWS::Glue::Table': [
    'TableInput.Parameters',
    'TableInput.StorageDescriptor.Parameters',
    'TableInput.StorageDescriptor.SerdeInfo.Parameters',
    'TableInput.StorageDescriptor.SkewedInfo.SkewedColumnValueLocationMaps',
  ],
  'AWS::Glue::Trigger': ['Actions[].Arguments', 'Tags'],
  'AWS::Glue::Workflow': ['DefaultRunProperties', 'Tags'],
  // Cloud Control takes text there, which is what a CDK app sends.
  'AWS::RDS::DBClusterParameterGroup': ['Parameters'],
  'AWS::RDS::DBParameterGroup': ['Parameters'],
  // The provider writes each value into the definition's text.
  'AWS::StepFunctions::StateMachine': ['DefinitionSubstitutions'],
};
