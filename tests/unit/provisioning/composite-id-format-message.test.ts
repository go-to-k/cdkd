import { describe, it, expect } from 'vite-plus/test';
import {
  compositeIdFormatMessage,
  type CompositeIdFormat,
} from '../../../src/provisioning/composite-id.js';

describe('compositeIdFormatMessage (issue #1657)', () => {
  const TWO: CompositeIdFormat = {
    label: 'Glue Table',
    segments: ['databaseName', 'tableName'],
  };

  it('names the label, the expected shape and the received value', () => {
    const msg = compositeIdFormatMessage(TWO, 'MyTable', 'oops');
    expect(msg).toBe(
      'Invalid physicalId format for Glue Table MyTable: ' +
        'expected "<databaseName>|<tableName>", got "oops"'
    );
  });

  it('carries a second accepted form when the type has one', () => {
    const msg = compositeIdFormatMessage(
      {
        label: 'S3 Tables Table',
        segments: ['tableBucketARN', 'namespace', 'name'],
        alsoAccepts: 'a table ARN',
      },
      'MyTbl',
      'junk'
    );
    expect(msg).toContain(
      'expected "<tableBucketARN>|<namespace>|<name>" or a table ARN, got "junk"'
    );
  });

  it('renders every segment as a placeholder — a message must never name a token no packer emits', () => {
    const msg = compositeIdFormatMessage(
      { label: 'VPCGatewayAttachment', segments: ['internetGatewayId', 'vpcId'] },
      'MyAttachment',
      'bad'
    );
    expect(msg).toContain('expected "<internetGatewayId>|<vpcId>"');
  });

  it('under `skipping` says the AWS resource survives and names the remedy', () => {
    const msg = compositeIdFormatMessage(TWO, 'MyTable', 'oops', { skipping: true });
    expect(msg).toContain('expected "<databaseName>|<tableName>"');
    expect(msg).toContain('LEFT IN PLACE');
    expect(msg).toContain('no AWS call is issued');
    expect(msg).toContain('state.json');
    expect(msg).toContain(
      "drop the record with cdkd state orphan '<stack>' --stack-region '<region>' --resource " +
        "MyTable, which drops only this record"
    );
    expect(msg).toContain('never run it without --resource on a stack that is still deployed');
    expect(msg).toContain('removed from the template');
    expect(msg).toContain('REPLACEMENT or rollback delete');
    expect(msg).toContain('FAILS the resource');
    expect(msg).not.toContain('DROP the record');
    expect(msg).not.toContain('successful');
  });

  it('the default (throw) variant carries NO skip clause', () => {
    expect(compositeIdFormatMessage(TWO, 'MyTable', 'oops')).not.toContain('LEFT IN PLACE');
    expect(compositeIdFormatMessage(TWO, 'MyTable', 'oops', { skipping: false })).not.toContain(
      'LEFT IN PLACE'
    );
  });

  it('quotes the received value so a blank / whitespace id is visible rather than vanishing', () => {
    expect(compositeIdFormatMessage(TWO, 'MyTable', '')).toContain('got ""');
    expect(compositeIdFormatMessage(TWO, 'MyTable', '  ')).toContain('got "  "');
  });

  it('handles a single-segment shape without emitting a dangling separator', () => {
    const msg = compositeIdFormatMessage({ label: 'Thing', segments: ['onlyId'] }, 'T', 'x');
    expect(msg).toContain('expected "<onlyId>"');
    expect(msg).not.toContain('|');
  });
});
