const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const contractLink = require('../contract-link');
const { AppServer, ADMIN_TOKEN, ROOT } = require('../test-support/app-server');

const server = new AppServer();
const get = (url, headers) => server.get(url, headers);
const lastAudit = (action) => server.lastAudit(action);
const admin = { Authorization: `Bearer ${ADMIN_TOKEN}` };
let db, booking;

before(async () => {
  await server.start();
  db = server.db;
  // Buchung ueber die echte Route: nur so ist belegt, dass sie einen Token vergibt
  booking = await server.book(server.addLocation());
});

after(() => server.cleanup());

test('neue Buchung bekommt einen contract_token (32 Byte Hex), getrennt vom Kuendigungs-Token', () => {
  assert.match(booking.contract_token, /^[0-9a-f]{64}$/);
  assert.notStrictEqual(booking.contract_token, booking.cancellation_token);
});

test('Nummern-Routen ohne Login: 401, auch fuer unbekannte und ungueltige Nummern', async () => {
  for (const route of ['contract', 'contract-preview']) {
    for (const id of [booking.id, 99999, 'abc']) {
      const res = await get(`/api/${route}/${id}`);
      assert.strictEqual(res.status, 401, `${route}/${id}`);
      assert.ok(!(await res.text()).includes('Mustermann'));
    }
  }
});

test('Nummern-Routen mit Login: Vertrag, unbekannte Nummer 404', async () => {
  const preview = await get(`/api/contract-preview/${booking.id}`, admin);
  assert.strictEqual(preview.status, 200);
  assert.ok((await preview.text()).includes('Mustermann'));

  const pdf = await get(`/api/contract/${booking.id}`, admin);
  assert.strictEqual(pdf.status, 200);
  assert.strictEqual(pdf.headers.get('content-type'), 'application/pdf');
  assert.strictEqual(Buffer.from(await pdf.arrayBuffer()).subarray(0, 5).toString(), '%PDF-');

  assert.strictEqual((await get('/api/contract/99999', admin)).status, 404);
  assert.strictEqual((await get('/api/contract-preview/99999', admin)).status, 404);
});

test('Token-Routen mit gueltigem Token: Vertrag ohne Login', async () => {
  const preview = await get(`/api/contract-preview/t/${booking.contract_token}`);
  assert.strictEqual(preview.status, 200);
  assert.ok((await preview.text()).includes('Mustermann'));

  const pdf = await get(`/api/contract/t/${booking.contract_token}`);
  assert.strictEqual(pdf.status, 200);
  assert.strictEqual(Buffer.from(await pdf.arrayBuffer()).subarray(0, 5).toString(), '%PDF-');

  for (const res of [preview, pdf]) {
    assert.strictEqual(res.headers.get('cache-control'), 'private, no-store');
    assert.strictEqual(res.headers.get('referrer-policy'), 'no-referrer');
    assert.match(res.headers.get('x-robots-tag'), /noindex/);
    assert.match(res.headers.get('content-security-policy'), /script-src 'none'/);
  }
});

test('Token-Routen mit falschem Token: 404 ohne weitere Auskunft', async () => {
  const wrong = ['0'.repeat(64), 'abc', String(booking.id), booking.cancellation_token, '%27%20OR%201=1'];
  for (const route of ['contract', 'contract-preview']) {
    const bodies = new Set();
    for (const token of wrong) {
      const res = await get(`/api/${route}/t/${token}`);
      assert.strictEqual(res.status, 404, `${route}/t/${token}`);
      bodies.add(await res.text());
    }
    // Falsches Format und unbekannter Token sind von aussen nicht unterscheidbar
    assert.strictEqual(bodies.size, 1);
  }
});

