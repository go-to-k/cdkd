- **Deleting a resource now names what the service created for it and left
  in AWS.** Deleting an `AWS::Logs::Integration` (OpenSearch) leaves the
  OpenSearch Serverless collection CloudWatch Logs made for it, billing OCU
  hours, with its four policies and data source; a SageMaker domain leaves
  its home EFS file system and two NFS security groups; a Synthetics canary
  leaves its earlier code layer versions. CloudFormation leaves them too, and
  cdkd still does not delete them, but destroy, template removal,
  replacement and rollback used to report the delete with no word about
  them. cdkd now reads what identifies them before the delete and, after it
  succeeds, warns naming each with the command that deletes it
  (`cloud-control/delete-companions.ts`). Only these types' deletes make the
  extra read. `scripts/cc-delete-companion-population.ts` lists the types
  still to measure (#8232).
