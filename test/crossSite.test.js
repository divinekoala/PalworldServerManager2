import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PasskeyStore } from '../src/passkeyStore.js';
import { createHttpServer, crossSiteRequest, SECURE_SESSION_COOKIE, SESSION_COOKIE } from '../src/httpServer.js';
import { hashPassword } from '../src/auth.js';

// Under one DuckDNS name the other sites are same-site, so SameSite=Lax no
// longer keeps their pages from posting with this site's cookie.
const SIBLING = 'https://fit.callumsstuff.duckdns.org';

function startServer(secureCookies) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'psm-xsite-'));
  const manager = Object.assign(new EventEmitter(), {
    getStatus() { return { state: 'OFF', players: 0 }; },
    start() { return { accepted: true }; },
    stop() { return { accepted: true }; },
    restart() { return { accepted: true }; },
  });
  const config = {
    auth: { passwordHash: hashPassword('pw'), sessionSecret: 's'.repeat(48), sessionTtlHours: 1 },
    web: { secureCookies },
    passkeys: { origin: '' },
    autoShutdown: { enabled: true, emptyMinutes: 15 },
    hostPower: { enabled: false },
  };
  const store = new PasskeyStore(path.join(dir, 'passkeys.json'));
  const server = createHttpServer(config, manager, { passkeys: store }).listen(0, '127.0.0.1');
  return { dir, server };
}

// node:http, not fetch: it sends Origin and Sec-Fetch-Site exactly as given.
function call(port, method, url, { body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request(
      { host: '127.0.0.1', port, method, path: url, headers: { host: `localhost:${port}`, 'content-type': 'application/json', ...headers } },
      (res) => {
        let text = '';
        res.on('data', (chunk) => { text += chunk; });
        res.on('end', () => resolve({ status: res.statusCode, setCookie: res.headers['set-cookie']?.[0] ?? '' }));
      }
    );
    req.on('error', reject);
    req.end(data);
  });
}

describe('cross-site requests', () => {
  let dir;
  let server;
  let port;
  let own;

  beforeEach(async () => {
    ({ dir, server } = startServer(false));
    await new Promise((resolve) => server.once('listening', resolve));
    port = server.address().port;
    own = `http://localhost:${port}`;
  });
  afterEach(async () => {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const login = async (headers) => {
    const res = await call(port, 'POST', '/api/login', { body: { password: 'pw' }, headers });
    return { status: res.status, cookie: res.setCookie.split(';')[0] };
  };

  test('a POST from another origin is refused, even with a session', async () => {
    const { cookie } = await login({ origin: own });
    assert.equal((await call(port, 'POST', '/api/start', { headers: { cookie, origin: SIBLING } })).status, 403);
    assert.equal((await call(port, 'PUT', '/api/settings', { body: {}, headers: { cookie, origin: SIBLING } })).status, 403);
  });

  test('a POST from its own origin works', async () => {
    const { cookie } = await login({ origin: own });
    assert.equal((await call(port, 'POST', '/api/start', { headers: { cookie, origin: own } })).status, 202);
  });

  test('a sign-in posted from another site is refused', async () => {
    assert.equal((await login({ origin: SIBLING })).status, 403);
    assert.equal((await call(port, 'POST', '/api/passkeys/login/options', { body: {}, headers: { origin: SIBLING } })).status, 403);
  });

  test('without Origin, Sec-Fetch-Site decides', async () => {
    const { cookie } = await login({});
    assert.equal((await call(port, 'POST', '/api/start', { headers: { cookie, 'sec-fetch-site': 'same-site' } })).status, 403);
    assert.equal((await call(port, 'POST', '/api/start', { headers: { cookie, 'sec-fetch-site': 'same-origin' } })).status, 202);
  });

  test('reads are not checked', async () => {
    assert.equal((await call(port, 'GET', '/api/status', { headers: { origin: SIBLING } })).status, 200);
  });
});

test('crossSiteRequest decides from the method, Origin and Sec-Fetch-Site', () => {
  const own = 'https://palworld.callumsstuff.duckdns.org';
  assert.equal(crossSiteRequest('GET', own, SIBLING, undefined), false);
  assert.equal(crossSiteRequest('delete', own, SIBLING, undefined), true);
  assert.equal(crossSiteRequest('POST', own, own.toUpperCase(), undefined), false);
  assert.equal(crossSiteRequest('POST', own, 'null', undefined), true);
  assert.equal(crossSiteRequest('POST', own, undefined, 'cross-site'), true);
  assert.equal(crossSiteRequest('POST', own, undefined, 'none'), false);
  assert.equal(crossSiteRequest('POST', own, undefined, undefined), false);
});

test('over HTTPS the session cookie is a __Host- cookie, and the old name no longer counts', async () => {
  const { dir, server } = startServer(true);
  await new Promise((resolve) => server.once('listening', resolve));
  const port = server.address().port;
  try {
    const res = await call(port, 'POST', '/api/login', { body: { password: 'pw' } });
    assert.equal(res.status, 200);
    assert.match(res.setCookie, new RegExp(`^${SECURE_SESSION_COOKIE}=`));
    assert.match(res.setCookie, /; Path=\//);
    assert.match(res.setCookie, /; Secure/);
    assert.doesNotMatch(res.setCookie, /Domain=/i);
    const value = res.setCookie.split(';')[0].split('=').slice(1).join('=');
    const me = async (name) => (await call(port, 'POST', '/api/start', { headers: { cookie: `${name}=${value}` } })).status;
    assert.equal(await me(SECURE_SESSION_COOKIE), 202);
    assert.equal(await me(SESSION_COOKIE), 401);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
