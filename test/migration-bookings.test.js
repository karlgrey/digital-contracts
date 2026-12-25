const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const Database = require('better-sqlite3');

// database-v2.js oeffnet beim require() fest <eigenes Verzeichnis>/stellplatz.db.
// Darum: Kopie in ein Temp-Verzeichnis unterhalb von test/ (better-sqlite3 wird
// ueber node_modules des Repos aufgeloest), dort eine Alt-DB anlegen und die
// Initialisierung in einem eigenen Prozess laufen lassen.
const setupLegacyDb = () => {
  const dir = fs.mkdtempSync(path.join(__dirname, '.tmp-migration-'));
  fs.copyFileSync(path.join(__dirname, '..', 'database-v2.js'), path.join(dir, 'database-v2.js'));

  // Alt-Schema der Tabelle bookings: ohne die per Migration nachgezogenen Spalten
  const legacy = new Database(path.join(dir, 'stellplatz.db'));
  legacy.exec(`
    CREATE TABLE bookings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      location_id INTEGER NOT NULL,
      vehicle_type_id INTEGER NOT NULL,
      category TEXT NOT NULL,
      first_name TEXT NOT NULL,
      last_name TEXT NOT NULL,
      address TEXT NOT NULL,
      email TEXT NOT NULL,
      start_date DATE NOT NULL,
      end_date DATE NOT NULL,
      monthly_price REAL NOT NULL,
      caution REAL NOT NULL,
      status TEXT DEFAULT 'pending_customer_signature',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
  `);
  // SQLite lehnt ADD COLUMN mit nicht konstantem Default nur ab, wenn die
  // Tabelle Zeilen hat (wie produktiv). Darum eine Buchung anlegen.
  legacy.prepare(`
    INSERT INTO bookings (location_id, vehicle_type_id, category, first_name, last_name,
      address, email, start_date, end_date, monthly_price, caution)
    VALUES (1, 1, 'outdoor', 'Test', 'Person', 'Teststr. 1', 'test@example.invalid',
      '2026-01-01', '2026-12-31', 100, 200)
  `).run();
  legacy.close();
  return dir;
};

test('bookings-Migration auf Alt-DB laeuft ohne "Error adding column"', () => {
  const dir = setupLegacyDb();
  try {
    const run = spawnSync(process.execPath, ['-e', "require('./database-v2.js')"], {
      cwd: dir,
      encoding: 'utf8'
    });
    assert.strictEqual(run.status, 0, run.stderr);
    assert.ok(
      !run.stderr.includes('Error adding column'),
      `Unerwarteter Migrationsfehler:\n${run.stderr}`
    );

    const db = new Database(path.join(dir, 'stellplatz.db'), { readonly: true });
    const cols = db.prepare('PRAGMA table_info(bookings)').all().map(c => c.name);
    db.close();
    // Die Migration hat die uebrigen Spalten nachgezogen
    assert.ok(cols.includes('cancellation_token'));
    assert.ok(cols.includes('idempotency_key'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('bookings-Migration vergibt jeder vorhandenen Buchung einen eindeutigen contract_token', () => {
  const dir = setupLegacyDb();
  const dbFile = path.join(dir, 'stellplatz.db');
  const initDb = () => {
    const run = spawnSync(process.execPath, ['-e', "require('./database-v2.js')"], { cwd: dir, encoding: 'utf8' });
    assert.strictEqual(run.status, 0, run.stderr);
    assert.strictEqual(run.stderr, '');
  };
  const readTokens = () => {
    const db = new Database(dbFile, { readonly: true });
    const rows = db.prepare('SELECT id, contract_token FROM bookings ORDER BY id').all();
    db.close();
    return rows;
  };
  try {
    const legacy = new Database(dbFile);
    const copy = legacy.prepare(`
      INSERT INTO bookings (location_id, vehicle_type_id, category, first_name, last_name,
        address, email, start_date, end_date, monthly_price, caution)
      SELECT location_id, vehicle_type_id, category, first_name, last_name,
        address, email, start_date, end_date, monthly_price, caution FROM bookings WHERE id = 1
    `);
    for (let i = 0; i < 3; i++) copy.run();
    legacy.close();

    initDb();
    const first = readTokens();
    assert.strictEqual(first.length, 4);
    for (const row of first) assert.match(row.contract_token, /^[0-9a-f]{64}$/);
    assert.strictEqual(new Set(first.map(r => r.contract_token)).size, 4);

    // Zweiter Start: verschickte Links bleiben gueltig
    initDb();
    assert.deepStrictEqual(readTokens(), first);

    // Eindeutigkeit erzwingt die Datenbank
    const db = new Database(dbFile);
    assert.throws(
      () => db.prepare('UPDATE bookings SET contract_token = ? WHERE id = 2').run(first[0].contract_token),
      /UNIQUE/
    );
    db.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