test('Audit: Vorschau und PDF mit Client-IP aus X-Forwarded-For, ohne Token', async () => {
  await get(`/api/contract-preview/t/${booking.contract_token}`, { 'X-Forwarded-For': '203.0.113.7' });
  const viewed = lastAudit('contract_viewed');
  assert.strictEqual(viewed.entity_id, booking.id);
  assert.strictEqual(viewed.ip_address, '203.0.113.7');
  assert.deepStrictEqual(JSON.parse(viewed.metadata), { via: 'token' });

  await get(`/api/contract/t/${booking.contract_token}`, { 'X-Forwarded-For': '203.0.113.8' });
  assert.strictEqual(lastAudit('pdf_generated').ip_address, '203.0.113.8');

  await get(`/api/contract-preview/${booking.id}`, admin);
  const byAdmin = lastAudit('contract_viewed');
  assert.strictEqual(byAdmin.actor, 'admin');
  assert.deepStrictEqual(JSON.parse(byAdmin.metadata), { via: 'login' });

  const leaked = db.prepare('SELECT COUNT(*) AS n FROM audit_log WHERE metadata LIKE ?')
    .get(`%${booking.contract_token}%`).n;
  assert.strictEqual(leaked, 0);
});

test('X-Forwarded-For: nur der Eintrag des lokalen Proxys zaehlt, vorangestellte Werte nicht', async () => {
  await get(`/api/contract-preview/t/${booking.contract_token}`, { 'X-Forwarded-For': '1.2.3.4, 203.0.113.9' });
  assert.strictEqual(lastAudit('contract_viewed').ip_address, '203.0.113.9');
});

test('Fehlerfall: feste Meldung, keine error.message nach aussen', async () => {
  // caution = Text laesst buildTemplateData mit "toFixed is not a function" scheitern
  db.prepare('UPDATE bookings SET caution = ? WHERE id = ?').run('kaputt', booking.id);
  try {
    for (const route of ['contract', 'contract-preview']) {
      const res = await get(`/api/${route}/t/${booking.contract_token}`);
      const text = await res.text();
      assert.strictEqual(res.status, 500);
      assert.ok(!/toFixed|is not a function/.test(text), text);
      assert.ok(text.includes('Der Vertrag konnte nicht geladen werden'), text);
    }
  } finally {
    db.prepare('UPDATE bookings SET caution = ? WHERE id = ?').run(booking.caution, booking.id);
  }
});

test('Admin-Liste liefert den contract_token nur mit Login', async () => {
  const list = await (await get('/api/admin/bookings', admin)).json();
  assert.match(booking.contract_token, /^[0-9a-f]{64}$/);
  assert.strictEqual(list.find(b => b.id === booking.id).contract_token, booking.contract_token);
  assert.strictEqual((await get('/api/admin/bookings')).status, 401);
});

test('Admin-Seite oeffnet Vertraege nur noch ueber den Token-Link', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'admin.html'), 'utf8');
  const urls = html.match(/\/api\/contract(-preview)?\/[^`'"]*/g) || [];
  assert.ok(urls.length > 0);
  for (const url of urls) assert.match(url, /^\/api\/contract(-preview)?\/t\//);
});

test('Mail zum abgeschlossenen Vertrag enthaelt den Token-Link', async () => {
  const sent = [];
  const resendPath = require.resolve('resend');
  const original = require.cache[resendPath];
  require.cache[resendPath] = {
    id: resendPath, filename: resendPath, loaded: true,
    exports: { Resend: class { constructor() { this.emails = { send: async (m) => sent.push(m) }; } } }
  };
  try {
    delete require.cache[require.resolve('../email')];
    await require('../email').sendContractCompleted(booking, Buffer.from('x'), null);
  } finally {
    delete require.cache[require.resolve('../email')];
    if (original) require.cache[resendPath] = original; else delete require.cache[resendPath];
  }
  assert.strictEqual(sent.length, 1);
  assert.ok(sent[0].html.includes(contractLink.contractPdfUrl(booking.contract_token)));
});

test('Slow-Log maskiert den Token', () => {
  assert.strictEqual(contractLink.maskContractToken(`/api/contract/t/${'a'.repeat(64)}`), '/api/contract/t/***');
  assert.strictEqual(contractLink.maskContractToken('/api/contract-preview/t/abc'), '/api/contract-preview/t/***');
  assert.strictEqual(contractLink.maskContractToken('/api/contract/15'), '/api/contract/15');
});
