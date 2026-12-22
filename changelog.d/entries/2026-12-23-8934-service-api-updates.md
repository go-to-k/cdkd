- **An `AWS::CertificateManager::AcmeEndpoint` that limits no key algorithms, an `AWS::CredentialBroker::CredentialProvider` and an `AWS::SCN::Dataset` without primary keys can now be updated** (issue [#8934](https://github.com/go-to-k/cdkd/issues/8934)):
  Cloud Control refuses every update of these over its own read model, so cdkd could change only their tags, and the way out was a replacement. After that
  refusal, which applies nothing, cdkd now sends the changed properties through the service (`UpdateAcmeEndpoint`, `UpdateCredentialProvider`,
  `UpdateDataLakeDataset`), then the tag difference, and reads the result back; a rollback goes the same way. This covers an endpoint's `Contact` and
  `CertificateAuthority`, a provider's `Name` and `ProviderConfigurationInput`, and a dataset's `Description`. The write-only `ProviderConfigurationInput` goes
  with every update of a provider but a pure tag change, as cdkd and CloudFormation do for other write-only properties, so a key rotated behind an unchanged
  secret reference reaches AWS with a rename. A masked or unresolved value is refused before any update call. As with CloudFormation, AWS keeps a `Contact`, an
  `AllowedKeyAlgorithms` or an `AllowedGrantTypes` that the template drops, and removing a dataset's `Description` fails: cdkd now says so at plan time, and warns when AWS keeps a dropped `AllowedGrantTypes`.
  Files: `src/provisioning/cloud-control/service-api-update.ts`, `service-api-update-types.ts`, `service-tag-types.ts`, `late-apply-settle.ts`,
  `src/provisioning/cc-top-level-removals-batch-14.ts`, `cc-top-level-removals-batch-14b.ts`. Tests: `tests/unit/provisioning/service-api-updates-8934.test.ts`; integ `cc-service-tags`.
