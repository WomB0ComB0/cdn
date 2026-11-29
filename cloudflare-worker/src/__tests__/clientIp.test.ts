import { describe, expect, test } from 'bun:test';
import { rateLimitClientIp } from '../domain/clientIp.js';

// Documentation ranges only (RFC 5737 for IPv4, RFC 3849 for IPv6).

describe('rateLimitClientIp', () => {
  test('keeps IPv4 addresses as they are (trimmed)', () => {
    expect(rateLimitClientIp('203.0.113.7')).toBe('203.0.113.7');
    expect(rateLimitClientIp('  198.51.100.2 ')).toBe('198.51.100.2');
  });

  test('keys every address in one IPv6 /64 to the same bucket, whatever the spelling', () => {
    const sameSubnet = [
      '2001:db8:abcd:12::1',
      '2001:db8:abcd:12:1:2:3:4',
      '2001:DB8:ABCD:12:FFFF:FFFF:FFFF:FFFF',
      '2001:0db8:abcd:0012:0000:0000:0000:0001',
      '2001:db8:abcd:12::',
      '2001:db8:abcd:12:0:0:0:0',
      ' 2001:db8:abcd:12::dead:beef ',
      '[2001:db8:abcd:12::1]',
      '[2001:db8:abcd:12::1]:443',
      '2001:db8:abcd:12::1%eth0',
    ];
    for (const ip of sameSubnet) {
      expect(rateLimitClientIp(ip), ip).toBe('2001:db8:abcd:12::/64');
    }
  });

  test('keeps different /64 prefixes apart', () => {
    expect(rateLimitClientIp('2001:db8:abcd:13::1')).toBe('2001:db8:abcd:13::/64');
    expect(rateLimitClientIp('2001:db8:abcd:12::1')).not.toBe(
      rateLimitClientIp('2001:db8:abcd:13::1')
    );
  });

  test('expands :: wherever it sits, including inside the prefix', () => {
    expect(rateLimitClientIp('2001:db8::1')).toBe('2001:db8:0:0::/64');
    expect(rateLimitClientIp('2001:db8::1:0:0:1')).toBe('2001:db8:0:0::/64');
    expect(rateLimitClientIp('2001:db8::5:0:0:0:1')).toBe('2001:db8:0:5::/64');
    expect(rateLimitClientIp('::1')).toBe('0:0:0:0::/64');
    expect(rateLimitClientIp('::')).toBe('0:0:0:0::/64');
    expect(rateLimitClientIp('fe80::1%25eth0')).toBe('fe80:0:0:0::/64');
    expect(rateLimitClientIp('1:2:3:4:5:6:7::')).toBe('1:2:3:4::/64');
    expect(rateLimitClientIp('1:2:3:4:5:6:7:8')).toBe('1:2:3:4::/64');
  });

  test('keys IPv4-mapped IPv6 as the plain IPv4 client, in dotted or hex form', () => {
    expect(rateLimitClientIp('::ffff:192.0.2.1')).toBe('192.0.2.1');
    expect(rateLimitClientIp('::FFFF:192.0.2.1')).toBe('192.0.2.1');
    expect(rateLimitClientIp('::ffff:c000:201')).toBe('192.0.2.1');
    expect(rateLimitClientIp('::ffff:c000:0201')).toBe('192.0.2.1');
    expect(rateLimitClientIp('0:0:0:0:0:ffff:192.0.2.1')).toBe('192.0.2.1');
    expect(rateLimitClientIp('0000:0000:0000:0000:0000:ffff:cb00:7107')).toBe('203.0.113.7');
    expect(rateLimitClientIp('[::ffff:203.0.113.7]')).toBe('203.0.113.7');
    expect(rateLimitClientIp('::ffff:0.0.0.0')).toBe('0.0.0.0');
    expect(rateLimitClientIp('::ffff:255.255.255.255')).toBe('255.255.255.255');
  });

  test('treats other IPv4-embedding forms as ordinary IPv6', () => {
    // NAT64 well-known prefix and the deprecated IPv4-compatible form are not IPv4-mapped.
    expect(rateLimitClientIp('64:ff9b::192.0.2.1')).toBe('64:ff9b:0:0::/64');
    expect(rateLimitClientIp('::192.0.2.1')).toBe('0:0:0:0::/64');
    expect(rateLimitClientIp('::1:ffff:192.0.2.1')).toBe('0:0:0:0::/64');
  });

  test('falls back to the trimmed raw value, capped at 64 characters, when it does not parse', () => {
    const invalid = [
      '2001:db8::1::2',
      '2001:db8:::1',
      ':2001:db8::1',
      '2001:db8::1:',
      '1:2:3:4:5:6:7:8:9',
      '1:2:3:4:5:6:7',
      '1::2:3:4:5:6:7:8',
      '12345::1',
      'gggg::1',
      '::ffff:256.0.0.1',
      '::ffff:1.2.3',
      '::ffff:1.2.3.4.5',
      '1.2.3.4::',
      '[2001:db8::1',
      'not-an-ip',
      'unknown',
    ];
    for (const raw of invalid) {
      expect(rateLimitClientIp(raw), raw).toBe(raw);
    }
    expect(rateLimitClientIp(` ${'a:'.repeat(50)} `)).toBe('a:'.repeat(50).slice(0, 64));
    expect(rateLimitClientIp('9'.repeat(100))).toHaveLength(64);
  });
});
