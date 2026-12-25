const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { normalizeIp } = require('../client-ip');
const { AppServer, ADMIN_TOKEN, ROOT, SIGNATURE } = require('../test-support/app-server');

const ACCESS_CODE = '4711#geheim';
const XSS = '<script>alert(1)</script>';
const server = new AppServer();
const admin = { Authorization: `Bearer ${ADMIN_TOKEN}` };
let db, locationId, booking;

before(async () => {
  await server.start();
  db = server.db;
  locationId = server.addLocation({ accessCode: ACCESS_CODE });
  booking = await server.book(locationId, {}, { 'X-Forwarded-For': '1.2.3.4:5678' });
});

after(() => server.cleanup());

// Die Kuendigung rechnet mit ISO-Datum, die Buchungsroute speichert end_date als Date-Text
const setIsoEndDate = (id) => db.prepare("UPDATE bookings SET end_date = '2027-12-31' WHERE id = ?").run(id);

// ---------- Zugangscode ----------

test('/api/locations ohne Login: feste Spalten, kein access_code', async () => {
  const res = await server.get('/api/locations');
  assert.strictEqual(res.status, 200);
  const text = await res.text();
  assert.ok(!text.includes('access_code') && !text.includes(ACCESS_CODE), text);
  assert.deepStrictEqual(Object.keys(JSON.parse(text)[0]).sort(),
    ['address', 'building_specification', 'category', 'company_id', 'company_name', 'id', 'name']);
});

test('andere oeffentliche Routen geben den Zugangscode nicht aus', async () => {
  const invite = await (await server.post('/api/admin/invite-tokens', { location_id: locationId }, admin)).json();
  assert.strictEqual(invite.success, true);
  setIsoEndDate(booking.id);
  db.prepare("UPDATE bookings SET status = 'completed' WHERE id = ?").run(booking.id);
  const responses = [
    await server.get(`/api/pricing/${locationId}`),
    await server.get(`/api/availability?location_id=${locationId}&from=2027-01-01&to=2027-02-01`),
    await server.get(`/api/invite/${invite.token}`),
    await server.post(`/api/cancellation/${booking.cancellation_token}/verify`, { identifier: 'Mustermann' })
  ];
  db.prepare("UPDATE bookings SET status = ? WHERE id = ?").run(booking.status, booking.id);
  for (const res of responses) {
    const text = await res.text();
    assert.strictEqual(res.status, 200, text);
    assert.ok(!text.includes('access_code') && !text.includes(ACCESS_CODE), text);
  }
});

test('Zugangscode bleibt im Vertrag (Token-Vorschau) und im Admin mit Login', async () => {
  const preview = await server.get(`/api/contract-preview/t/${booking.contract_token}`);
  assert.ok((await preview.text()).includes(`Code: ${ACCESS_CODE}`));

  const list = await (await server.get('/api/admin/locations', admin)).json();
  assert.strictEqual(list.find(l => l.id === locationId).access_code, ACCESS_CODE);
  assert.strictEqual((await server.get('/api/admin/locations')).status, 401);
});

// ---------- Besucher-IP ----------

test('normalizeIp entfernt den Port bei IPv4 und IPv6', () => {
  const cases = {
    '1.2.3.4:5678': '1.2.3.4', '1.2.3.4': '1.2.3.4',
    '[2001:db8::1]:5678': '2001:db8::1', '[2001:db8::1]': '2001:db8::1', '2001:db8::1': '2001:db8::1',
    '2001:db8:0:0:0:0:0:1:5678': '2001:db8:0:0:0:0:0:1',
    '::ffff:1.2.3.4': '::ffff:1.2.3.4', '::1': '::1',
    'quatsch:80': 'unknown', '<script>': 'unknown', '': 'unknown'
  };
  for (const [input, expected] of Object.entries(cases)) assert.strictEqual(normalizeIp(input), expected, input);
  assert.strictEqual(normalizeIp(undefined), 'unknown');
});

test('Buchung, Vermieter-Unterschrift, Kuendigung und Audit speichern die IP ohne Port', async () => {
  const v6 = { 'X-Forwarded-For': '[2001:db8::7]:4444' };
  assert.strictEqual(booking.customer_signer_ip, '1.2.3.4');
  assert.strictEqual(server.lastAudit('booking_created').ip_address, '1.2.3.4');

  const other = await server.book(locationId, {}, v6);
  assert.strictEqual(other.customer_signer_ip, '2001:db8::7');

  const signature = { signatureImage: 'x', signatureSVG: SIGNATURE };
  const signed = await server.post(`/api/admin/bookings/${other.id}/sign-owner`, signature, { ...admin, ...v6 });
  assert.strictEqual(signed.status, 200);
  assert.strictEqual(db.prepare('SELECT owner_signer_ip AS ip FROM bookings WHERE id = ?').get(other.id).ip, '2001:db8::7');
  assert.strictEqual(server.lastAudit('owner_signed').ip_address, '2001:db8::7');

  setIsoEndDate(other.id);
  const cancelled = await server.post(`/api/cancellation/${other.cancellation_token}/submit`,
    { identifier: 'Mustermann', ...signature }, v6);
  assert.strictEqual(cancelled.status, 200);
  assert.strictEqual(
    db.prepare('SELECT signer_ip AS ip FROM contract_cancellations WHERE booking_id = ?').get(other.id).ip, '2001:db8::7');
});

