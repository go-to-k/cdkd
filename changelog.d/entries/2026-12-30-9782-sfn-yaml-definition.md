- **A state machine whose definition file is YAML can be deployed**
  (issue [#9782](https://github.com/go-to-k/cdkd/issues/9782)). CloudFormation
  accepts a JSON or YAML object in `DefinitionS3Location` (CDK's
  `DefinitionBody.fromFile('workflow.asl.yaml')`), but Step Functions takes JSON
  only, and cdkd sent the YAML text as it was: every create and update failed with
  `InvalidDefinition`. cdkd now converts it after applying
  `DefinitionSubstitutions`, with the values CloudFormation gives (`yes` is `true`,
  a date stays text, an alias is not expanded). A JSON file is still sent
  unchanged. cdkd warns, with the line, about an alias and about JSON with a
  comment or a missing comma, where CloudFormation silently drops members. It
  refuses a file it cannot read, and a secret substitution whose value YAML would
  change (an unquoted `${Password}` that starts with `*`), which CloudFormation
  deploys with a wrong value. New
  `src/provisioning/providers/stepfunctions/yaml-definition.ts`; fixture
  `stepfunctions-s3-definition`.
