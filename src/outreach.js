// Affärslogiken: kolla connection-status, skicka connect-förfrågan eller meddelande,
// och följ upp väntande förfrågningar tills de accepterats.

const INVITE_NOTE_MAX = 300; // LinkedIns gräns för notis på connect-förfrågan
const MESSAGE_MAX = 8000;

function createOutreachService({ db, linkup, inviteExpiryDays = 30, log = console.log }) {
  const q = {
    contact: db.prepare('SELECT * FROM contacts WHERE id = ?'),
    setStatus: db.prepare("UPDATE contacts SET connection_status = ?, status_checked_at = datetime('now'), updated_at = datetime('now') WHERE id = ?"),
    insertOutreach: db.prepare(`INSERT INTO outreach (contact_id, template_id, message_text, invite_note, meeting_at, status, created_by, invite_sent_at, sent_at, error)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
    outreach: db.prepare('SELECT * FROM outreach WHERE id = ?'),
    waiting: db.prepare("SELECT * FROM outreach WHERE status = 'waiting_for_accept' ORDER BY created_at"),
    waitingForContact: db.prepare("SELECT id FROM outreach WHERE contact_id = ? AND status = 'waiting_for_accept'"),
    markSent: db.prepare("UPDATE outreach SET status = 'sent', sent_at = datetime('now'), last_checked_at = datetime('now'), error = NULL WHERE id = ?"),
    markChecked: db.prepare("UPDATE outreach SET last_checked_at = datetime('now'), error = ? WHERE id = ?"),
    markStatus: db.prepare("UPDATE outreach SET status = ?, last_checked_at = datetime('now'), error = ? WHERE id = ?"),
  };

  async function refreshStatus(contact) {
    if (!contact.linkedin_url) throw httpError(400, 'Kontakten saknar LinkedIn-URL.');
    const { status } = await linkup.checkConnection(contact.linkedin_url);
    q.setStatus.run(status, contact.id);
    return status;
  }

  /**
   * Startar en utskickning för en kontakt:
   *  - connectad          -> meddelandet skickas direkt
   *  - ej connectad       -> connect-förfrågan skickas, meddelandet köas tills den accepteras
   *  - förfrågan väntar   -> meddelandet köas
   */
  async function startOutreach({ contactId, templateId, messageText, inviteNote, meetingAt, createdBy }) {
    const contact = q.contact.get(contactId);
    if (!contact) throw httpError(404, 'Kontakten finns inte.');
    if (!contact.linkedin_url) throw httpError(400, 'Kontakten saknar LinkedIn-URL. Lägg till den först.');
    messageText = (messageText || '').trim();
    inviteNote = (inviteNote || '').trim();
    if (!messageText) throw httpError(400, 'Meddelandet är tomt.');
    if (messageText.length > MESSAGE_MAX) throw httpError(400, `Meddelandet är för långt (max ${MESSAGE_MAX} tecken).`);
    if (inviteNote.length > INVITE_NOTE_MAX) throw httpError(400, `Notisen till connect-förfrågan får vara max ${INVITE_NOTE_MAX} tecken (nu ${inviteNote.length}).`);
    if (q.waitingForContact.get(contactId)) {
      throw httpError(409, 'Det finns redan ett meddelande som väntar på att den här personen accepterar. Avbryt det först om du vill skicka ett nytt.');
    }

    let status = await refreshStatus(contact);
    const base = [contactId, templateId || null, messageText, inviteNote, meetingAt || null];

    if (status === 'connected') {
      await linkup.sendMessage(contact.linkedin_url, messageText);
      const r = q.insertOutreach.run(...base, 'sent', createdBy || '', null, new Date().toISOString(), null);
      log(`Meddelande skickat till ${contact.first_name} ${contact.last_name}`);
      return { outreach: q.outreach.get(r.lastInsertRowid), action: 'message_sent', connectionStatus: status };
    }

    let action;
    let inviteSentAt = null;
    if (status === 'not_connected' || status === 'unknown') {
      try {
        await linkup.invite(contact.linkedin_url, inviteNote || undefined);
        inviteSentAt = new Date().toISOString();
        status = 'pending_sent';
        q.setStatus.run(status, contactId);
        action = 'invite_sent';
      } catch (err) {
        // CANT_RESEND_YET: redan connectad, redan inbjuden eller nyligen tillbakadragen inbjudan.
        if (err.subCode !== 'CANT_RESEND_YET') throw err;
        status = await refreshStatus(contact);
        if (status === 'connected') {
          await linkup.sendMessage(contact.linkedin_url, messageText);
          const r = q.insertOutreach.run(...base, 'sent', createdBy || '', null, new Date().toISOString(), null);
          return { outreach: q.outreach.get(r.lastInsertRowid), action: 'message_sent', connectionStatus: status };
        }
        if (status === 'not_connected') {
          throw httpError(409, 'LinkedIn tillåter inte en ny connect-förfrågan till den här personen ännu (en tidigare inbjudan drogs tillbaka nyligen). Försök igen om ett par veckor.');
        }
        action = 'queued';
      }
    } else {
      action = 'queued'; // pending_sent eller pending_received
    }

    const r = q.insertOutreach.run(...base, 'waiting_for_accept', createdBy || '', inviteSentAt, null, null);
    return { outreach: q.outreach.get(r.lastInsertRowid), action, connectionStatus: status };
  }

  /** Går igenom alla väntande utskick och skickar meddelandet för dem som accepterat. */
  async function processWaiting() {
    const rows = q.waiting.all();
    const result = { checked: 0, sent: 0, expired: 0, errors: 0 };
    for (const o of rows) {
      const contact = q.contact.get(o.contact_id);
      if (!contact || !contact.linkedin_url) {
        q.markStatus.run('failed', 'Kontakten eller dess LinkedIn-URL saknas', o.id);
        continue;
      }
      try {
        result.checked++;
        const status = await refreshStatus(contact);
        if (status === 'connected') {
          await linkup.sendMessage(contact.linkedin_url, o.message_text);
          q.markSent.run(o.id);
          result.sent++;
          log(`${contact.first_name} ${contact.last_name} har accepterat – meddelandet skickat`);
        } else if (isExpired(o)) {
          q.markStatus.run('expired', `Connect-förfrågan accepterades inte inom ${inviteExpiryDays} dagar`, o.id);
          result.expired++;
        } else if (status === 'not_connected') {
          // Förfrågan har tagits bort/avböjts. Behåll i kön (den kan skickas om manuellt) men notera det.
          q.markChecked.run('Ingen väntande connect-förfrågan längre (avböjd eller tillbakadragen)', o.id);
        } else {
          q.markChecked.run(null, o.id);
        }
      } catch (err) {
        result.errors++;
        q.markChecked.run(String(err.message || err), o.id);
        log(`Fel vid kontroll av utskick ${o.id}: ${err.message}`);
      }
    }
    return result;
  }

  function isExpired(o) {
    const start = Date.parse(o.invite_sent_at || o.created_at.replace(' ', 'T') + 'Z');
    return Date.now() - start > inviteExpiryDays * 86400000;
  }

  return { refreshStatus, startOutreach, processWaiting, INVITE_NOTE_MAX };
}

function httpError(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}

/** Ersätter {platshållare} i en mall. Okända platshållare lämnas orörda. */
function renderTemplate(text, vars) {
  return String(text || '').replace(/\{([^{}\s]+)\}/g, (m, key) => {
    const v = vars[key.toLowerCase()];
    return v === undefined || v === null || v === '' ? m : String(v);
  });
}

module.exports = { createOutreachService, renderTemplate, httpError, INVITE_NOTE_MAX };
