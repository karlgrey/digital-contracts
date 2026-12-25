// Testhilfe, liegt außerhalb von test/, damit `node --test` sie nicht als Testdatei startet.
const fs = require('fs');
const net = require('net');
const path = require('path');
const { spawn } = require('child_process');
const Database = require('better-sqlite3');

const ROOT = path.join(__dirname, '..');
const ADMIN_TOKEN = 'test-admin-token';

const freePort = () => new Promise((resolve, reject) => {
  const srv = net.createServer();
  srv.on('error', reject);
  srv.listen(0, '127.0.0.1', () => {
    const { port } = srv.address();
    srv.close(() => resolve(port));
  });
});

// server-v2.js startet beim require() sofort und oeffnet <eigenes Verzeichnis>/stellplatz.db.
// Darum laeuft eine Kopie der App als eigener Prozess in einem Temp-Verzeichnis unter test/.
class AppServer {
  constructor() {
    this.output = '';
    this.dir = fs.mkdtempSync(path.join(ROOT, 'test', '.tmp-server-'));
    for (const file of fs.readdirSync(ROOT).filter(f => f.endsWith('.js'))) {
      fs.copyFileSync(path.join(ROOT, file), path.join(this.dir, file));
    }
    fs.mkdirSync(path.join(this.dir, 'public'));
  }

  async start() {
    const port = await freePort();
    this.base = `http://127.0.0.1:${port}`;
    this.child = spawn(process.execPath, ['server-v2.js'], {
      cwd: this.dir,
      env: {
        PATH: process.env.PATH, PORT: String(port), ADMIN_TOKEN, JWT_SECRET: 'test-secret',
        BASE_URL: 'https://str.example.invalid',
        // Resend zeigt ins Leere: der Test verschickt keine Mails
        RESEND_API_KEY: 're_test', RESEND_BASE_URL: 'http://127.0.0.1:1'
      }
    });
    this.child.stdout.on('data', d => { this.output += d; });
    this.child.stderr.on('data', d => { this.output += d; });

    const deadline = Date.now() + 15000;
    for (;;) {
      try {
        if ((await fetch(`${this.base}/healthz`)).ok) break;
      } catch { /* Server startet noch */ }
      if (Date.now() > deadline) throw new Error(`Server startet nicht:\n${this.output}`);
      await new Promise(r => setTimeout(r, 50));
    }
    this.db ??= new Database(path.join(this.dir, 'stellplatz.db'));
  }

  async stop() {
    if (!this.child || this.child.exitCode !== null || this.child.signalCode !== null) return;
    const exited = new Promise(r => this.child.once('exit', r));
    this.child.kill();
    await exited;
  }

  async cleanup() {
    if (this.db) this.db.close();
    await this.stop();
    fs.rmSync(this.dir, { recursive: true, force: true });
  }

  get(url, headers = {}) {
    return fetch(this.base + url, { headers, redirect: 'manual' });
  }

  post(url, body, headers = {}) {
    return fetch(this.base + url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: typeof body === 'string' ? body : JSON.stringify(body)
    });
  }

  lastAudit(action) {
    return this.db.prepare('SELECT * FROM audit_log WHERE action = ? ORDER BY id DESC LIMIT 1').get(action);
  }

  addLocation({ company = 'Testfirma', name = 'Testplatz', accessCode = null } = {}) {
    const companyId = this.db.prepare(`INSERT INTO companies (name, street, house_number, postal_code, city)
      VALUES (?, 'Weg', '1', '12345', 'Ort')`).run(company).lastInsertRowid;
    return this.db.prepare(`INSERT INTO locations (name, address, category, company_id, access_code)
      VALUES (?, 'Weg 1', 'outside', ?, ?)`).run(name, companyId, accessCode).lastInsertRowid;
  }

  // Buchung ueber die echte Route anlegen, liefert die Zeile aus der DB
  async book(locationId, fields = {}, headers = {}) {
    const vehicleTypeId = this.db.prepare('SELECT id FROM vehicle_types LIMIT 1').get().id;
    const res = await this.post('/api/bookings', {
      locationId, vehicleTypeId, category: 'outside', firstName: 'Erika', lastName: 'Mustermann',
      address: 'Musterweg 1', email: 'erika@example.invalid',
      startDate: '2027-01-01', endDate: '2027-12-31',
      customerSignatureImage: 'x', customerSignatureSVG: SIGNATURE, billingCycle: 'monthly', ...fields
    }, headers);
    const body = await res.json();
    if (!body.success) throw new Error(JSON.stringify(body));
    return this.db.prepare('SELECT * FROM bookings WHERE id = ?').get(body.bookingId);
  }
}

const SIGNATURE = `<svg xmlns="http://www.w3.org/2000/svg" width="300" height="100"><path d="${
  Array.from({ length: 30 }, (_, i) => `${i ? 'L' : 'M'} ${10 + i * 8} ${20 + (i % 5) * 12}`).join(' ')
}" stroke="#000"/></svg>`;

module.exports = { AppServer, ADMIN_TOKEN, ROOT, SIGNATURE };
