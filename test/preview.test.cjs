'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const { Script } = require('node:vm');
const createPreview = require('../preview.cjs');
let server, base;
const get = (url, options) => fetch(base + url, options);
const source = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
before(async () => {
  server = createPreview().listen(0, '127.0.0.1');
  await once(server, 'listening');
  base = 'http://127.0.0.1:' + server.address().port;
});
after(() => server.close());

test('All six pages load with local styles, unique IDs and complete navigation', async () => {
  const sprite = source('assets/icons.svg');
  for (const file of ['login', 'signup', 'forgot-password', 'reset-password', 'admin', 'superadmin']) {
    const res = await get('/' + file + '.html');
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.match(html, /assets\/portal.css/);
    assert.match(html, /Makeni Central/);
    const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);
    assert.equal(new Set(ids).size, ids.length, file);
    for (const [, target] of html.matchAll(/data-page="([^"]+)"/g)) {
      assert.ok(ids.includes((file === 'admin' ? 'page-' : 'section-') + target), target);
    }
    for (const [, icon] of html.matchAll(/icons.svg#([^"]+)"/g))
      assert.ok(sprite.includes('id="' + icon + '"'), icon);
  }
});
test('Dashboard data includes the calendar, community, fund and role information', async () => {
  const read = async (route) => (await get('/api/' + route)).json();
  assert.equal((await read('auth/me')).role, 'superadmin');
  assert.ok((await read('fund')).goal > 0);
  for (const route of [
    'events',
    'visits?upcoming=true',
    'donations',
    'discussions',
    'announcements',
    'superadmin/admins',
  ]) {
    assert.ok((await read(route)).length > 0, route);
  }
  const audit = await read('superadmin/audit?action=CREATE_EVENT');
  assert.ok(audit.logs.length && audit.logs.every((log) => log.action === 'CREATE_EVENT'));
});
test('Preview labels its samples and prevents changes', async () => {
  const root = await (await get('/')).text();
  assert.match(root, /Explore the dashboard/);
  assert.doesNotMatch(root, /<input(?! disabled)/);
  assert.match(await (await get('/admin.html')).text(), /Read-only preview/);
  for (const method of ['POST', 'DELETE', 'PATCH', 'PUT']) {
    assert.equal((await get('/api/announcements', { method })).status, 405);
  }
  for (const url of [
    '/server.js',
    '/preview.cjs',
    '/.env',
    '/node_modules/express/index.js',
    '/package.json',
  ]) {
    assert.equal((await get(url)).status, 404, url);
  }
});
test('Both sets of browser scripts parse, and preview storage is isolated', async () => {
  for (const file of ['admin.js', 'superadmin.js', 'assets/auth.js', 'assets/portal.js']) {
    const live = source(file);
    const demo = await (await get('/' + file)).text();
    new Script(live);
    new Script(demo);
    assert.doesNotMatch(live, /sampleStore/);
    assert.doesNotMatch(demo, /localStorage\./);
  }
});
test('Local typography, brand artwork, styles and icons are present', async () => {
  for (const file of [
    'assets/icons.svg',
    'assets/mark.png',
    'assets/favicon.png',
    'assets/dawn.webp',
    'assets/dawn-sm.webp',
    'assets/portal.css',
    'fonts/dm-sans.woff2',
    'fonts/newsreader.woff2',
    'fonts/newsreader-italic.woff2',
  ]) {
    const r = await get('/' + file);
    assert.ok(r.ok && (await r.arrayBuffer()).byteLength > 128, file);
  }
});
