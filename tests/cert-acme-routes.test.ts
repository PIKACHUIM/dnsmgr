import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import forge from 'node-forge';
import { md5 } from 'js-md5';
import { createApp } from '../src/app';
import type { Bindings, RequestBudget } from '../src/core/types';
import type { SqlDatabase, SqlStatement, SqlValue } from '../src/storage/sql';
import { environment } from '../src/platform/runtime';
import { encrypt } from '../src/security/crypto';
import { executeCertificateRenewal } from '../src/schedule/certificate';
import { executeCertificateIssuance } from '../src/schedule/acme';
import { createTestDatabase } from './helpers/sqlite';

const appKey = btoa('12345678901234567890123456789012');
const apiKey = 'acme-legacy-export-api-key';
const credentials = { username: 'admin', password: 'test-acme-password-2026!' };
const stagingOrigin = 'https://acme-staging-v02.api.letsencrypt.org';

describe('ACME schema migration', () => {
  it('preserves manually imported orders while widening source constraints with foreign keys enabled', () => {
    const sqlite = new DatabaseSync(':memory:');
    try {
      sqlite.exec('PRAGMA foreign_keys=ON');
      const beforeAcme = [
        '0001_core.sql', '0002_dns.sql', '0003_dns_aliases.sql', '0004_schedule.sql', '0005_failover.sql',
        '0006_domain_expiration_queue.sql', '0007_domain_periodic_expiration_queue.sql',
        '0008_domain_expiration_notices.sql', '0009_login_captcha.sql', '0010_certificates.sql',
      ];
      for (const migration of beforeAcme) sqlite.exec(readFileSync(new URL(`../migrations/${migration}`, import.meta.url), 'utf8'));
      sqlite.prepare('INSERT INTO users (id,username,password_hash,level,created_at) VALUES (1,?,?,2,1)').run('admin', 'test-hash');
      sqlite.prepare(`INSERT INTO cert_orders
        (id,source,status,issuer,key_type,key_size,issued_at,expires_at,fullchain_cipher,private_key_cipher,created_by,created_at,updated_at)
        VALUES (42,'manual','issued','Fixture CA','RSA',2048,1,2,'enc-chain','enc-key',1,3,4)`).run();
      sqlite.prepare('INSERT INTO cert_order_domains (order_id,domain,sort) VALUES (42,\'example.test\',0)').run();
      sqlite.exec('BEGIN IMMEDIATE');
      try {
        sqlite.exec(readFileSync(new URL('../migrations/0011_certificate_acme.sql', import.meta.url), 'utf8'));
        sqlite.exec('COMMIT');
      } catch (error) { sqlite.exec('ROLLBACK'); throw error; }
      expect(sqlite.prepare('SELECT source,fullchain_cipher,private_key_cipher FROM cert_orders WHERE id=42').get())
        .toEqual({ source: 'manual', fullchain_cipher: 'enc-chain', private_key_cipher: 'enc-key' });
      expect(sqlite.prepare('SELECT domain FROM cert_order_domains WHERE order_id=42').get()).toEqual({ domain: 'example.test' });
      sqlite.prepare(`INSERT INTO cert_orders
        (id,source,status,issuer,key_type,key_size,issued_at,expires_at,fullchain_cipher,private_key_cipher,created_by,created_at,updated_at)
        VALUES (43,'acme','issued','Staging CA','RSA',2048,1,2,'enc-acme-chain','enc-acme-key',1,3,4)`).run();
      expect(sqlite.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    } finally { sqlite.close(); }
  });
});
let issuedCertificate = '';
let issuerPair: forge.pki.rsa.KeyPair;
let requestedDomains: string[] = [];
let triggeredAuthz = new Set<number>();
let accountContact = '';
let dnsRecordPresent = false;
let secondDnsRecordPresent = false;
let dnsTxtContent = '';
let dnsWrites: { zone: string; auth: string; name: string }[] = [];
let failNextDnsDelete = false;
let failNextNewOrder = false;
let failNextAuthzWithBadNonce = false;
let reverseAuthzOrder = false;
let authzNonces: string[] = [];
let replayNonce = 0;
let transport: typeof fetch;
let transportCalls: string[][] = [];
let simulatedCaError = '';

function fromBase64Url(value: string): string {
  const base64 = value.replaceAll('-', '+').replaceAll('_', '/') + '='.repeat((4 - value.length % 4) % 4);
  return forge.util.decode64(base64);
}

function acmeJson(body: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Replay-Nonce': `nonce-${++replayNonce}`, ...headers },
  });
}

function certificateForCsr(csrDerBase64Url: string, domains: string[]): string {
  const der = fromBase64Url(csrDerBase64Url);
  const csr = forge.pki.certificationRequestFromAsn1(forge.asn1.fromDer(der));
  const certificate = forge.pki.createCertificate();
  certificate.publicKey = csr.publicKey!;
  certificate.serialNumber = '01';
  certificate.validity.notBefore = new Date('2026-01-01T00:00:00Z');
  certificate.validity.notAfter = new Date('2027-01-01T00:00:00Z');
  certificate.setSubject([{ name: 'commonName', value: domains[0]!.replace(/^\*\./, '') }]);
  certificate.setIssuer([{ name: 'commonName', value: 'Fake ACME Test CA' }]);
  certificate.setExtensions([{ name: 'subjectAltName', altNames: domains.map((value) => ({ type: 2, value })) }]);
  certificate.sign(issuerPair.privateKey, forge.md.sha256.create());
  return forge.pki.certificateToPem(certificate);
}

