// Affärslogiken: kolla connection-status, skicka connect-förfrågan eller meddelande,
// och skicka köade meddelanden när förfrågan accepterats (via webhook eller kontroll).

const { normalizeLinkedinUrl } = require('./csv');

const INVITE_NOTE_MAX = 300; // LinkedIns gräns för notis på connect-förfrågan
const MESSAGE_MAX = 8000;
const BATCH_LIMIT = 25; // max antal väntande utskick per kontrollkörning (håller Vercel-funktionen kort)

function createOutreachService({ db, linkup, inviteExpiryDays = 30, log = console.log }) {
  const getContact = (id) => db.get('SELECT * FROM contacts WHERE id = $1', [id]);
  const setStatus = (status, id) =>
    db.run('UPDATE contacts SET connection_status = $1, status_checked_at = now(), updated_at = now() WHERE id = $2', [status, id]);
  const getOutreach = (id) => db.get('SELECT * FROM outreach WHERE id = $1', [id]);

  async function insertOutreach(base, status, { inviteSent = false, sent = false } = {}) {
    const row = await db.get(
      `INSERT INTO outreach (contact_id, template_id, message_text, invite_note, meeting_at, created_by, status, invite_sent_at, sent_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, ${inviteSent ? 'now()' : 'NULL'}, ${sent ? 'now()' : 'NULL'}) RETURNING id`,
      [...base, status]
    );
    return getOutreach(row.id);
  }

  async function refreshStatus(contact) {
    if (!contact.linkedin_url) throw httpError(400, 'Kontakten saknar LinkedIn-URL.');
    const { status } = await linkup.checkConnection(contact.linkedin_url);
    await setStatus(status, contact.id);
    return status;
  }

  /**
   * Startar en utskickning för en kontakt:
   *  - connectad          -> meddelandet skickas direkt
   *  - ej connectad       -> connect-förfrågan skickas, meddelandet köas tills den accepteras
   *  - förfrågan väntar   -> meddelandet köas
   */
  async function startOutreach({ contactId, templateId, messageText, inviteNote, meetingAt, createdBy }) {
    const contact = await getContact(contactId);
    if (!contact) throw httpError(404, 'Kontakten finns inte.');
    if (!contact.linkedin_url) throw httpError(400, 'Kontakten saknar LinkedIn-URL. Lägg till den först.');
    messageText = (messageText || '').trim();
    inviteNote = (inviteNote || '').trim();
    if (!messageText) throw httpError(400, 'Meddelandet är tomt.');
    if (messageText.length > MESSAGE_MAX) throw httpError(400, `Meddelandet är för långt (max ${MESSAGE_MAX} tecken).`);
    if (inviteNote.length > INVITE_NOTE_MAX) throw httpError(400, `Notisen till connect-förfrågan får vara max ${INVITE_NOTE_MAX} tecken (nu ${inviteNote.length}).`);
    const already = await db.get("SELECT id FROM outreach WHERE contact_id = $1 AND status IN ('waiting_for_accept', 'sending')", [contactId]);
    if (already) {
      throw httpError(409, 'Det finns redan ett meddelande som väntar på att den här personen accepterar. Avbryt det först om du vill skicka ett nytt.');
    }

    let status = await refreshStatus(contact);
    const base = [contactId, templateId || null, messageText, inviteNote, meetingAt || null, createdBy || ''];

    const sendNow = async () => {
      await linkup.sendMessage(contact.linkedin_url, messageText);
      log(`Meddelande skickat till ${contact.first_name} ${contact.last_name}`);
      return { outreach: await insertOutreach(base, 'sent', { sent: true }), action: 'message_sent', connectionStatus: 'connected' };
    };

    if (status === 'connected') return sendNow();

    let action = 'queued'; // pending_sent eller pending_received
    let inviteSent = false;
    if (status === 'not_connected' || status === 'unknown') {
      try {
        const res = await linkup.invite(contact.linkedin_url, inviteNote || undefined);
        if (res && res.profile_urn) await db.run('UPDATE contacts SET profile_urn = $1 WHERE id = $2', [res.profile_urn, contactId]);
        status = 'pending_sent';
        await setStatus(status, contactId);
        action = 'invite_sent';
        inviteSent = true;
      } catch (err) {
        // CANT_RESEND_YET: redan connectad, redan inbjuden eller nyligen tillbakadragen inbjudan.
        if (err.subCode !== 'CANT_RESEND_YET') throw err;
        status = await refreshStatus(contact);
        if (status === 'connected') return sendNow();
        if (status === 'not_connected') {
          throw httpError(409, 'LinkedIn tillåter inte en ny connect-förfrågan till den här personen ännu (en tidigare inbjudan drogs tillbaka nyligen). Försök igen om ett par veckor.');
        }
      }
    }

    return { outreach: await insertOutreach(base, 'waiting_for_accept', { inviteSent }), action, connectionStatus: status };
  }

  /**
   * Skickar ett väntande meddelande. Utskicket "låses" först (status = sending) så att webhook,
   * schemalagd kontroll och knappen i appen aldrig kan skicka samma meddelande två gånger.
   */
  async function deliverWaiting(o, contact) {
    const claimed = await db.run("UPDATE outreach SET status = 'sending', last_checked_at = now() WHERE id = $1 AND status = 'waiting_for_accept'", [o.id]);
    if (!claimed) return false;
    try {
      await linkup.sendMessage(contact.linkedin_url, o.message_text);
    } catch (err) {
      await db.run("UPDATE outreach SET status = 'waiting_for_accept', last_checked_at = now(), error = $1 WHERE id = $2", [String(err.message || err), o.id]);
      throw err;
    }
    await db.run("UPDATE outreach SET status = 'sent', sent_at = now(), last_checked_at = now(), error = NULL WHERE id = $1", [o.id]);
    log(`${contact.first_name} ${contact.last_name} har accepterat – meddelandet skickat`);
    return true;
  }

  /** Kontrollerar väntande utskick mot LinkedIn och skickar meddelandet för dem som accepterat. */
  async function processWaiting() {
    // Utskick som fastnat i "sending" (t.ex. avbruten funktion) släpps efter 10 minuter.
    await db.run("UPDATE outreach SET status = 'waiting_for_accept' WHERE status = 'sending' AND last_checked_at < now() - interval '10 minutes'");
    const rows = await db.all(
      "SELECT * FROM outreach WHERE status = 'waiting_for_accept' ORDER BY last_checked_at NULLS FIRST, id LIMIT $1",
      [BATCH_LIMIT]
    );
    const result = { checked: 0, sent: 0, expired: 0, errors: 0 };
    for (const o of rows) {
      const contact = await getContact(o.contact_id);
      if (!contact || !contact.linkedin_url) {
        await db.run("UPDATE outreach SET status = 'failed', error = $1 WHERE id = $2", ['Kontakten eller dess LinkedIn-URL saknas', o.id]);
        continue;
      }
      try {
        result.checked++;
        const status = await refreshStatus(contact);
        if (status === 'connected') {
          if (await deliverWaiting(o, contact)) result.sent++;
        } else if (isExpired(o)) {
          await db.run("UPDATE outreach SET status = 'expired', last_checked_at = now(), error = $1 WHERE id = $2",
            [`Connect-förfrågan accepterades inte inom ${inviteExpiryDays} dagar`, o.id]);
          result.expired++;
        } else {
          const note = status === 'not_connected' ? 'Ingen väntande connect-förfrågan längre (avböjd eller tillbakadragen)' : null;
          await db.run('UPDATE outreach SET last_checked_at = now(), error = $1 WHERE id = $2', [note, o.id]);
        }
      } catch (err) {
        result.errors++;
        await db.run('UPDATE outreach SET last_checked_at = now(), error = $1 WHERE id = $2', [String(err.message || err), o.id]);
        log(`Fel vid kontroll av utskick ${o.id}: ${err.message}`);
      }
    }
    return result;
  }

  /**
   * Anropas från LinkupAPI-webhooken "accepted_invitation". Matchar de nya kontakterna mot
   * personer i databasen och skickar deras väntande meddelanden direkt (utan extra statuskontroll).
   */
  async function handleAcceptedConnections(newConnections = []) {
    const result = { matched: 0, sent: 0, errors: 0 };
    for (const conn of newConnections) {
      const url = normalizeLinkedinUrl(conn.profile_url);
      const contact = await db.get(
        'SELECT * FROM contacts WHERE ($1::text IS NOT NULL AND linkedin_url = $1) OR ($2::text IS NOT NULL AND profile_urn = $2) LIMIT 1',
        [url, conn.member_urn || null]
      );
      if (!contact) continue;
      result.matched++;
      await setStatus('connected', contact.id);
      const waiting = await db.all("SELECT * FROM outreach WHERE contact_id = $1 AND status = 'waiting_for_accept' ORDER BY id", [contact.id]);
      for (const o of waiting) {
        try {
          if (await deliverWaiting(o, contact)) result.sent++;
        } catch (err) {
          result.errors++;
          log(`Fel vid utskick ${o.id} efter accept: ${err.message}`);
        }
      }
    }
    return result;
  }

  function isExpired(o) {
    const start = new Date(o.invite_sent_at || o.created_at).getTime();
    return Date.now() - start > inviteExpiryDays * 86400000;
  }

  return { refreshStatus, startOutreach, processWaiting, handleAcceptedConnections, INVITE_NOTE_MAX };
}

function httpError(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}

/** Ersätter {platshållare} i en mall. Okända eller tomma platshållare lämnas orörda. */
function renderTemplate(text, vars) {
  return String(text || '').replace(/\{([^{}\s]+)\}/g, (m, key) => {
    const v = vars[key.toLowerCase()];
    return v === undefined || v === null || v === '' ? m : String(v);
  });
}

module.exports = { createOutreachService, renderTemplate, httpError, INVITE_NOTE_MAX };
