import dns from "dns";
import net from "net";

function isPrivateOrReservedIpv4(ip: string): boolean {
  const parts = ip.split(".").map((p) => Number(p));
  if (
    parts.length !== 4 ||
    parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)
  ) {
    return true;
  }
  const [a, b] = parts;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local / cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 0 && parts[2] === 0) return true; // 192.0.0.0/24
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 (benchmarking)
  if (a >= 224) return true; // 224.0.0.0/4 multicast & 240.0.0.0/4 reserved
  return false;
}

function expandIpv6(ip: string): number[] | null {
  const withoutZone = ip.split("%")[0].toLowerCase();
  const halves = withoutZone.split("::");
  if (halves.length > 2) return null;

  const parseGroups = (part: string): number[] | null => {
    if (!part) return [];
    const tokens = part.split(":");
    const groups: number[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if (tok.includes(".")) {
        if (i !== tokens.length - 1) return null;
        const v4 = tok.split(".").map((n) => Number(n));
        if (
          v4.length !== 4 ||
          v4.some((n) => !Number.isInteger(n) || n < 0 || n > 255)
        ) {
          return null;
        }
        groups.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(tok)) return null;
        groups.push(parseInt(tok, 16));
      }
    }
    return groups;
  };

  const left = parseGroups(halves[0]);
  if (!left) return null;
  if (halves.length === 1) {
    return left.length === 8 ? left : null;
  }
  const right = parseGroups(halves[1]);
  if (!right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array(missing).fill(0), ...right];
}

export function isSafeIp(ip: string): boolean {
  const cleanIp = ip.replace(/^\[|\]$/g, "").split("%")[0].trim();
  if (net.isIPv4(cleanIp)) {
    return !isPrivateOrReservedIpv4(cleanIp);
  }
  if (net.isIPv6(cleanIp)) {
    const groups = expandIpv6(cleanIp);
    if (!groups) return false;

    const allZeroExceptLast = groups.slice(0, 7).every((g) => g === 0);
    // Unspecified (::) and loopback (::1)
    if (allZeroExceptLast && (groups[7] === 0 || groups[7] === 1)) return false;

    // IPv4-mapped IPv6 (::ffff:0:0/96) and IPv4-compatible (::/96)
    const isV4Mapped =
      groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff;
    if (isV4Mapped || groups.slice(0, 6).every((g) => g === 0)) {
      const v4 = `${groups[6] >> 8}.${groups[6] & 0xff}.${groups[7] >> 8}.${groups[7] & 0xff}`;
      return !isPrivateOrReservedIpv4(v4);
    }

    // fc00::/7 (Unique local address)
    if ((groups[0] & 0xfe00) === 0xfc00) return false;
    // fe80::/10 (Link-local)
    if ((groups[0] & 0xffc0) === 0xfe80) return false;
    // ff00::/8 (Multicast)
    if ((groups[0] & 0xff00) === 0xff00) return false;
    // 100::/64 (Discard-Only)
    if (
      groups[0] === 0x0100 &&
      groups[1] === 0 &&
      groups[2] === 0 &&
      groups[3] === 0
    ) {
      return false;
    }

    return true;
  }
  return false;
}

export async function isSafeUrl(url: URL): Promise<boolean> {
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return false;
  }
  const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!hostname) return false;

  // Reject local and private hostnames
  if (
    hostname === "localhost" ||
    hostname === "0.0.0.0" ||
    hostname.endsWith(".local") ||
    hostname.endsWith(".internal") ||
    hostname.endsWith(".lan") ||
    hostname.endsWith(".localhost")
  ) {
    return false;
  }

  if (net.isIP(hostname)) {
    return isSafeIp(hostname);
  }

  try {
    const records = await dns.promises.lookup(hostname, { all: true });
    if (!records || records.length === 0) return false;
    return records.every((record) => isSafeIp(record.address));
  } catch {
    return false;
  }
}

export async function safeFetch(
  urlStr: string,
  options: RequestInit & { timeoutMs?: number; maxRedirects?: number } = {},
): Promise<Response> {
  const { timeoutMs = 10000, maxRedirects = 5, ...fetchOpts } = options;
  let currentUrl = urlStr;

  for (let i = 0; i <= maxRedirects; i++) {
    const parsed = new URL(currentUrl);
    if (!(await isSafeUrl(parsed))) {
      throw new Error(`Blocked unsafe or restricted URL: ${parsed.href}`);
    }

    const res = await fetch(parsed.href, {
      ...fetchOpts,
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location");
      if (!location) return res;
      currentUrl = new URL(location, parsed.href).href;
      continue;
    }

    return res;
  }

  throw new Error(`Too many redirects while fetching ${urlStr}`);
}

export function decodeCloudflareEmail(encodedHex: string): string {
  try {
    let email = "";
    const r = parseInt(encodedHex.substring(0, 2), 16);
    for (let n = 2; n < encodedHex.length; n += 2) {
      const charCode = parseInt(encodedHex.substring(n, n + 2), 16) ^ r;
      email += String.fromCharCode(charCode);
    }
    return email;
  } catch {
    return "";
  }
}