function fakeFetch(): typeof fetch {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    transportCalls.push([`${url.origin}${url.pathname}`, init?.method ?? 'GET']);
    if (url.hostname === new URL(stagingOrigin).hostname) {
      if (url.pathname === '/directory' && init?.method === 'GET') return acmeJson({
        newNonce: `${stagingOrigin}/acme/new-nonce`,
        newAccount: `${stagingOrigin}/acme/new-account`,
        newOrder: `${stagingOrigin}/acme/new-order`,
        meta: { termsOfService: 'https://letsencrypt.org/repository/' },
      });
      if (url.pathname === '/acme/new-nonce' && init?.method === 'HEAD') {
        return new Response(null, { status: 200, headers: { 'Replay-Nonce': `nonce-${++replayNonce}` } });
      }
      if (url.pathname === '/acme/new-account' && init?.method === 'POST') {
        return acmeJson({ status: 'valid' }, 201, { Location: `${stagingOrigin}/acme/acct/1` });
      }
      if (url.pathname === '/acme/acct/1' && init?.method === 'POST') {
        const jws = JSON.parse(String(init.body)) as { payload: string };
        const payload = JSON.parse(fromBase64Url(jws.payload)) as { contact?: string[] };
        accountContact = payload.contact?.[0] ?? '';
        return acmeJson({ status: 'valid', contact: payload.contact ?? [] });
      }
      if (url.pathname === '/acme/new-order' && init?.method === 'POST') {
        const jws = JSON.parse(String(init.body)) as { payload: string };
        const payload = JSON.parse(fromBase64Url(jws.payload)) as { identifiers: { type: string; value: string }[] };
        requestedDomains = payload.identifiers.map((item) => item.value);
        triggeredAuthz = new Set();
        if (failNextNewOrder) { failNextNewOrder = false; throw new Error('lost response after ACME newOrder dispatch'); }
        return acmeJson({
          status: 'pending',
          authorizations: requestedDomains.map((_, index) => `${stagingOrigin}/acme/authz/${index + 1}`),
          finalize: `${stagingOrigin}/acme/finalize/1`,
        }, 201, { Location: `${stagingOrigin}/acme/order/1` });
      }
      const authzMatch = url.pathname.match(/^\/acme\/authz\/(\d+)$/);
      if (authzMatch && init?.method === 'POST') {
        const index = Number(authzMatch[1]);
        const jws = JSON.parse(String(init.body)) as { protected: string };
        authzNonces.push((JSON.parse(fromBase64Url(jws.protected)) as { nonce: string }).nonce);
        if (failNextAuthzWithBadNonce) {
          failNextAuthzWithBadNonce = false;
          return acmeJson({ type: 'urn:ietf:params:acme:error:badNonce', detail: 'JWS has an invalid anti-replay nonce' }, 400, {
            'Replay-Nonce': 'nonce-bad-nonce-fresh',
          });
        }
        const domain = reverseAuthzOrder
          ? requestedDomains[requestedDomains.length - index] ?? requestedDomains[0]!
          : requestedDomains[index - 1] ?? requestedDomains[0]!;
        return acmeJson({
          status: triggeredAuthz.has(index) ? 'valid' : 'pending',
          identifier: { type: 'dns', value: domain.replace(/^\*\./, '') },
          wildcard: domain.startsWith('*.'),
          challenges: [{ type: 'dns-01', url: `${stagingOrigin}/acme/challenge/${index}`, token: `dns01-test-token-${index}` }],
        });
      }
      const challengeMatch = url.pathname.match(/^\/acme\/challenge\/(\d+)$/);
      if (challengeMatch && init?.method === 'POST') {
        triggeredAuthz.add(Number(challengeMatch[1]));
        return acmeJson({ status: 'processing' });
      }
      if (url.pathname === '/acme/finalize/1' && init?.method === 'POST') {
        const jws = JSON.parse(String(init.body)) as { payload: string };
        const payload = JSON.parse(fromBase64Url(jws.payload)) as { csr: string };
        try { issuedCertificate = certificateForCsr(payload.csr, requestedDomains); }
        catch (error) { simulatedCaError = error instanceof Error ? error.message : String(error); throw error; }
        return acmeJson({ status: 'valid', certificate: `${stagingOrigin}/acme/cert/1` });
      }
      if (url.pathname === '/acme/cert/1' && init?.method === 'POST') {
        return new Response(issuedCertificate, { status: 200, headers: {
          'Content-Type': 'application/pem-certificate-chain', 'Replay-Nonce': `nonce-${++replayNonce}`,
        } });
      }
      return acmeJson({ type: 'urn:ietf:params:acme:error:malformed' }, 400);
    }

    if (url.hostname === 'api.cloudflare.com') {
      if (url.pathname === '/client/v4/zones/zone-acme/dns_records' && init?.method === 'POST') {
        dnsRecordPresent = true;
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        dnsTxtContent = String(body.content ?? '');
        dnsWrites.push({
          zone: 'zone-acme', auth: String((init.headers as Record<string, string>).Authorization ?? ''),
          name: String(body.name ?? ''),
        });
        expect(body).toMatchObject({ type: 'TXT', name: '_acme-challenge.example.test', ttl: 120, proxied: false });
        return acmeJson({ success: true, result: { id: 'record-challenge-1' } });
      }
      if (url.pathname === '/client/v4/zones/zone-acme/dns_records/record-challenge-1' && init?.method === 'DELETE') {
        if (failNextDnsDelete) { failNextDnsDelete = false; dnsRecordPresent = false; throw new Error('lost Cloudflare delete response after dispatch'); }
        dnsRecordPresent = false;
        return acmeJson({ success: true, result: { id: 'record-challenge-1' } });
      }
      if (url.pathname === '/client/v4/zones/zone-acme/dns_records' && init?.method === 'GET') {
        return acmeJson({ success: true, result: dnsRecordPresent ? [{
          id: 'record-challenge-1', name: '_acme-challenge.example.test', type: 'TXT', content: `"${dnsTxtContent}"`, ttl: 120,
        }] : [], result_info: { total_count: dnsRecordPresent ? 1 : 0 } });
      }
      if (url.pathname === '/client/v4/zones/zone-second/dns_records' && init?.method === 'POST') {
        secondDnsRecordPresent = true;
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        dnsWrites.push({
          zone: 'zone-second', auth: String((init.headers as Record<string, string>).Authorization ?? ''),
          name: String(body.name ?? ''),
        });
        expect(body).toMatchObject({ type: 'TXT', name: '_acme-challenge.second.test', ttl: 120, proxied: false });
        return acmeJson({ success: true, result: { id: 'record-challenge-2' } });
      }
      if (url.pathname === '/client/v4/zones/zone-second/dns_records/record-challenge-2' && init?.method === 'DELETE') {
        secondDnsRecordPresent = false;
        return acmeJson({ success: true, result: { id: 'record-challenge-2' } });
      }
      if (url.pathname === '/client/v4/zones/zone-second/dns_records' && init?.method === 'GET') {
        return acmeJson({ success: true, result: [], result_info: { total_count: 0 } });
      }
    }
    throw new Error(`Unexpected test fetch: ${init?.method ?? 'GET'} ${url.origin}${url.pathname}`);
  }) as unknown as typeof fetch;
}

