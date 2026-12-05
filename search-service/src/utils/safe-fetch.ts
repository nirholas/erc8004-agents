/**
 * Outbound fetch for URLs taken from untrusted on-chain data.
 *
 * Agent URIs are written by anyone who registers an agent, so the indexer must
 * not be steerable at loopback, link-local (cloud metadata), or private
 * networks. Every hop, including redirects, is checked: the hostname is
 * validated syntactically and every address it resolves to must be public.
 * Response bodies are capped.
 */

import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

export class UnsafeUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnsafeUrlError";
  }
}

export type Resolver = (hostname: string) => Promise<string[]>;

export interface SafeFetchOptions {
  timeoutMs?: number;
  maxBytes?: number;
  maxRedirects?: number;
  headers?: Record<string, string>;
  resolve?: Resolver;
  fetchImpl?: typeof fetch;
}

const DEFAULT_MAX_BYTES = 1_000_000;
const DEFAULT_MAX_REDIRECTS = 3;
const BLOCKED_SUFFIXES = [".localhost", ".local", ".internal", ".localdomain", ".lan", ".home"];

const defaultResolve: Resolver = async (hostname) =>
  (await lookup(hostname, { all: true, verbatim: true })).map((r) => r.address);

function ipv4Private(a: number, b: number, c: number): boolean {
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0 && c === 0) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19))
  );
}

/** True when the IP literal is not a routable public address. */
export function isPrivateAddress(ip: string): boolean {
  const kind = isIP(ip);
  if (kind === 4) {
    const [a, b, c] = ip.split(".").map(Number);
    return ipv4Private(a, b, c);
  }
  if (kind === 6) {
    const lower = ip.toLowerCase();
    const mapped = /^(?:::ffff:|::|64:ff9b::)(\d+\.\d+\.\d+\.\d+)$/.exec(lower);
    if (mapped) return isPrivateAddress(mapped[1]);
    const hextets = expandIPv6(lower);
    if (!hextets) return true;
    const first = hextets[0];
    if (hextets.every((h) => h === 0)) return true;
    if (hextets.slice(0, 7).every((h) => h === 0) && hextets[7] === 1) return true;
    if ((first & 0xfe00) === 0xfc00) return true;
    if ((first & 0xffc0) === 0xfe80) return true;
    if ((first & 0xff00) === 0xff00) return true;
    if (first === 0x2002) {
      return ipv4Private(hextets[1] >> 8, hextets[1] & 255, hextets[2] >> 8);
    }
    if (first === 0 && hextets[1] === 0 && hextets[2] === 0 && hextets[3] === 0 && hextets[4] === 0) {
      if (hextets[5] === 0xffff || hextets[5] === 0) {
        return ipv4Private(hextets[6] >> 8, hextets[6] & 255, hextets[7] >> 8);
      }
    }
    if (first === 0x64 && hextets[1] === 0xff9b) {
      return ipv4Private(hextets[6] >> 8, hextets[6] & 255, hextets[7] >> 8);
    }
    return false;
  }
  return true;
}

function expandIPv6(ip: string): number[] | null {
  const zone = ip.indexOf("%");
  const addr = zone === -1 ? ip : ip.slice(0, zone);
  const halves = addr.split("::");
  if (halves.length > 2) return null;
  const parse = (part: string): number[] | null => {
    if (part === "") return [];
    const out: number[] = [];
    for (const piece of part.split(":")) {
      if (piece.includes(".")) {
        const octets = piece.split(".").map(Number);
        if (octets.length !== 4 || octets.some((o) => !Number.isInteger(o) || o < 0 || o > 255)) return null;
        out.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]);
      } else {
        const n = parseInt(piece, 16);
        if (!/^[0-9a-f]{1,4}$/.test(piece) || Number.isNaN(n)) return null;
        out.push(n);
      }
    }
    return out;
  };
  const head = parse(halves[0]);
  const tail = halves.length === 2 ? parse(halves[1]) : [];
  if (!head || !tail) return null;
  if (halves.length === 1) return head.length === 8 ? head : null;
  const fill = 8 - head.length - tail.length;
  if (fill < 1) return null;
  return [...head, ...new Array<number>(fill).fill(0), ...tail];
}

async function assertPublicUrl(raw: string, resolve: Resolver): Promise<URL> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new UnsafeUrlError("Invalid URL");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new UnsafeUrlError(`Unsupported protocol ${url.protocol}`);
  }
  if (url.username || url.password) throw new UnsafeUrlError("URL credentials are not allowed");

  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase().replace(/\.$/, "");
  if (host === "localhost" || BLOCKED_SUFFIXES.some((s) => host.endsWith(s))) {
    throw new UnsafeUrlError("Internal hostname");
  }
  if (isIP(host)) {
    if (isPrivateAddress(host)) throw new UnsafeUrlError("Private address");
    return url;
  }
  const addresses = await resolve(host);
  if (addresses.length === 0) throw new UnsafeUrlError("Hostname did not resolve");
  if (addresses.some(isPrivateAddress)) throw new UnsafeUrlError("Hostname resolves to a private address");
  return url;
}

async function readCapped(response: Response, maxBytes: number): Promise<string> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new UnsafeUrlError("Response too large");
  }
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new UnsafeUrlError("Response too large");
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * GET a public URL and return the response body text, or null on a non-2xx
 * status. Throws UnsafeUrlError when a hop targets a non-public host or the
 * body exceeds the cap.
 */
export async function safeFetchText(raw: string, options: SafeFetchOptions = {}): Promise<string | null> {
  const resolve = options.resolve ?? defaultResolve;
  const doFetch = options.fetchImpl ?? fetch;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  const signal = AbortSignal.timeout(options.timeoutMs ?? 10_000);

  let current = raw;
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const url = await assertPublicUrl(current, resolve);
    const response = await doFetch(url, { headers: options.headers, redirect: "manual", signal });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      if (!location) return null;
      current = new URL(location, url).toString();
      continue;
    }
    if (!response.ok) return null;
    return readCapped(response, maxBytes);
  }
  throw new UnsafeUrlError("Too many redirects");
}
