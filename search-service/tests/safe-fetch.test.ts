import { describe, it, expect, vi } from "vitest";
import { safeFetchText, isPrivateAddress, UnsafeUrlError } from "../src/utils/safe-fetch.js";
import { fetchAgentMetadata } from "../src/indexer/metadata.js";

const publicResolve = async () => ["93.184.216.34"];

function res(body: string, init: ResponseInit = {}): Response {
  return new Response(body, { status: 200, ...init });
}

describe("isPrivateAddress", () => {
  it.each([
    "127.0.0.1", "10.1.2.3", "172.16.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1",
    "0.0.0.0", "224.0.0.1", "::1", "::", "fe80::1", "fc00::1", "::ffff:127.0.0.1",
    "::ffff:7f00:1", "64:ff9b::a00:1", "2002:7f00:1::", "not-an-ip",
  ])("blocks %s", (ip) => {
    expect(isPrivateAddress(ip)).toBe(true);
  });

  it.each(["93.184.216.34", "8.8.8.8", "2606:4700:4700::1111", "::ffff:8.8.8.8"])("allows %s", (ip) => {
    expect(isPrivateAddress(ip)).toBe(false);
  });
});

describe("safeFetchText", () => {
  it("refuses cloud metadata and loopback literals without fetching", async () => {
    const fetchImpl = vi.fn();
    for (const url of ["http://169.254.169.254/latest/meta-data", "http://127.0.0.1:8080/", "http://[::1]/", "http://localhost/x", "http://svc.internal/x"]) {
      await expect(safeFetchText(url, { fetchImpl: fetchImpl as never })).rejects.toBeInstanceOf(UnsafeUrlError);
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("refuses a hostname that resolves to a private address", async () => {
    const fetchImpl = vi.fn();
    await expect(
      safeFetchText("https://evil.example/m.json", { resolve: async () => ["10.0.0.5"], fetchImpl: fetchImpl as never })
    ).rejects.toBeInstanceOf(UnsafeUrlError);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("refuses non-http protocols and URL credentials", async () => {
    await expect(safeFetchText("file:///etc/passwd", { resolve: publicResolve })).rejects.toBeInstanceOf(UnsafeUrlError);
    await expect(safeFetchText("https://u:p@example.com/", { resolve: publicResolve })).rejects.toBeInstanceOf(UnsafeUrlError);
  });

  it("revalidates redirect targets", async () => {
    const fetchImpl = vi.fn(async () => res("", { status: 302, headers: { location: "http://169.254.169.254/" } }));
    await expect(
      safeFetchText("https://example.com/", { resolve: publicResolve, fetchImpl: fetchImpl as never })
    ).rejects.toBeInstanceOf(UnsafeUrlError);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("follows a public redirect", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(res("", { status: 301, headers: { location: "/final" } }))
      .mockResolvedValueOnce(res('{"ok":true}'));
    const body = await safeFetchText("https://example.com/a", { resolve: publicResolve, fetchImpl: fetchImpl as never });
    expect(body).toBe('{"ok":true}');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("caps the response size", async () => {
    const fetchImpl = vi.fn(async () => res("x".repeat(2000)));
    await expect(
      safeFetchText("https://example.com/", { resolve: publicResolve, fetchImpl: fetchImpl as never, maxBytes: 1000 })
    ).rejects.toBeInstanceOf(UnsafeUrlError);
  });

  it("returns null for a non-2xx response", async () => {
    const fetchImpl = vi.fn(async () => res("nope", { status: 404 }));
    expect(await safeFetchText("https://example.com/", { resolve: publicResolve, fetchImpl: fetchImpl as never })).toBeNull();
  });
});

describe("fetchAgentMetadata", () => {
  it("does not fetch an agent URI that points at internal services", async () => {
    const spy = vi.spyOn(globalThis, "fetch");
    expect(await fetchAgentMetadata("http://169.254.169.254/latest/meta-data/")).toBeNull();
    expect(await fetchAgentMetadata("http://127.0.0.1:3000/api/stats")).toBeNull();
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it("still decodes data URIs", async () => {
    const uri = `data:application/json;base64,${Buffer.from('{"name":"a"}').toString("base64")}`;
    expect(await fetchAgentMetadata(uri)).toEqual({ name: "a" });
  });

  it("rejects ipfs paths that escape the CID", async () => {
    const spy = vi.spyOn(globalThis, "fetch");
    expect(await fetchAgentMetadata("ipfs://../../etc")).toBeNull();
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });
});
