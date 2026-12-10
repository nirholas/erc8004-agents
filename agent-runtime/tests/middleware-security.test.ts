/**
 * Auth and rate-limit middleware security regressions.
 */

import { describe, it, expect, vi } from 'vitest';
import { Hono } from 'hono';
import { ethers } from 'ethers';

const registryOwner = { address: '' };

vi.mock('../src/protocols/erc8004/registry.js', () => ({
  RegistryReader: class {
    async getAgent(agentId: number) {
      return { agentId, owner: registryOwner.address };
    }
  },
}));

import { createAuthMiddleware } from '../src/middleware/auth.js';
import { createRateLimitMiddleware } from '../src/middleware/rateLimit.js';

function bearer(fields: Record<string, unknown>): string {
  return `Bearer ${Buffer.from(JSON.stringify(fields)).toString('base64')}`;
}

describe('auth middleware', () => {
  const wallet = ethers.Wallet.createRandom();
  registryOwner.address = wallet.address;
  const app = new Hono();
  app.use('*', createAuthMiddleware({ chain: 'bsc-testnet' }));
  app.get('/private', (c) => c.json({ ok: true }));

  it('accepts a fresh signed token', async () => {
    const timestamp = Math.floor(Date.now() / 1000);
    const signature = await wallet.signMessage(`ERC-8004 Auth: ${wallet.address}:7:${timestamp}`);
    const res = await app.request('/private', {
      headers: { Authorization: bearer({ address: wallet.address, agentId: 7, timestamp, signature }) },
    });
    expect(res.status).toBe(200);
  });

  it('rejects a token with no timestamp instead of treating it as never expiring', async () => {
    const signature = await wallet.signMessage(`ERC-8004 Auth: ${wallet.address}:7:undefined`);
    const res = await app.request('/private', {
      headers: { Authorization: bearer({ address: wallet.address, agentId: 7, signature }) },
    });
    expect(res.status).toBe(401);
  });

  it('rejects a non-numeric timestamp', async () => {
    const signature = await wallet.signMessage(`ERC-8004 Auth: ${wallet.address}:7:soon`);
    const res = await app.request('/private', {
      headers: { Authorization: bearer({ address: wallet.address, agentId: 7, timestamp: 'soon', signature }) },
    });
    expect(res.status).toBe(401);
  });
});

describe('rate limit middleware', () => {
  function build(trustProxy?: boolean) {
    const app = new Hono();
    app.use('*', createRateLimitMiddleware({
      baseRate: 1,
      reputationMultiplier: 0,
      maxRate: 1,
      chain: 'bsc-testnet',
      trustProxy,
    }));
    app.get('/', (c) => c.text('ok'));
    return app;
  }

  it('ignores a spoofed X-Forwarded-For by default', async () => {
    const app = build();
    const first = await app.request('/', { headers: { 'x-forwarded-for': '1.1.1.1' } });
    const second = await app.request('/', { headers: { 'x-forwarded-for': '2.2.2.2' } });
    expect(first.status).toBe(200);
    expect(second.status).toBe(429);
  });

  it('keys on X-Forwarded-For only when the proxy is trusted', async () => {
    const app = build(true);
    const first = await app.request('/', { headers: { 'x-forwarded-for': '1.1.1.1' } });
    const second = await app.request('/', { headers: { 'x-forwarded-for': '2.2.2.2' } });
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
  });
});
