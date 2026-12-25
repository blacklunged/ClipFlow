import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { RemoteSourceError } from '../../modules/sources/remote-source.js';

export interface ResolvedSourceAddress {
  readonly address: string;
  readonly family: 4 | 6;
}

export interface SourceDnsResolver {
  lookup(hostname: string): Promise<readonly ResolvedSourceAddress[]>;
}

export interface SourceNetworkPolicyPort {
  resolveAllowed(hostname: string): Promise<ResolvedSourceAddress>;
}

class SystemSourceDnsResolver implements SourceDnsResolver {
  async lookup(hostname: string): Promise<readonly ResolvedSourceAddress[]> {
    const values = await lookup(hostname, { all: true, verbatim: true });
    return values.map((value) => ({
      address: value.address,
      family: value.family === 6 ? 6 : 4,
    }));
  }
}

function stripIpv6Brackets(hostname: string): string {
  return hostname.startsWith('[') && hostname.endsWith(']')
    ? hostname.slice(1, -1)
    : hostname;
}

function parseIpv4(address: string): number | null {
  const parts = address.split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const octet = Number(part);
    if (octet > 255) return null;
    value = value * 256 + octet;
  }
  return value;
}

function parseIpv6(address: string): bigint | null {
  let value = address.toLowerCase();
  if (value.includes('%') || isIP(value) !== 6) return null;
  const ipv4Tail = value.match(/(\d+\.\d+\.\d+\.\d+)$/)?.[1];
  if (ipv4Tail) {
    const ipv4 = parseIpv4(ipv4Tail);
    if (ipv4 === null) return null;
    const high = Math.floor(ipv4 / 65536).toString(16);
    const low = (ipv4 % 65536).toString(16);
    value = `${value.slice(0, -ipv4Tail.length)}${high}:${low}`;
  }
  const halves = value.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves[1] ? halves[1].split(':') : [];
  if (halves.length === 1 && left.length !== 8) return null;
  if (halves.length === 2 && left.length + right.length >= 8) return null;
  const groups = [
    ...left,
    ...Array.from({ length: 8 - left.length - right.length }, () => '0'),
    ...right,
  ];
  if (groups.length !== 8) return null;
  let result = 0n;
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
    result = (result << 16n) | BigInt(`0x${group}`);
  }
  return result;
}

function prefixValue(prefix: string): bigint {
  const parsed = parseIpv6(prefix);
  if (parsed === null) throw new Error('invalid IPv6 policy prefix');
  return parsed;
}

function inIpv4Prefix(value: number, prefix: string, bits: number): boolean {
  const parsed = parseIpv4(prefix);
  if (parsed === null) throw new Error('invalid IPv4 policy prefix');
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return (value & mask) >>> 0 === (parsed & mask) >>> 0;
}

function inIpv6Prefix(value: bigint, prefix: bigint, bits: number): boolean {
  const mask =
    bits === 0 ? 0n : ((1n << BigInt(bits)) - 1n) << BigInt(128 - bits);
  return (value & mask) === (prefix & mask);
}

const blockedIpv4: ReadonlyArray<readonly [string, number]> = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
];

const blockedIpv6: readonly (readonly [string, number])[] = [
  ['::ffff:0:0', 96],
  ['::', 96],
  ['64:ff9b::', 96],
  ['64:ff9b:1::', 48],
  ['100::', 64],
  ['2001:0000::', 23],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['3fff::', 20],
  ['fc00::', 7],
  ['fe80::', 10],
  ['fec0::', 10],
  ['ff00::', 8],
];

const parsedBlockedIpv6 = blockedIpv6.map(
  ([prefix, bits]) => [prefixValue(prefix), bits] as const,
);
const globalIpv6Prefix = prefixValue('2000::');

export function isBlockedSourceAddress(address: string): boolean {
  const normalized = stripIpv6Brackets(address).trim();
  const family = isIP(normalized);
  if (family === 4) {
    const value = parseIpv4(normalized);
    return (
      value === null ||
      blockedIpv4.some(([prefix, bits]) => inIpv4Prefix(value, prefix, bits))
    );
  }
  if (family !== 6) return true;
  const value = parseIpv6(normalized);
  if (value === null) return true;
  if (!inIpv6Prefix(value, globalIpv6Prefix, 3)) return true;
  return parsedBlockedIpv6.some(([prefix, bits]) =>
    inIpv6Prefix(value, prefix, bits),
  );
}

export class SourceNetworkPolicy implements SourceNetworkPolicyPort {
  constructor(
    private readonly resolver: SourceDnsResolver = new SystemSourceDnsResolver(),
  ) {}

  async resolveAllowed(hostname: string): Promise<ResolvedSourceAddress> {
    const literal = stripIpv6Brackets(hostname);
    const literalFamily = isIP(literal);
    let addresses: readonly ResolvedSourceAddress[];
    if (literalFamily === 4 || literalFamily === 6) {
      addresses = [{ address: literal, family: literalFamily === 6 ? 6 : 4 }];
    } else {
      try {
        addresses = await this.resolver.lookup(literal);
      } catch {
        throw new RemoteSourceError('SOURCE_DNS_FAILED');
      }
    }
    if (addresses.length === 0)
      throw new RemoteSourceError('SOURCE_DNS_FAILED');
    if (addresses.some((value) => isBlockedSourceAddress(value.address)))
      throw new RemoteSourceError('SOURCE_HOST_BLOCKED');
    const address = addresses[0];
    if (!address) throw new RemoteSourceError('SOURCE_DNS_FAILED');
    return { address: address.address, family: address.family };
  }
}
