- **`AWS::LakeFormation::DataLakeSettings` can now be deployed without `MutationType: REPLACE`** (issue [#8998](https://github.com/go-to-k/cdkd/issues/8998)):
  CDK leaves `MutationType` out, which means APPEND, and Cloud Control accepts only REPLACE, so every such deploy failed
  after about two minutes of retries. cdkd now calls the Lake Formation API itself: it reads the Region's settings, adds
  what the template declares, writes them back and reads again. `MutationType: REPLACE` still goes through Cloud Control.
  - Lists match CloudFormation: entries are only added, and one the template drops stays, now with a warning. A failed
    deploy takes back only what it added, and does not restore an administrator somebody removed.
  - **Destroy differs from CloudFormation on purpose**: it removes only the entries this resource added. CloudFormation
    also removes a declared administrator that was there before the stack. cdkd keeps it and warns.
  - `cdkd drift` compares only the entries the template declares, `cdkd import` takes the account id, and `cdkd export`
    imports the resource as CloudFormation requires.
  - A resource an older cdkd imported moves to the new provider at the next deploy that changes it, unless
    `--pin-cc-api` names it. Destroying one no
    longer empties the Region's settings, as the Cloud Control delete did.
  - `--recreate-via-cc-api` refuses such a resource, because Cloud Control could not create it again.
  - Permissions: `lakeformation:GetDataLakeSettings`, `lakeformation:PutDataLakeSettings`.
  - Files: `src/provisioning/providers/lakeformation-data-lake-settings-provider.ts`,
    `src/provisioning/property-coverage.ts`. Details: `docs/cloudformation-compatibility.md`.