test('Rate-Limit zaehlt je IP, unabhaengig vom Port, und ohne Validierungsfehler im Journal', async () => {
  const remaining = async (xff) =>
    Number((await server.get('/api/locations', { 'X-Forwarded-For': xff })).headers.get('x-ratelimit-remaining'));
  for (const [a, b, other] of [
    ['198.51.100.1:1111', '198.51.100.1:2222', '198.51.100.2:1111'],
    ['[2001:db8::a]:1111', '[2001:db8::a]:2222', '[2001:db8::b]:1111']
  ]) {
    const first = await remaining(a);
    assert.strictEqual(await remaining(b), first - 1);
    assert.strictEqual(await remaining(other), first);
  }

  const statuses = [];
  for (let port = 1; port <= 6; port++) {
    const res = await server.post('/api/admin/auth/login', { token: 'falsch' }, { 'X-Forwarded-For': `198.51.100.9:${port}` });
    statuses.push(res.status);
  }
  assert.deepStrictEqual(statuses, [401, 401, 401, 401, 401, 429]);
  assert.ok(!/ERR_ERL/.test(server.output), server.output);
});

// ---------- HTML-Ausgabe ----------

// Fuehrt das echte Skript aus admin.html gegen den Testserver aus und sammelt das erzeugte HTML
const renderAdmin = async () => {
  const page = fs.readFileSync(path.join(ROOT, 'public', 'admin.html'), 'utf8');
  const script = page.match(/<script>([\s\S]*)<\/script>/)[1];
  const elements = new Map();
  const element = () => ({
    innerHTML: '', style: {}, children: [], classList: { add() {}, remove() {} },
    addEventListener() {}, getContext: () => ({}), appendChild(child) { this.children.push(child); }
  });
  const lookup = (key) => elements.get(key) || elements.set(key, element()).get(key);
  const context = vm.createContext({
    document: { getElementById: lookup, querySelector: lookup, createElement: element },
    localStorage: { getItem: () => ADMIN_TOKEN, removeItem() {}, setItem() {} },
    fetch: (url, opts) => fetch(server.base + url, opts),
    setInterval() {}, console, alert: (msg) => { throw new Error(msg); }
  });
  vm.runInContext(script, context);
  await vm.runInContext('Promise.all([loadBookings(), loadCompanies(), loadLocations(), loadPricingRules()])', context);
  return {
    bookings: lookup('#bookingsTable tbody').children.map(row => row.innerHTML).join('\n'),
    companies: lookup('companiesBody').innerHTML,
    locations: lookup('locationsBody').innerHTML,
    pricing: lookup('pricingBody').innerHTML
  };
};

test('Admin-Listen zeigen <script> als Text und fuehren nichts aus', async () => {
  const evilLocation = server.addLocation({ company: `Firma ${XSS}`, name: `Platz ${XSS}` });
  db.prepare('UPDATE locations SET address = ?, building_specification = ? WHERE id = ?').run(XSS, XSS, evilLocation);
  db.prepare('UPDATE companies SET street = ?, house_number = ?, postal_code = ?, city = ?, vat_id = ? WHERE name LIKE ?')
    .run(XSS, XSS, XSS, XSS, XSS, 'Firma%');
  const vehicle = db.prepare('SELECT * FROM vehicle_types LIMIT 1').get();
  db.prepare('UPDATE vehicle_types SET label = ? WHERE id = ?').run(XSS, vehicle.id);
  try {
    await server.book(evilLocation, { firstName: XSS, lastName: `"><img src=x onerror=alert(1)>` });
    const html = await renderAdmin();
    for (const [list, markup] of Object.entries(html)) {
      assert.ok(markup.includes('&lt;script&gt;alert(1)&lt;/script&gt;'), `${list}: Text fehlt`);
      assert.ok(!/<(script|img)/i.test(markup), `${list}: ${markup}`);
    }
  } finally {
    db.prepare('UPDATE vehicle_types SET label = ? WHERE id = ?').run(vehicle.label, vehicle.id);
  }
});

