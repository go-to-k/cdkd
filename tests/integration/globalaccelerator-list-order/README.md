# globalaccelerator-list-order

AWS answers the `PortOverrides` of an `AWS::GlobalAccelerator::EndpointGroup` in an order of its own, and the
CloudFormation schema does not say so ([#9857](https://github.com/go-to-k/cdkd/issues/9857)).

`verify.sh` adds three overrides to a deployed endpoint group and checks that AWS really answers them in another
order. It then checks that the record carries no "not shown yet" mark, that `cdkd drift` is clean, that an unchanged
deploy sends nothing, and that `cdkd drift --revert` puts back a port changed by hand without replacing the group.

The group has two endpoints, but the order of `EndpointConfigurations` is covered by the unit test
`tests/unit/provisioning/global-accelerator-list-order-9857.test.ts` only.

Run it with `/run-integ globalaccelerator-list-order` (about 8 minutes; disabling the accelerator takes most of it).
