const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const net = require('net');
const path = require('path');
const { spawn } = require('child_process');
const Database = require('better-sqlite3');
const contractLink = require('../contract-link');

// server-v2.js startet beim require() sofort und oeffnet <eigenes Verzeichnis>/stellplatz.db.
// Darum laeuft eine Kopie der App als eigener Prozess in einem Temp-Verzeichnis unter test/.
const ADMIN_TOKEN = 'test-admin-token';
const ROOT = path.join(__dirname, '..');
let dir, child, base, db, booking, output = '';

const freePort = () => new Promise((resolve, reject) => {
  const srv = net.createServer();
  srv.on('error', reject);
  srv.listen(0, '127.0.0.1', () => {
    const { port } = srv.address();
    srv.close(() => resolve(port));
  });
});

const SIGNATURE = `<svg xmlns="http://www.w3.org/2000/svg" width="300" height="100"><path d="${
  Array.from({ length: 30 }, (_, i) => `${i ? 'L' : 'M'} ${10 + i * 8} ${20 + (i % 5) * 12}`).join(' ')
}" stroke="#000"/></svg>`;

const get = (url, headers = {}) => fetch(base + url, { headers, redirect: 'manual' });
const admin = { Authorization: `Bearer ${ADMIN_TOKEN}` };
const lastAudit = (action) =>
  db.prepare('SELECT * FROM audit_log WHERE action = ? ORDER BY id DESC LIMIT 1').get(action);

before(async () => {
  dir = fs.mkdtempSync(path.join(__dirname, '.tmp-server-'));
  for (const file of fs.readdirSync(ROOT).filter(f => f.endsWith('.js'))) {
    fs.copyFileSync(path.join(ROOT, file), path.join(dir, file));
  }
  fs.mkdirSync(path.join(dir, 'public'));

  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  child = spawn(process.execPath, ['server-v2.js'], {
    cwd: dir,
    env: {
      PATH: process.env.PATH, PORT: String(port), ADMIN_TOKEN, JWT_SECRET: 'test-secret',
      BASE_URL: 'https://str.example.invalid',
      // Resend zeigt ins Leere: der Test verschickt keine Mails
      RESEND_API_KEY: 're_test', RESEND_BASE_URL: 'http://127.0.0.1:1'
    }
  });
  child.stdout.on('data', d => { output += d; });
  child.stderr.on('data', d => { output += d; });

  const deadline = Date.now() + 15000;
  for (;;) {
    try {
      if ((await fetch(`${base}/healthz`)).ok) break;
    } catch { /* Server startet noch */ }
    if (Date.now() > deadline) throw new Error(`Server startet nicht:\n${output}`);
    await new Promise(r => setTimeout(r, 50));
  }

  db = new Database(path.join(dir, 'stellplatz.db'));
  const companyId = db.prepare(`INSERT INTO companies (name, street, house_number, postal_code, city)
    VALUES ('Testfirma', 'Weg', '1', '12345', 'Ort')`).run().lastInsertRowid;
  const locationId = db.prepare(`INSERT INTO locations (name, address, category, company_id)
    VALUES ('Testplatz', 'Weg 1', 'outside', ?)`).run(companyId).lastInsertRowid;
  const vehicleTypeId = db.prepare('SELECT id FROM vehicle_types LIMIT 1').get().id;

  // Buchung ueber die echte Route anlegen: nur so ist belegt, dass sie einen Token vergibt
  const res = await fetch(`${base}/api/bookings`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      locationId, vehicleTypeId, category: 'outside', firstName: 'Erika', lastName: 'Mustermann',
      address: 'Musterweg 1', email: 'erika@example.invalid',
      startDate: '2027-01-01', endDate: '2027-12-31',
      customerSignatureImage: 'x', customerSignatureSVG: SIGNATURE, billingCycle: 'monthly'
    })
  });
  const body = await res.json();
  assert.strictEqual(body.success, true, JSON.stringify(body));
  booking = db.prepare('SELECT * FROM bookings WHERE id = ?').get(body.bookingId);
});

after(async () => {
  if (db) db.close();
  if (child && child.exitCode === null) {
    const exited = new Promise(r => child.once('exit', r));
    child.kill();
    await exited;
  }
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
});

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
