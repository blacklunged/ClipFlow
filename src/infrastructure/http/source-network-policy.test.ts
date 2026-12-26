import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  isBlockedSourceAddress,
  SourceNetworkPolicy,
} from './source-network-policy.js';

describe('source network policy', () => {
  it('blocks private, loopback, metadata, CGNAT, multicast and documentation ranges', () => {
    const blocked = [
      '0.0.0.0',
      '10.20.30.40',
      '100.64.0.1',
      '127.0.0.1',
      '169.254.169.254',
      '172.31.255.255',
      '192.168.1.1',
      '192.0.2.1',
      '198.18.0.1',
      '203.0.113.5',
      '224.0.0.1',
      '255.255.255.255',
      '::',
      '::1',
      '::ffff:127.0.0.1',
      'fc00::1',
      'fd12::1',
      'fe80::1',
      'ff02::1',
      '2001:db8::1',
      '2002::1',
      '3fff::1',
    ];
    for (const address of blocked)
      assert.equal(isBlockedSourceAddress(address), true, address);
  });

  it('allows public IPv4 and IPv6 addresses', () => {
    for (const address of ['93.184.216.34', '1.1.1.1', '2606:4700:4700::1111'])
      assert.equal(isBlockedSourceAddress(address), false, address);
  });

  it('rejects a host when any resolved answer is private', async () => {
    const policy = new SourceNetworkPolicy({
      lookup: async () => [
        { address: '93.184.216.34', family: 4 },
        { address: '127.0.0.1', family: 4 },
      ],
    });
    await assert.rejects(
      () => policy.resolveAllowed('mixed.example'),
      (error: unknown) =>
        error instanceof Error && error.message === 'SOURCE_HOST_BLOCKED',
    );
  });

  it('returns one pinned public address for the connection layer', async () => {
    let lookups = 0;
    const policy = new SourceNetworkPolicy({
      lookup: async () => {
        lookups += 1;
        return [{ address: '93.184.216.34', family: 4 }];
      },
    });
    assert.deepEqual(await policy.resolveAllowed('public.example'), {
      address: '93.184.216.34',
      family: 4,
    });
    assert.equal(lookups, 1);
  });
});
