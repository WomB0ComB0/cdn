/** Longest raw value kept when the input is not an IPv6 address (IPv4 or unparseable). */
const MAX_RAW_LENGTH = 64;
const IPV6_GROUPS = 8;
const HEXTET = /^[0-9a-f]{1,4}$/;
const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

/**
 * The rate-limit bucket for a client IP address.
 *
 * - IPv4 addresses are used as they are.
 * - IPv6 addresses share one bucket per /64 prefix. An IPv6 client normally holds a whole /64
 *   (one subnet per home or server) and can pick a new address inside it for every request, so a
 *   per-address key would hand it a fresh bucket each time. The key is the first four groups in
 *   lowercase hex without leading zeros, followed by `::/64` (for example `2001:db8:0:1::/64`),
 *   so every spelling of the same prefix (compressed, expanded, upper case, zone ID, brackets)
 *   lands in the same bucket.
 * - IPv4-mapped IPv6 (`::ffff:192.0.2.1`, also written `::ffff:c000:201`) is an IPv4 client and
 *   keys as the plain IPv4 address.
 * - Anything else is returned trimmed and cut to 64 characters, as before.
 */
export function rateLimitClientIp(raw: string): string {
  const value = raw.trim();
  if (!value.includes(':')) return value.slice(0, MAX_RAW_LENGTH);

  const groups = parseIpv6(value);
  if (!groups) return value.slice(0, MAX_RAW_LENGTH);

  if (isIpv4Mapped(groups)) {
    const high = groups[6]!;
    const low = groups[7]!;
    return `${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`;
  }

  const prefix = groups.slice(0, 4).map((group) => group.toString(16));
  return `${prefix.join(':')}::/64`;
}

/** `::ffff:0:0/96`: 80 zero bits, then 16 one bits, then the IPv4 address. */
function isIpv4Mapped(groups: readonly number[]): boolean {
  return groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff;
}

/**
 * Parse an IPv6 address into its eight 16-bit groups, or return null if it is not one. Accepts
 * `::` compression, a trailing dotted IPv4 part (`::ffff:192.0.2.1`), surrounding brackets with
 * an optional port (`[2001:db8::1]:443`) and a zone ID (`fe80::1%eth0`).
 */
function parseIpv6(input: string): number[] | null {
  const text = hexOnly(stripZone(stripBrackets(input.toLowerCase())));
  if (text === null) return null;

  const halves = text.split('::');
  if (halves.length > 2) return null;
  const compressed = halves.length === 2;

  const head = splitGroups(halves[0]!);
  const tail = compressed ? splitGroups(halves[1]!) : [];
  if (!head || !tail) return null;

  const present = head.length + tail.length;
  // `::` stands for one or more zero groups; without it all eight groups must be written out.
  if (compressed ? present > IPV6_GROUPS - 1 : present !== IPV6_GROUPS) return null;

  const zeros = new Array<string>(IPV6_GROUPS - present).fill('0');
  return [...head, ...zeros, ...tail].map((group) => Number.parseInt(group, 16));
}

/** `[2001:db8::1]` or `[2001:db8::1]:443` -> `2001:db8::1`; anything else unchanged. */
function stripBrackets(text: string): string {
  const bracketed = /^\[([^\]]+)\](?::\d{1,5})?$/.exec(text);
  return bracketed ? bracketed[1]! : text;
}

/** `fe80::1%eth0` -> `fe80::1`. */
function stripZone(text: string): string {
  const zone = text.indexOf('%');
  return zone === -1 ? text : text.slice(0, zone);
}

/**
 * Rewrite a trailing dotted IPv4 part as two hex groups (`::ffff:192.0.2.1` ->
 * `::ffff:c000:201`). Returns the text unchanged when it has no dots, or null when the dotted
 * part is not a valid IPv4 address in the last position.
 */
function hexOnly(text: string): string | null {
  if (!text.includes('.')) return text;
  const lastColon = text.lastIndexOf(':');
  const match = IPV4.exec(text.slice(lastColon + 1));
  if (!match) return null;
  const octets = match.slice(1).map(Number);
  if (octets.some((octet) => octet > 255)) return null;
  const [a, b, c, d] = octets as [number, number, number, number];
  const high = ((a << 8) | b).toString(16);
  const low = ((c << 8) | d).toString(16);
  return `${text.slice(0, lastColon + 1)}${high}:${low}`;
}

/** Split one side of `::` into hex groups; an empty side has none, a bad group fails. */
function splitGroups(side: string): string[] | null {
  if (side === '') return [];
  const groups = side.split(':');
  return groups.every((group) => HEXTET.test(group)) ? groups : null;
}