test('Vertrags-Vorschau: Kundeneingaben als Text, Unterschrift nur als Bild', async () => {
  const evil = await server.book(locationId, {
    firstName: XSS, address: '<form action=//example.invalid>',
    customerSignatureSVG: SIGNATURE.replace('</svg>', `</svg><iframe src=x></iframe>${XSS}`)
  });
  const html = await (await server.get(`/api/contract-preview/t/${evil.contract_token}`)).text();
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.ok(!/<(script|iframe|form|svg)/i.test(html));

  const [, data] = html.match(/<img src="data:image\/svg\+xml;base64,([^"]+)"/);
  assert.strictEqual(Buffer.from(data, 'base64').toString(), evil.customer_signature_svg);
});

// ---------- Fehlermeldungen ----------

test('Fehlerfall: feste Meldung nach aussen, Details nur im Journal', async () => {
  // Objekt statt Wert laesst die DB-Abfrage scheitern
  const res = await server.get('/api/availability?location_id[a]=1&from=2027-01-01&to=2027-02-01');
  assert.strictEqual(res.status, 500);
  assert.deepStrictEqual(await res.json(),
    { success: false, error: 'Interner Fehler. Bitte versuchen Sie es später erneut.' });
  assert.match(server.output, /\[ERROR\] GET \/api\/availability: \w*Error: \S+/);
});

test('kaputtes JSON: 400 mit fester Meldung, Inhalt nicht im Journal', async () => {
  const res = await server.post('/api/bookings', '{"firstName": "Geheimname", kaputt');
  assert.strictEqual(res.status, 400);
  assert.deepStrictEqual(await res.json(), { success: false, error: 'Ungültige Anfrage.' });
  assert.ok(!server.output.includes('Geheimname'));
});

test('keine Route schreibt error.message in die Antwort', () => {
  for (const file of ['server-v2.js', 'auth.js']) {
    const source = fs.readFileSync(path.join(ROOT, file), 'utf8');
    assert.ok(!/(error|details|message):\s*(error|err|e)\.message/.test(source), file);
  }
});

test('Firma auf einen vergebenen Namen aendern: 400 mit Klartext statt internem Fehler', async () => {
  server.addLocation({ company: 'Firma A' });
  server.addLocation({ company: 'Firma B' });
  const { id } = db.prepare("SELECT id FROM companies WHERE name = 'Firma B'").get();
  const res = await fetch(`${server.base}/api/admin/companies/${id}`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json', ...admin },
    body: JSON.stringify({ name: 'Firma A', street: 'Weg', house_number: '1', postal_code: '12345', city: 'Ort' })
  });
  assert.strictEqual(res.status, 400);
  assert.deepStrictEqual(await res.json(), { error: 'Company name already exists' });
});

// ---------- Loeschfrist (startet den Server neu, darum zuletzt) ----------

test('Audit-Eintraege aelter als 30 Tage verlieren beim Start IP und User-Agent, sonst nichts', async () => {
  const insert = (action, days, metadata) => db.prepare(`
    INSERT INTO audit_log (actor, action, entity_type, entity_id, metadata, ip_address, user_agent, created_at)
    VALUES ('link', ?, 'booking', ?, ?, '1.2.3.4', 'Browser', datetime('now', ?))
  `).run(action, booking.id, metadata, `-${days} days`).lastInsertRowid;
  const old = insert('contract_viewed', 31, '{"via":"token"}');
  const oldLogin = insert('login_failed', 31, '{"ip":"1.2.3.4"}');
  const recent = insert('contract_viewed', 29, '{"via":"token"}');
  const row = (id) => db.prepare('SELECT * FROM audit_log WHERE id = ?').get(id);
  const before = { old: row(old), recent: row(recent) };
  db.prepare("UPDATE bookings SET created_at = datetime('now', '-31 days'), owner_signer_ip = '5.6.7.8', owner_user_agent = 'B' WHERE id = ?")
    .run(booking.id);
  const bookingBefore = db.prepare('SELECT * FROM bookings WHERE id = ?').get(booking.id);

  await server.stop();
  await server.start();

  assert.deepStrictEqual(row(old), { ...before.old, ip_address: null, user_agent: null });
  assert.deepStrictEqual(row(recent), before.recent);
  assert.ok(!JSON.stringify(row(oldLogin)).includes('1.2.3.4'));

  const bookingAfter = db.prepare('SELECT * FROM bookings WHERE id = ?').get(booking.id);
  assert.deepStrictEqual(bookingAfter, bookingBefore);
  assert.strictEqual(bookingAfter.customer_signer_ip, '1.2.3.4');
  assert.strictEqual(
    db.prepare("SELECT COUNT(*) AS n FROM contract_cancellations WHERE signer_ip = '2001:db8::7'").get().n, 1);
});
