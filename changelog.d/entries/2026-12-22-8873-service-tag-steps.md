- **Tag changes now deploy for five types whose Cloud Control updates are refused** (issue [#8873](https://github.com/go-to-k/cdkd/issues/8873)):
  `AWS::CertificateManager::AcmeEndpoint`, `AWS::Assurance::Environment` (generated domain prefix starting with a digit), `AWS::CleanRoomsML::ConfiguredModelAlgorithmAssociation`,
  `AWS::CredentialBroker::CredentialProvider` and `AWS::SCN::Dataset` (without primary keys). Cloud Control validates the model it reads back against the type's own
  schema, and that model fails here with no patch that corrects it, so a tag change failed with `Model validation failed` or `Schema violations found`.
  When the tags are the only change, cdkd sends the difference through the service's own tagging API in the stack's region and reads the
  result back; tags added outside the template stay. It re-sends no other property, so the credential provider's write-only secret is
  neither sent nor rotated. A rollback restores the tags the same way. Where Cloud Control refuses an update that changes
  another property too, no tag changes (four of the types can take one: see #8908 and #8934), and the error now says that tags can be changed on their own. For `AWS::SageMaker::App` the error says to remove the app
  and add it back. Four AWS SDK clients are new dependencies, loaded only when such a tag changes.
  Two re-send confirmations no longer wait about three minutes and warn when AWS already holds the change: ELB Proxy and ELBv2 attribute
  lists, which AWS reads back whole with their defaults, and tag lists such as an Auto Scaling group's, whose `aws:` tags have more than two members.
  Files: `src/provisioning/cloud-control/service-tags.ts` (shared with the Customer Profiles segment tags), `service-tag-types.ts`,
  `settled-lists.ts`, `update.ts`, `late-apply-settle.ts`. Integ: `cc-service-tags`.