describe('ACME staging DNS-01 issuance workflow', () => {
  let testDb: ReturnType<typeof createTestDatabase>;
  let app: ReturnType<typeof createApp>;
  let bindings: Bindings;
  let cookie: string;
  let csrf: string;
  let platform: 'local' | 'esa' = 'local';

  beforeAll(() => { issuerPair = forge.pki.rsa.generateKeyPair({ bits: 2048, workers: 0 }); });
  beforeEach(async () => {
    platform = 'local';
    testDb = createTestDatabase();
    app = createApp({ database: testDb.db });
    replayNonce = 0;
    transportCalls = [];
    simulatedCaError = '';
    requestedDomains = [];
    triggeredAuthz = new Set();
    accountContact = '';
    dnsRecordPresent = false;
    secondDnsRecordPresent = false;
    dnsTxtContent = '';
    dnsWrites = [];
    failNextDnsDelete = false;
    failNextNewOrder = false;
    failNextAuthzWithBadNonce = false;
    reverseAuthzOrder = false;
    authzNonces = [];
    issuedCertificate = '';
    transport = fakeFetch();
    const budget: RequestBudget = { consume: () => {}, remainingMs: () => 30_000, fetch: transport };
    bindings = {
      DB_DRIVER: 'turso', DB_FORMAT: 'sql', TURSO_DATABASE_URL: 'https://test.invalid', TURSO_AUTH_TOKEN: 'test-token',
      APP_KEY: appKey, SETUP_TOKEN: 'test-install-token-32-characters!!', BUDGET: budget,
    };
    const post = (path: string, value: unknown, headers: Record<string, string> = {}) => app.request(`https://panel.example${path}`, {
      method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(value),
    }, environment(bindings, 'local'));
    await post('/install', credentials, { 'X-Setup-Token': bindings.SETUP_TOKEN! });
    const login = await post('/login', credentials);
    const session = await login.json() as { csrfToken: string };
    cookie = login.headers.get('set-cookie')!.split(';')[0]!;
    csrf = session.csrfToken;
    const dnsCipher = await encrypt(JSON.stringify({ apikey: 'fake-cloudflare-token' }), appKey, 'dns-account/1');
    await testDb.db.execute(
      `INSERT INTO dns_accounts (id,type,name,config_cipher,created_at,updated_at) VALUES (1,'cloudflare','acme-test',?,?,?)`,
      [dnsCipher, Math.floor(Date.now() / 1000), Math.floor(Date.now() / 1000)],
    );
    await testDb.db.execute(
      `INSERT INTO dns_domains (id,account_id,name,third_id,record_count,created_at,updated_at) VALUES (1,1,'example.test','zone-acme',0,?,?)`,
      [Math.floor(Date.now() / 1000), Math.floor(Date.now() / 1000)],
    );
  });
  afterEach(() => testDb.close());

  const post = (path: string, body: unknown) => app.request(`https://panel.example${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json', cookie, 'X-CSRF-Token': csrf }, body: JSON.stringify(body),
  }, environment(bindings, platform));

  async function createReadyStagingAccount(): Promise<number> {
    const created = await post('/api/v1/cert/acme/accounts', { email: 'admin@example.test', environment: 'staging' });
    const account = await created.json() as { id: number };
    await post(`/api/v1/cert/acme/accounts/${account.id}/directory`, {});
    await post(`/api/v1/cert/acme/accounts/${account.id}/prepare-nonce`, {});
    const registered = await post(`/api/v1/cert/acme/accounts/${account.id}/register`, { agreeToTerms: true });
    expect(registered.status).toBe(200);
    return account.id;
  }

  async function createDraftOrder(accountId: number): Promise<number> {
    const created = await post('/api/v1/cert/acme/orders', {
      accountId, domains: ['example.test'],
    });
    expect(created.status).toBe(200);
    return (await created.json() as { id: number }).id;
  }

  const remove = (path: string) => app.request(`https://panel.example${path}`, {
    method: 'DELETE', headers: { cookie, 'X-CSRF-Token': csrf },
  }, environment(bindings, platform));

  const patch = (path: string, body: unknown) => app.request(`https://panel.example${path}`, {
    method: 'PATCH', headers: { 'content-type': 'application/json', cookie, 'X-CSRF-Token': csrf }, body: JSON.stringify(body),
  }, environment(bindings, platform));

  async function listIssuance(orderId: number) {
    const response = await app.request('https://panel.example/api/v1/cert/acme/orders', { headers: { cookie } }, environment(bindings, platform));
    expect(response.status).toBe(200);
    const payload = await response.json() as { items: {
      id: number; status: string; authorizationIndex: number; authorizationTotal: number;
      currentDomain: string | null; events: { action: string; detail: string }[];
    }[] };
    const item = payload.items.find((entry) => entry.id === orderId);
    expect(item).toBeDefined();
    return item!;
  }

  it('updates the ACME contact email locally before registration and at the CA afterwards', async () => {
    const created = await post('/api/v1/cert/acme/accounts', { email: 'admin@example.test', environment: 'staging' });
    const account = await created.json() as { id: number };

    const early = await patch(`/api/v1/cert/acme/accounts/${account.id}`, { email: 'OPS@Example.Test' });
    expect(early.status).toBe(200);
    expect(await early.json()).toMatchObject({ id: account.id, email: 'ops@example.test', contactUpdated: false });
    expect(await testDb.db.query('SELECT email FROM cert_acme_accounts WHERE id=?', [account.id]))
      .toEqual([{ email: 'ops@example.test' }]);
    expect(transportCalls.filter((call) => call[0]!.endsWith('/acme/acct/1'))).toHaveLength(0);

    const invalid = await patch(`/api/v1/cert/acme/accounts/${account.id}`, { email: 'not-an-email' });
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toMatchObject({ reason: 'INVALID_ACME_EMAIL' });

    await post(`/api/v1/cert/acme/accounts/${account.id}/directory`, {});
    await post(`/api/v1/cert/acme/accounts/${account.id}/prepare-nonce`, {});
    expect((await post(`/api/v1/cert/acme/accounts/${account.id}/register`, { agreeToTerms: true })).status).toBe(200);

    const synced = await patch(`/api/v1/cert/acme/accounts/${account.id}`, { email: 'security@example.test' });
    expect(synced.status).toBe(200);
    expect(await synced.json()).toMatchObject({ id: account.id, email: 'security@example.test', contactUpdated: true });
    expect(accountContact).toBe('mailto:security@example.test');
    expect(transportCalls.filter((call) => call[0]!.endsWith('/acme/acct/1'))).toHaveLength(1);
    expect(await testDb.db.query('SELECT email,status,claimed_nonce FROM cert_acme_accounts WHERE id=?', [account.id]))
      .toEqual([{ email: 'security@example.test', status: 'ready', claimed_nonce: null }]);
    expect(await testDb.db.query<{ detail: string }>(
      "SELECT detail FROM audit_logs WHERE action='cert.acme.account.update' ORDER BY id",
    )).toEqual([
      { detail: 'letsencrypt staging contact email updated before registration' },
      { detail: 'letsencrypt staging contact email updated at the CA' },
    ]);
  });

  it('keeps every staging ACME issuance request within ESA four-fetch budget', async () => {
    let spent = 0;
    let budget: RequestBudget;
    budget = {
      consume() { spent += 1; if (spent > 4) throw new Error('ESA request budget exceeded'); },
      remainingMs: () => 8_000,
      fetch: async (input, init) => { budget.consume(); return transport(input, init); },
    };
    const database: SqlDatabase = {
      async query<T extends Record<string, unknown>>(sql: string, args: SqlValue[] = []) { budget.consume(); return testDb.db.query<T>(sql, args); },
      async execute(sql: string, args: SqlValue[] = []) { budget.consume(); return testDb.db.execute(sql, args); },
      async batch(statements: SqlStatement[]) { budget.consume(); return testDb.db.batch(statements); },
    };
    bindings.BUDGET = budget;
    app = createApp({ database });
    platform = 'esa';
    async function bounded(path: string, body: unknown) {
      spent = 0;
      const response = await post(path, body);
      const responseBody = await response.clone().json();
      expect(spent, `${path}: ${JSON.stringify(responseBody)}`).toBeLessThanOrEqual(4);
      return response;
    }

    const created = await bounded('/api/v1/cert/acme/accounts', { email: 'admin@example.test', environment: 'staging' });
    const account = await created.json() as { id: number };
    expect((await bounded(`/api/v1/cert/acme/accounts/${account.id}/directory`, {})).status).toBe(200);
    expect((await bounded(`/api/v1/cert/acme/accounts/${account.id}/prepare-nonce`, {})).status).toBe(200);
    expect((await bounded(`/api/v1/cert/acme/accounts/${account.id}/register`, { agreeToTerms: true })).status).toBe(200);
    const createdOrder = await bounded('/api/v1/cert/acme/orders', {
      accountId: account.id, domains: ['example.test'],
    });
    const order = await createdOrder.json() as { id: number };
    const accountClaim = await testDb.db.query<{ replay_nonce: string | null; claimed_nonce: string | null }>(
      'SELECT replay_nonce,claimed_nonce FROM cert_acme_accounts WHERE id=?', [account.id],
    );
    expect(accountClaim).toEqual([{ replay_nonce: null, claimed_nonce: null }]);
    expect(await testDb.db.query<{ replay_nonce: string | null; claimed_nonce: string | null }>(
      'SELECT replay_nonce,claimed_nonce FROM cert_acme_orders WHERE id=?', [order.id],
    )).toEqual([{ replay_nonce: expect.stringMatching(/^nonce-/), claimed_nonce: null }]);
    const steps = [
      ['place', {}], ['authorize', {}], ['add-dns', {}], ['trigger', {}],
      ['poll-authorization', {}], ['cleanup-dns', {}], ['finalize', {}], ['fetch-certificate', {}],
    ] as const;
    for (const [step, body] of steps) {
      const result = await bounded(`/api/v1/cert/acme/orders/${order.id}/${step}`, body);
      expect(result.status, `${step}: ${JSON.stringify(await result.clone().json())}`).toBe(200);
    }
    const blocked = await bounded(`/api/v1/cert/acme/orders/${order.id}/advance`, {});
    expect(blocked.status).toBe(409);
    expect(await blocked.json()).toMatchObject({ reason: 'ACME_AUTO_NOT_SUPPORTED' });
  });

  it('retries a badNonce rejection once with the fresh nonce returned by the CA', async () => {
    const accountId = await createReadyStagingAccount();
    const orderId = await createDraftOrder(accountId);
    expect((await post(`/api/v1/cert/acme/orders/${orderId}/place`, {})).status).toBe(200);

    failNextAuthzWithBadNonce = true;
    authzNonces = [];
    const authorized = await post(`/api/v1/cert/acme/orders/${orderId}/authorize`, {});

    expect(authorized.status).toBe(200);
    expect(await authorized.json()).toMatchObject({ id: orderId, status: 'challenge_ready' });
    expect(authzNonces).toHaveLength(2);
    expect(authzNonces[1]).toBe('nonce-bad-nonce-fresh');
    expect(authzNonces[0]).not.toBe(authzNonces[1]);
    expect(await testDb.db.query('SELECT status,last_error FROM cert_acme_orders WHERE id=?', [orderId]))
      .toEqual([{ status: 'challenge_ready', last_error: null }]);
  });

  it('marks a lost newOrder response unknown and never retries the non-idempotent submission', async () => {
    const accountId = await createReadyStagingAccount();
    const orderId = await createDraftOrder(accountId);
    failNextNewOrder = true;
    const first = await post(`/api/v1/cert/acme/orders/${orderId}/place`, {});
    expect(first.status).toBe(503);
    expect(await first.json()).toMatchObject({ reason: 'ACME_OUTCOME_UNKNOWN' });
    expect(await testDb.db.query<{ status: string }>('SELECT status FROM cert_acme_orders WHERE id=?', [orderId]))
      .toEqual([{ status: 'outcome_unknown' }]);
    expect(transportCalls.filter((call) => call[0]?.endsWith('/acme/new-order'))).toHaveLength(1);
    await post(`/api/v1/cert/acme/orders/${orderId}/prepare-nonce`, {});
    const retry = await post(`/api/v1/cert/acme/orders/${orderId}/place`, {});
    expect(retry.status).toBe(409);
    expect(transportCalls.filter((call) => call[0]?.endsWith('/acme/new-order'))).toHaveLength(1);
  });

  it('reconciles a challenge whose delete committed before the Cloudflare response was lost', async () => {
    const accountId = await createReadyStagingAccount();
    const orderId = await createDraftOrder(accountId);
    for (const step of ['place','authorize','add-dns','trigger','poll-authorization']) {
      const response = await post(`/api/v1/cert/acme/orders/${orderId}/${step}`, {});
      expect(response.status, step).toBe(200);
    }
    expect(dnsRecordPresent).toBe(true);
    failNextDnsDelete = true;
    const cleanup = await post(`/api/v1/cert/acme/orders/${orderId}/cleanup-dns`, {});
    expect(cleanup.status).toBe(503);
    expect(await cleanup.json()).toMatchObject({ reason: 'ACME_DNS_OUTCOME_UNKNOWN' });
    expect(dnsRecordPresent).toBe(false);
    const reconciled = await post(`/api/v1/cert/acme/orders/${orderId}/reconcile-dns`, {});
    expect(reconciled.status).toBe(200);
    expect(await reconciled.json()).toMatchObject({ status: 'ready_to_finalize', found: false, cleanupComplete: true });
  });

  it('writes every ACME challenge TXT into its own synced zone without a zone selector', async () => {
    const now = Math.floor(Date.now() / 1000);
    const secondCipher = await encrypt(JSON.stringify({ apikey: 'second-zone-token' }), appKey, 'dns-account/5');
    await testDb.db.execute(
      `INSERT INTO dns_accounts (id,type,name,config_cipher,created_at,updated_at) VALUES (5,'cloudflare','second-account',?,?,?)`,
      [secondCipher, now, now],
    );
    await testDb.db.execute(
      `INSERT INTO dns_domains (id,account_id,name,third_id,record_count,created_at,updated_at)
       VALUES (2,5,'second.test','zone-second',0,?,?)`, [now, now],
    );
    const accountId = await createReadyStagingAccount();
    const created = await post('/api/v1/cert/acme/orders', { accountId, domains: ['example.test', 'second.test'] });
    expect(created.status, JSON.stringify(await created.clone().json())).toBe(200);
    const order = await created.json() as { id: number };
    expect(await testDb.db.query<{ dns_zone_name: string; zone_map_json: string }>(
      'SELECT dns_zone_name,zone_map_json FROM cert_acme_orders WHERE id=?', [order.id],
    )).toEqual([{
      dns_zone_name: 'example.test',
      zone_map_json: JSON.stringify({
        'example.test': { id: 1, name: 'example.test' },
        'second.test': { id: 2, name: 'second.test' },
      }),
    }]);

    const step = async (name: string) => {
      const response = await post(`/api/v1/cert/acme/orders/${order.id}/${name}`, {});
      expect(response.status, `${name}: ${JSON.stringify(await response.clone().json())}`).toBe(200);
      return response;
    };

    await step('place');
    await step('authorize');
    await step('add-dns');
    expect(dnsWrites).toEqual([
      { zone: 'zone-acme', auth: 'Bearer fake-cloudflare-token', name: '_acme-challenge.example.test' },
    ]);
    await step('trigger');
    await step('poll-authorization');
    expect((await step('cleanup-dns')).status).toBe(200);
    expect(dnsRecordPresent).toBe(false);
    expect(await listIssuance(order.id)).toMatchObject({
      status: 'authorizing', authorizationIndex: 1, authorizationTotal: 2, currentDomain: null,
    });

    await step('authorize');
    await step('add-dns');
    expect(dnsWrites).toEqual([
      { zone: 'zone-acme', auth: 'Bearer fake-cloudflare-token', name: '_acme-challenge.example.test' },
      { zone: 'zone-second', auth: 'Bearer second-zone-token', name: '_acme-challenge.second.test' },
    ]);
    expect(secondDnsRecordPresent).toBe(true);
    await step('trigger');
    await step('poll-authorization');
    expect(await (await step('cleanup-dns')).json()).toMatchObject({ status: 'ready_to_finalize', authorizationIndex: 2 });
    expect(secondDnsRecordPresent).toBe(false);
    const completed = await listIssuance(order.id);
    expect(completed).toMatchObject({
      status: 'ready_to_finalize', authorizationIndex: 2, authorizationTotal: 2, currentDomain: null,
    });
    expect(completed.events.map((event) => event.action)).toEqual([
      'cert.acme.dns.cleanup', 'cert.acme.dns.create', 'cert.acme.dns.cleanup',
      'cert.acme.dns.create', 'cert.acme.order.placed', 'cert.acme.order.create',
    ]);
    expect(completed.events[0]!.detail).toContain('second.test');
    expect(JSON.stringify(completed.events)).not.toContain('dns01-test-token');
  });

  it('runs a whole issuance through the automated pass and waits only for DNS to settle', async () => {
    const accountId = await createReadyStagingAccount();
    const orderId = await createDraftOrder(accountId);

    const first = await post(`/api/v1/cert/acme/orders/${orderId}/advance`, {});
    expect(first.status).toBe(200);
    const firstPass = await first.json() as { status: string; done: boolean; pending: boolean; retryAfter: number; steps: string[] };
    expect(firstPass).toMatchObject({ status: 'dns_present', done: false, pending: true });
    expect(firstPass.retryAfter).toBeGreaterThan(0);
    expect(firstPass.steps).toEqual(['提交订单', '读取授权', '写入 challenge TXT']);
    expect(dnsRecordPresent).toBe(true);

    const early = await post(`/api/v1/cert/acme/orders/${orderId}/advance`, {});
    expect(await early.json()).toMatchObject({ status: 'dns_present', pending: true });
    expect(transportCalls.filter((call) => call[0]!.includes('/acme/challenge/'))).toHaveLength(0);

    await testDb.db.execute('UPDATE cert_acme_orders SET updated_at=updated_at-60 WHERE id=?', [orderId]);
    const second = await post(`/api/v1/cert/acme/orders/${orderId}/advance`, {});
    expect(second.status).toBe(200);
    const secondPass = await second.json() as { status: string; done: boolean; certificateOrderId: number; steps: string[] };
    expect(secondPass.status).toBe('issued');
    expect(secondPass.done).toBe(true);
    expect(secondPass.steps).toEqual(['通知 CA 验证', '轮询授权', '清理 challenge TXT', '请求签发', '保存证书']);
    expect(dnsRecordPresent).toBe(false);
    expect(await testDb.db.query('SELECT status FROM cert_acme_orders WHERE id=?', [orderId])).toEqual([{ status: 'issued' }]);
    expect(await testDb.db.query('SELECT domain FROM cert_order_domains WHERE order_id=? ORDER BY sort', [secondPass.certificateOrderId]))
      .toEqual([{ domain: 'example.test' }]);
  });

  it('completes every authorization of a multi-domain order in one automated run', async () => {
    const now = Math.floor(Date.now() / 1000);
    const secondCipher = await encrypt(JSON.stringify({ apikey: 'second-zone-token' }), appKey, 'dns-account/5');
    await testDb.db.execute(
      `INSERT INTO dns_accounts (id,type,name,config_cipher,created_at,updated_at) VALUES (5,'cloudflare','second-account',?,?,?)`,
      [secondCipher, now, now],
    );
    await testDb.db.execute(
      `INSERT INTO dns_domains (id,account_id,name,third_id,record_count,created_at,updated_at)
       VALUES (2,5,'second.test','zone-second',0,?,?)`, [now, now],
    );
    const accountId = await createReadyStagingAccount();
    const created = await post('/api/v1/cert/acme/orders', { accountId, domains: ['example.test', 'second.test'] });
    expect(created.status).toBe(200);
    const order = await created.json() as { id: number };

    let passes = 0;
    let result: { done: boolean; manual: boolean; status: string } | null = null;
    for (let round = 0; round < 8; round += 1) {
      passes += 1;
      const response = await post(`/api/v1/cert/acme/orders/${order.id}/advance`, {});
      expect(response.status, JSON.stringify(await response.clone().json())).toBe(200);
      result = await response.json() as { done: boolean; manual: boolean; status: string };
      if (result.done || result.manual) break;
      await testDb.db.execute('UPDATE cert_acme_orders SET updated_at=updated_at-60 WHERE id=?', [order.id]);
    }
    expect(passes).toBeLessThanOrEqual(4);
    expect(result).toMatchObject({ done: true, status: 'issued' });
    const issuedOrders = await testDb.db.query<{ id: number }>("SELECT id FROM cert_orders WHERE source='acme'");
    expect(issuedOrders).toHaveLength(1);
    expect(await testDb.db.query('SELECT domain FROM cert_order_domains WHERE order_id=? ORDER BY sort', [issuedOrders[0]!.id]))
      .toEqual([{ domain: 'example.test' }, { domain: 'second.test' }]);
    expect(dnsRecordPresent).toBe(false);
    expect(secondDnsRecordPresent).toBe(false);
  });

  it('accepts CA authorizations that arrive in a different order than the requested identifiers', async () => {
    const now = Math.floor(Date.now() / 1000);
    const secondCipher = await encrypt(JSON.stringify({ apikey: 'second-zone-token' }), appKey, 'dns-account/5');
    await testDb.db.execute(
      `INSERT INTO dns_accounts (id,type,name,config_cipher,created_at,updated_at) VALUES (5,'cloudflare','second-account',?,?,?)`,
      [secondCipher, now, now],
    );
    await testDb.db.execute(
      `INSERT INTO dns_domains (id,account_id,name,third_id,record_count,created_at,updated_at)
       VALUES (2,5,'second.test','zone-second',0,?,?)`, [now, now],
    );
    // CA 把第二项域名放在第一个 authorization 返回。
    reverseAuthzOrder = true;
    const accountId = await createReadyStagingAccount();
    const created = await post('/api/v1/cert/acme/orders', { accountId, domains: ['example.test', 'second.test'] });
    expect(created.status).toBe(200);
    const order = await created.json() as { id: number };

    for (const step of ['place', 'authorize', 'add-dns']) {
      const response = await post(`/api/v1/cert/acme/orders/${order.id}/${step}`, {});
      expect(response.status, `${step}: ${JSON.stringify(await response.clone().json())}`).toBe(200);
    }
    expect(dnsWrites[0]).toMatchObject({ zone: 'zone-second', name: '_acme-challenge.second.test' });
    expect(secondDnsRecordPresent).toBe(true);

    let result: { done: boolean; manual: boolean; status: string } | null = null;
    for (let round = 0; round < 8; round += 1) {
      const response = await post(`/api/v1/cert/acme/orders/${order.id}/advance`, {});
      expect(response.status, JSON.stringify(await response.clone().json())).toBe(200);
      result = await response.json() as { done: boolean; manual: boolean; status: string };
      if (result.done || result.manual) break;
      await testDb.db.execute('UPDATE cert_acme_orders SET updated_at=updated_at-60 WHERE id=?', [order.id]);
    }
    expect(result).toMatchObject({ done: true, status: 'issued' });
    expect(dnsRecordPresent).toBe(false);
    expect(secondDnsRecordPresent).toBe(false);
  });

  it('keeps the failing reason when a job is cancelled and lets it be retried', async () => {
    const accountId = await createReadyStagingAccount();
    const orderId = await createDraftOrder(accountId);
    expect((await post(`/api/v1/cert/acme/orders/${orderId}/place`, {})).status).toBe(200);
    await testDb.db.execute(
      "UPDATE cert_acme_orders SET status='failed',last_error='ACME_AUTHORIZATION_MISMATCH' WHERE id=?", [orderId],
    );

    const cancelled = await post(`/api/v1/cert/acme/orders/${orderId}/cancel`, {});
    expect(cancelled.status).toBe(200);
    expect(await cancelled.json()).toMatchObject({
      status: 'cancelled', previousStatus: 'failed', lastError: 'ACME_AUTHORIZATION_MISMATCH',
    });
    expect(await testDb.db.query('SELECT status,last_error FROM cert_acme_orders WHERE id=?', [orderId]))
      .toEqual([{ status: 'cancelled', last_error: 'ACME_AUTHORIZATION_MISMATCH' }]);
    expect(await testDb.db.query<{ detail: string }>(
      "SELECT detail FROM audit_logs WHERE action='cert.acme.order.cancel'",
    )).toEqual([{ detail: 'local cancellation from failed; last error ACME_AUTHORIZATION_MISMATCH' }]);

    const retried = await post(`/api/v1/cert/acme/orders/${orderId}/retry`, {});
    expect(retried.status).toBe(200);
    expect(await retried.json()).toMatchObject({ status: 'draft', previousStatus: 'cancelled' });
    expect(await listIssuance(orderId)).toMatchObject({ status: 'draft', lastError: null, authorizationTotal: 0 });
    expect(await testDb.db.query<{ detail: string }>(
      "SELECT detail FROM audit_logs WHERE action='cert.acme.order.retry'",
    )).toEqual([{ detail: 'retry from cancelled after ACME_AUTHORIZATION_MISMATCH' }]);

    let result: { done: boolean; manual: boolean; status: string } | null = null;
    for (let round = 0; round < 8; round += 1) {
      const response = await post(`/api/v1/cert/acme/orders/${orderId}/advance`, {});
      expect(response.status, JSON.stringify(await response.clone().json())).toBe(200);
      result = await response.json() as { done: boolean; manual: boolean; status: string };
      if (result.done || result.manual) break;
      await testDb.db.execute('UPDATE cert_acme_orders SET updated_at=updated_at-60 WHERE id=?', [orderId]);
    }
    expect(result).toMatchObject({ done: true, status: 'issued' });

    const again = await post(`/api/v1/cert/acme/orders/${orderId}/retry`, {});
    expect(again.status).toBe(409);
    expect(await again.json()).toMatchObject({ reason: 'ACME_RETRY_NOT_AVAILABLE' });
  });

  it('stops the automated run on a state that needs manual DNS reconciliation', async () => {
    const accountId = await createReadyStagingAccount();
    const orderId = await createDraftOrder(accountId);
    await testDb.db.execute(
      "UPDATE cert_acme_orders SET status='dns_outcome_unknown',last_error='DNS_CHALLENGE_CREATE_OUTCOME_UNKNOWN' WHERE id=?", [orderId],
    );
    const before = transportCalls.length;
    const response = await post(`/api/v1/cert/acme/orders/${orderId}/advance`, {});
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      status: 'dns_outcome_unknown', manual: true, done: false, pending: false, steps: [],
    });
    expect(transportCalls.length).toBe(before);
  });

  it('cleans the leftover challenge TXT of a failed order before stopping', async () => {
    const accountId = await createReadyStagingAccount();
    const orderId = await createDraftOrder(accountId);
    for (const step of ['place','authorize','add-dns']) {
      expect((await post(`/api/v1/cert/acme/orders/${orderId}/${step}`, {})).status, step).toBe(200);
    }
    expect(dnsRecordPresent).toBe(true);
    await testDb.db.execute("UPDATE cert_acme_orders SET status='failed',last_error='ACME_AUTHORIZATION_FAILED' WHERE id=?", [orderId]);
    const response = await post(`/api/v1/cert/acme/orders/${orderId}/advance`, {});
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ status: 'failed', manual: true, steps: ['清理遗留 TXT'] });
    expect(dnsRecordPresent).toBe(false);
  });

  it('advances a started issuance from /cron so the browser does not have to stay open', async () => {
    const config = await (await app.request('https://panel.example/api/v1/system/cron', { headers: { cookie } }, environment(bindings, platform)))
      .json() as { key: string };
    const enabled = await app.request('https://panel.example/api/v1/system/cron', {
      method: 'PUT', headers: { 'content-type': 'application/json', cookie, 'X-CSRF-Token': csrf },
      body: JSON.stringify({ enabled: true }),
    }, environment(bindings, platform));
    expect(enabled.status).toBe(200);
    const cron = () => app.request(`https://panel.example/cron?key=${config.key}`, {}, environment(bindings, platform));

    const accountId = await createReadyStagingAccount();
    const orderId = await createDraftOrder(accountId);
    const orderStatus = async () => (await testDb.db.query<{ status: string }>('SELECT status FROM cert_acme_orders WHERE id=?', [orderId]))[0]!.status;

    expect(await (await cron()).text()).toBe('success!');
    expect(await orderStatus()).toBe('draft');

    expect((await post(`/api/v1/cert/acme/orders/${orderId}/place`, {})).status).toBe(200);
    expect(await (await cron()).text()).toBe('success!');
    expect(await orderStatus()).toBe('dns_present');
    expect(dnsRecordPresent).toBe(true);

    await cron();
    expect(transportCalls.filter((call) => call[0]!.includes('/acme/challenge/'))).toHaveLength(0);

    await testDb.db.execute('UPDATE cert_acme_orders SET updated_at=updated_at-60 WHERE id=?', [orderId]);
    for (let round = 0; round < 6 && await orderStatus() !== 'issued'; round += 1) {
      expect(await (await cron()).text()).toBe('success!');
      await testDb.db.execute('UPDATE cert_acme_orders SET updated_at=updated_at-60 WHERE id=?', [orderId]);
    }
    expect(await orderStatus()).toBe('issued');
    expect(dnsRecordPresent).toBe(false);
  });

  it('leaves an issuance that needs manual DNS reconciliation untouched by cron', async () => {
    const accountId = await createReadyStagingAccount();
    const orderId = await createDraftOrder(accountId);
    await testDb.db.execute(
      "UPDATE cert_acme_orders SET status='dns_outcome_unknown',last_error='DNS_CHALLENGE_CREATE_OUTCOME_UNKNOWN' WHERE id=?", [orderId],
    );
    const before = transportCalls.length;
    expect(await executeCertificateIssuance(bindings, testDb.db)).toMatchObject({ processed: false });
    expect(transportCalls.length).toBe(before);
    expect(await testDb.db.query('SELECT status FROM cert_acme_orders WHERE id=?', [orderId]))
      .toEqual([{ status: 'dns_outcome_unknown' }]);
  });

  it('persists each ACME phase, cleans its exact TXT record, and stores an issued encrypted order', async () => {
    const createdAccount = await post('/api/v1/cert/acme/accounts', { email: 'admin@example.test', environment: 'staging' });
    expect(createdAccount.status).toBe(200);
    const account = await createdAccount.json() as { id: number; status: string };
    expect(account.status).toBe('pending_directory');

    const directory = await post(`/api/v1/cert/acme/accounts/${account.id}/directory`, {});
    expect(directory.status).toBe(200);
    expect(await directory.json()).toMatchObject({ status: 'pending_registration', termsOfService: 'https://letsencrypt.org/repository/' });
    expect((await post(`/api/v1/cert/acme/accounts/${account.id}/prepare-nonce`, {})).status).toBe(200);
    const registered = await post(`/api/v1/cert/acme/accounts/${account.id}/register`, { agreeToTerms: true });
    expect(registered.status).toBe(200);
    expect(await registered.json()).toMatchObject({ status: 'ready' });

    const orderCreated = await post('/api/v1/cert/acme/orders', {
      accountId: account.id, domains: ['example.test'],
    });
    expect(orderCreated.status).toBe(200);
    const order = await orderCreated.json() as { id: number; status: string };
    expect(order.status).toBe('draft');
    const placed = await post(`/api/v1/cert/acme/orders/${order.id}/place`, {});
    expect(placed.status, JSON.stringify({ response: await placed.clone().json(), state: await testDb.db.query('SELECT status,last_error FROM cert_acme_orders'), calls: transportCalls, simulatedCaError })).toBe(200);
    expect((await post(`/api/v1/cert/acme/orders/${order.id}/authorize`, {})).status).toBe(200);
    expect((await post(`/api/v1/cert/acme/orders/${order.id}/add-dns`, {})).status).toBe(200);
    expect(dnsRecordPresent).toBe(true);
    expect((await post(`/api/v1/cert/acme/orders/${order.id}/trigger`, {})).status).toBe(200);
    expect((await post(`/api/v1/cert/acme/orders/${order.id}/poll-authorization`, {})).status).toBe(200);
    const cleanup = await post(`/api/v1/cert/acme/orders/${order.id}/cleanup-dns`, {});
    expect(cleanup.status).toBe(200);
    expect(dnsRecordPresent).toBe(false);
    expect(await cleanup.json()).toMatchObject({ status: 'ready_to_finalize' });
    const finalized = await post(`/api/v1/cert/acme/orders/${order.id}/finalize`, {});
    expect(finalized.status, JSON.stringify({ response: await finalized.clone().json(), state: await testDb.db.query('SELECT status,last_error FROM cert_acme_orders'), calls: transportCalls, simulatedCaError })).toBe(200);
    const issued = await post(`/api/v1/cert/acme/orders/${order.id}/fetch-certificate`, {});
    expect(issued.status).toBe(200);
    const result = await issued.json() as { certificateOrderId: number; status: string };
    expect(result.status).toBe('issued');

    const orders = await app.request('https://panel.example/api/v1/cert/orders', { headers: { cookie } }, environment(bindings, 'local'));
    const listing = await orders.json() as { items: { id: number; source: string; domains: string[] }[] };
    expect(listing.items).toEqual([expect.objectContaining({ id: result.certificateOrderId, source: 'acme', domains: ['example.test'] })]);
    const audit = await testDb.db.query<{ action: string; detail: string }>(
      "SELECT action,detail FROM audit_logs WHERE action LIKE 'cert.acme.%' ORDER BY id",
    );
    expect(audit.map((row) => row.action)).toEqual([
      'cert.acme.account.create', 'cert.acme.account.register', 'cert.acme.order.create',
      'cert.acme.order.placed', 'cert.acme.dns.create', 'cert.acme.dns.cleanup', 'cert.acme.order.issued',
    ]);
    expect(JSON.stringify(audit)).not.toContain('dns01-test-token');
    const stored = await testDb.db.query<{ private_key_cipher: string; fullchain_cipher: string }>(
      'SELECT private_key_cipher,fullchain_cipher FROM cert_orders WHERE id=?', [result.certificateOrderId],
    );
    expect(stored[0]!.private_key_cipher).not.toContain('BEGIN RSA PRIVATE KEY');
    expect(stored[0]!.fullchain_cipher).not.toContain('BEGIN CERTIFICATE');
  });

  it('does not overwrite a fresh in-flight replay nonce and recovers only stale claims', async () => {
    const created = await post('/api/v1/cert/acme/accounts', { email: 'admin@example.test', environment: 'staging' });
    const account = await created.json() as { id: number };
    await post(`/api/v1/cert/acme/accounts/${account.id}/directory`, {});
    await post(`/api/v1/cert/acme/accounts/${account.id}/prepare-nonce`, {});
    await testDb.db.execute(
      'UPDATE cert_acme_accounts SET replay_nonce=NULL,claimed_nonce=?,claimed_at=?,updated_at=? WHERE id=?',
      ['in-flight-test-nonce', Math.floor(Date.now() / 1000), Math.floor(Date.now() / 1000), account.id],
    );
    const beforeFresh = transportCalls.length;
    const freshClaim = await post(`/api/v1/cert/acme/accounts/${account.id}/prepare-nonce`, {});
    expect(freshClaim.status).toBe(409);
    expect(transportCalls.length).toBe(beforeFresh);
    expect(await testDb.db.query<{ claimed_nonce: string }>('SELECT claimed_nonce FROM cert_acme_accounts WHERE id=?', [account.id]))
      .toEqual([{ claimed_nonce: 'in-flight-test-nonce' }]);

    await testDb.db.execute(
      'UPDATE cert_acme_accounts SET claimed_at=?,updated_at=? WHERE id=?',
      [Math.floor(Date.now() / 1000) - 61, Math.floor(Date.now() / 1000) - 61, account.id],
    );
    const staleClaim = await post(`/api/v1/cert/acme/accounts/${account.id}/prepare-nonce`, {});
    expect(staleClaim.status).toBe(200);
    expect(await testDb.db.query<{ claimed_nonce: string | null; replay_nonce: string | null }>(
      'SELECT claimed_nonce,replay_nonce FROM cert_acme_accounts WHERE id=?', [account.id],
    )).toEqual([{ claimed_nonce: null, replay_nonce: expect.stringMatching(/^nonce-/) }]);
  });

  it('requires explicit live-CA confirmation and admin session access', async () => {
    const live = await post('/api/v1/cert/acme/accounts', {
      email: 'admin@example.test', environment: 'production', confirmProduction: false,
    });
    expect(live.status).toBe(400);
    expect(await live.json()).toMatchObject({ reason: 'ACME_PRODUCTION_CONFIRMATION_REQUIRED' });
    const badTerms = await post('/api/v1/cert/acme/accounts', { email: 'admin@example.test', environment: 'staging' });
    const account = await badTerms.json() as { id: number };
    await post(`/api/v1/cert/acme/accounts/${account.id}/directory`, {});
    const missingNonce = await post(`/api/v1/cert/acme/accounts/${account.id}/register`, { agreeToTerms: true });
    expect(missingNonce.status).toBe(409);
    expect(await missingNonce.json()).toMatchObject({ reason: 'ACME_NONCE_REQUIRED' });
    await testDb.db.execute('UPDATE users SET level=1 WHERE id=1');
    const denied = await post('/api/v1/cert/acme/accounts', { email: 'user@example.test', environment: 'staging' });
    expect(denied.status).toBe(403);
  });

  it('deletes an account only when it is idle and not referenced by issuance tasks', async () => {
    const accountId = await createReadyStagingAccount();

    await testDb.db.execute(
      "UPDATE cert_acme_accounts SET claimed_nonce='test-claim', claimed_at=? WHERE id=?",
      [Math.floor(Date.now() / 1000), accountId],
    );
    const inFlight = await remove(`/api/v1/cert/acme/accounts/${accountId}`);
    expect(inFlight.status).toBe(409);
    expect(await inFlight.json()).toMatchObject({ reason: 'ACME_REQUEST_IN_FLIGHT' });

    await testDb.db.execute('UPDATE cert_acme_accounts SET claimed_nonce=NULL, claimed_at=NULL WHERE id=?', [accountId]);
    const orderId = await createDraftOrder(accountId);
    const referenced = await remove(`/api/v1/cert/acme/accounts/${accountId}`);
    expect(referenced.status).toBe(409);
    expect(await referenced.json()).toMatchObject({ reason: 'ACME_ACCOUNT_IN_USE' });

    await post(`/api/v1/cert/acme/orders/${orderId}/cancel`, {});
    const deleted = await remove(`/api/v1/cert/acme/accounts/${accountId}`);
    expect(deleted.status).toBe(200);
    expect(await testDb.db.query('SELECT id FROM cert_acme_accounts WHERE id=?', [accountId])).toEqual([]);
    expect(await testDb.db.query('SELECT id FROM cert_acme_orders WHERE account_id=?', [accountId])).toEqual([]);
    expect(await testDb.db.query<{ action: string }>(
      'SELECT action FROM audit_logs WHERE target=? ORDER BY id DESC LIMIT 1', [String(accountId)],
    )).toEqual([{ action: 'cert.acme.account.delete' }]);
    expect((await remove(`/api/v1/cert/acme/accounts/${accountId}`)).status).toBe(404);
  });

  it('renews an auto-enabled certificate end to end without a browser session', async () => {
    const accountId = await createReadyStagingAccount();
    const orderId = await createDraftOrder(accountId);
    for (const step of ['place', 'authorize', 'add-dns', 'trigger', 'poll-authorization', 'cleanup-dns', 'finalize', 'fetch-certificate']) {
      const result = await post(`/api/v1/cert/acme/orders/${orderId}/${step}`, {});
      expect(result.status, step).toBe(200);
    }
    const source = await testDb.db.query<{ cert_order_id: number }>('SELECT cert_order_id FROM cert_acme_orders WHERE id=?', [orderId]);
    const certificateOrderId = source[0]!.cert_order_id;
    await testDb.db.execute('UPDATE cert_orders SET is_auto=1,expires_at=? WHERE id=?', [Math.floor(Date.now() / 1000) - 60, certificateOrderId]);

    let renewalId: number | null = null;
    for (let attempt = 0; attempt < 12; attempt += 1) {
      await testDb.db.execute(
        "UPDATE cert_acme_orders SET updated_at=updated_at-120 WHERE renewal_of IS NOT NULL AND status='dns_present'",
      );
      const result = await executeCertificateRenewal(bindings, testDb.db);
      const rows = await testDb.db.query<{ id: number; status: string }>(
        'SELECT id,status FROM cert_acme_orders WHERE renewal_of=? ORDER BY id DESC LIMIT 1', [certificateOrderId],
      );
      if (rows[0]) {
        renewalId = rows[0].id;
        if (rows[0].status === 'issued' || rows[0].status === 'failed') break;
      } else if (!result.processed) {
        break;
      }
    }

    expect(renewalId).toBeGreaterThan(0);
    const renewal = await testDb.db.query<{ status: string; cert_order_id: number }>(
      'SELECT status,cert_order_id FROM cert_acme_orders WHERE id=?', [renewalId],
    );
    expect(renewal[0]!.status).toBe('issued');
    const renewed = await testDb.db.query<{ id: number; is_auto: number; renewed_from: number; expires_at: number }>(
      'SELECT id,is_auto,renewed_from,expires_at FROM cert_orders WHERE renewed_from=?', [certificateOrderId],
    );
    expect(renewed).toHaveLength(1);
    expect(renewed[0]).toMatchObject({ is_auto: 1, renewed_from: certificateOrderId });
    expect(renewed[0]!.id).toBe(renewal[0]!.cert_order_id);
    expect(renewed[0]!.expires_at).toBeGreaterThan(Math.floor(Date.now() / 1000));
  });
});
