# Migrating a stack with more than 100 resources

`cdkd import --migrate-from-cloudformation` must adopt every resource of the
CloudFormation stack it deletes (#10025). CloudFormation's
`DescribeStackResources` answers with the first 100 only.

- Stack `CdkdImportMigrateOver100ResourcesExample`: 130 SSM parameters whose
  names CloudFormation generates. Half of them refer to another one.

`verify.sh` deploys the stack with `cdk deploy` and migrates it. It requires
state to hold all 130 parameters under CloudFormation's names, the
CloudFormation stack to be gone, and `cdkd diff` and `cdkd drift` to be clean.
It then destroys the stack and checks that no parameter is left.
