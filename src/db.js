const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
const path = require('node:path');

function openDb(dbPath) {
  if (dbPath !== ':memory:') fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS contacts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      first_name TEXT NOT NULL DEFAULT '',
      last_name TEXT NOT NULL DEFAULT '',
      company TEXT NOT NULL DEFAULT '',
      title TEXT NOT NULL DEFAULT '',
      linkedin_url TEXT,
      email TEXT NOT NULL DEFAULT '',
      phone TEXT NOT NULL DEFAULT '',
      -- connected | pending_sent | pending_received | not_connected | unknown
      connection_status TEXT NOT NULL DEFAULT 'unknown',
      status_checked_at TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE UNIQUE INDEX IF NOT EXISTS contacts_linkedin_url ON contacts(linkedin_url) WHERE linkedin_url IS NOT NULL;

    CREATE TABLE IF NOT EXISTS templates (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      body TEXT NOT NULL,
      invite_note TEXT NOT NULL DEFAULT '',
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS outreach (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      contact_id INTEGER NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
      template_id INTEGER REFERENCES templates(id) ON DELETE SET NULL,
      message_text TEXT NOT NULL,
      invite_note TEXT NOT NULL DEFAULT '',
      meeting_at TEXT,
      -- sent | waiting_for_accept | failed | expired | cancelled
      status TEXT NOT NULL,
      created_by TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      invite_sent_at TEXT,
      sent_at TEXT,
      last_checked_at TEXT,
      error TEXT
    );
    CREATE INDEX IF NOT EXISTS outreach_status ON outreach(status);
  `);

  const count = db.prepare('SELECT COUNT(*) AS n FROM templates').get().n;
  if (count === 0) seedTemplates(db);
  return db;
}

function seedTemplates(db) {
  const insert = db.prepare('INSERT INTO templates (name, body, invite_note, sort_order) VALUES (?, ?, ?, ?)');
  insert.run(
    'Bekräftelse på bokat möte',
    'Hej {förnamn}!\n\nTack för att du tog dig tid att prata med {bokare} – jag ser fram emot vårt möte {mötesdatum} kl. {mötestid}.\n\nHör gärna av dig här om något dyker upp innan dess.\n\nVänliga hälsningar',
    'Hej {förnamn}! Vi har ett möte inbokat {mötesdatum} – ser fram emot att ses. Connectar gärna här i förväg.',
    1
  );
  insert.run(
    'Kort hälsning inför mötet',
    'Hej {förnamn}, kul att vi ska ses {mötesdatum}! Säg till om det är något särskilt du vill att vi tar upp.',
    'Hej {förnamn}! Ser fram emot vårt möte {mötesdatum}.',
    2
  );
  insert.run(
    'Möte med agenda',
    'Hej {förnamn}!\n\nVi ses {mötesdatum} kl. {mötestid}. Mitt förslag på agenda:\n\n1. Kort om {företag} och era utmaningar\n2. Hur vi kan hjälpa till\n3. Nästa steg\n\nLägg gärna till något om du vill.\n\nHälsningar',
    '',
    3
  );
}

module.exports = { openDb };
