import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vite-plus/test';
import { CLOUD_CONTROL_SLOTS } from '../../../scripts/parent-slot-classification.js';
import {
  deletesFirstOnCollision,
  replacesDeleteFirst,
} from '../../../src/deployment/delete-first-replacement-types.js';

const strategies = (
  JSON.parse(
    readFileSync(
      join(import.meta.dirname, '../../fixtures/cfn-registry-replacement-strategies.json'),
      'utf8'
    )
  ) as { types: Record<string, string | null> }
).types;

describe('delete-first replacement types (go-to-k/cdkd#9704)', () => {
  const TAKES_OVER = [
    'AWS::EC2::SubnetNetworkAclAssociation',
    'AWS::EC2::VPCDHCPOptionsAssociation',
  ];
  it('follows the replacementStrategy of every registry type', () => {
    const stated = Object.keys(strategies).filter(
      (t) => strategies[t] === 'delete_then_create' && !TAKES_OVER.includes(t)
    );
    expect(stated.length).toBeGreaterThan(80);
    expect(Object.keys(strategies).filter((t) => deletesFirstOnCollision(t, t))).toEqual(stated);
  });

  it('never across a Type change', () => {
    expect(deletesFirstOnCollision('AWS::EC2::VPC', 'AWS::EC2::SubnetCidrReservation')).toBe(false);
  });

  // A cluster holds two CAs, so its create-first can succeed.
  const COEXISTS = ['AWS::EKS::CertificateAuthority'];
  it('a type measured to refuse a second copy goes delete-first without trying', () => {
    const refusing = Object.entries(CLOUD_CONTROL_SLOTS)
      .filter(([type, [verdict]]) => verdict === 'refuses' && deletesFirstOnCollision(type, type))
      .map(([type]) => type);
    expect(refusing.length).toBeGreaterThan(5);
    expect(refusing.filter((t) => !replacesDeleteFirst(t, t))).toEqual(COEXISTS);
  });
});
