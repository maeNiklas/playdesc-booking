// Business logic: check connection status, send a connection request or message,
// and send queued messages once the request has been accepted (via webhook or a check).

const { normalizeLinkedinUrl } = require('./csv');

const INVITE_NOTE_MAX = 200; // LinkedIn's limit for a connection request note on a free account (300 with Premium) – 200 works for all
const MESSAGE_MAX = 8000;
const BATCH_LIMIT = 25; // max waiting messages per check run (keeps the Vercel function short)

function createOutreachService({ db, linkup, inviteExpiryDays = 30, schedule = null, log = console.log }) {
  const sendingAllowed = async () => !schedule || (await schedule.status()).open;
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
    if (!contact.linkedin_url) throw httpError(400, 'The contact has no LinkedIn URL.');
    const { status } = await linkup.checkConnection(contact.linkedin_url);
    await setStatus(status, contact.id);
    return status;
  }

  /**
   * Starts outreach for a contact:
   *  - connected          -> the message is sent right away
   *  - not connected      -> a connection request is sent, the message is queued until it is accepted
   *  - request pending    -> the message is queued
   */
  async function startOutreach({ contactId, templateId, messageText, inviteNote, meetingAt, createdBy }) {
    const contact = await getContact(contactId);
    if (!contact) throw httpError(404, 'Contact not found.');
    if (!contact.linkedin_url) throw httpError(400, 'The contact has no LinkedIn URL. Add one first.');
    messageText = (messageText || '').trim();
    inviteNote = (inviteNote || '').trim();
    if (!messageText) throw httpError(400, 'The message is empty.');
    if (messageText.length > MESSAGE_MAX) throw httpError(400, `The message is too long (max ${MESSAGE_MAX} characters).`);
    if (inviteNote.length > INVITE_NOTE_MAX) throw httpError(400, `The connection request note can be at most ${INVITE_NOTE_MAX} characters (currently ${inviteNote.length}).`);
    const already = await db.get("SELECT id FROM outreach WHERE contact_id = $1 AND status IN ('waiting_for_accept', 'sending')", [contactId]);
    if (already) {
      throw httpError(409, 'A message is already waiting for this person to accept. Cancel it first if you want to send a new one.');
    }

    if (schedule) {
      const st = await schedule.status();
      if (!st.open) throw httpError(409, `Outside the sending schedule – nothing is sent until ${st.nextText || 'the schedule is opened'}. Change it under Settings → Sending schedule.`);
    }
    let status = await refreshStatus(contact);
    const base = [contactId, templateId || null, messageText, inviteNote, meetingAt || null, createdBy || ''];

    const sendNow = async () => {
      await linkup.sendMessage(contact.linkedin_url, messageText);
      log(`Message sent to ${contact.first_name} ${contact.last_name}`);
      return { outreach: await insertOutreach(base, 'sent', { sent: true }), action: 'message_sent', connectionStatus: 'connected' };
    };

    if (status === 'connected') return sendNow();

    let action = 'queued'; // pending_sent or pending_received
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
        // CANT_RESEND_YET: already connected, already invited or a recently withdrawn invitation.
        if (err.subCode !== 'CANT_RESEND_YET') throw err;
        status = await refreshStatus(contact);
        if (status === 'connected') return sendNow();
        if (status === 'not_connected') {
          throw httpError(409, 'LinkedIn does not allow a new connection request to this person yet (an earlier invitation was recently withdrawn). Try again in a couple of weeks.');
        }
      }
    }

    return { outreach: await insertOutreach(base, 'waiting_for_accept', { inviteSent }), action, connectionStatus: status };
  }

  /**
   * Sends a waiting message. The outreach is "locked" first (status = sending) so that the webhook,
   * the scheduled check and the button in the app can never send the same message twice.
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
    log(`${contact.first_name} ${contact.last_name} accepted – message sent`);
    return true;
  }

  /** Checks waiting outreach against LinkedIn and sends the message to those who have accepted. */
  async function processWaiting() {
    // Outreach stuck in "sending" (e.g. an interrupted function) is released after 10 minutes.
    await db.run("UPDATE outreach SET status = 'waiting_for_accept' WHERE status = 'sending' AND last_checked_at < now() - interval '10 minutes'");
    const rows = await db.all(
      "SELECT * FROM outreach WHERE status = 'waiting_for_accept' ORDER BY last_checked_at NULLS FIRST, id LIMIT $1",
      [BATCH_LIMIT]
    );
    const result = { checked: 0, sent: 0, expired: 0, errors: 0 };
    const allowed = await sendingAllowed();
    for (const o of rows) {
      const contact = await getContact(o.contact_id);
      if (!contact || !contact.linkedin_url) {
        await db.run("UPDATE outreach SET status = 'failed', error = $1 WHERE id = $2", ['The contact or its LinkedIn URL is missing', o.id]);
        continue;
      }
      try {
        result.checked++;
        const status = await refreshStatus(contact);
        if (status === 'connected' && !allowed) {
          // Accepted, but outside the sending schedule: the message goes out on a later run inside the schedule.
          await db.run('UPDATE outreach SET last_checked_at = now(), error = NULL WHERE id = $1', [o.id]);
          result.held = (result.held || 0) + 1;
        } else if (status === 'connected') {
          if (await deliverWaiting(o, contact)) result.sent++;
        } else if (isExpired(o)) {
          await db.run("UPDATE outreach SET status = 'expired', last_checked_at = now(), error = $1 WHERE id = $2",
            [`The connection request was not accepted within ${inviteExpiryDays} days`, o.id]);
          result.expired++;
        } else {
          const note = status === 'not_connected' ? 'No pending connection request anymore (declined or withdrawn)' : null;
          await db.run('UPDATE outreach SET last_checked_at = now(), error = $1 WHERE id = $2', [note, o.id]);
        }
      } catch (err) {
        result.errors++;
        await db.run('UPDATE outreach SET last_checked_at = now(), error = $1 WHERE id = $2', [String(err.message || err), o.id]);
        log(`Error checking outreach ${o.id}: ${err.message}`);
      }
    }
    return result;
  }

  /**
   * Called from the LinkupAPI webhook "accepted_invitation". Matches the new connections against
   * people in the database and sends their waiting messages right away (without an extra status check).
   */
  async function handleAcceptedConnections(newConnections = []) {
    const result = { matched: 0, sent: 0, errors: 0 };
    const allowed = await sendingAllowed();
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
      if (!allowed) { result.held = (result.held || 0) + waiting.length; continue; } // sent by a later run inside the sending schedule
      for (const o of waiting) {
        try {
          if (await deliverWaiting(o, contact)) result.sent++;
        } catch (err) {
          result.errors++;
          log(`Error sending outreach ${o.id} after accept: ${err.message}`);
        }
      }
    }
    return result;
  }

  /** Sends waiting messages to people already known to have accepted (held back by the sending schedule). No LinkedIn check needed. */
  async function deliverHeld({ limit = 10 } = {}) {
    const result = { sent: 0, errors: 0 };
    if (!(await sendingAllowed())) return result;
    const rows = await db.all(`SELECT o.* FROM outreach o JOIN contacts c ON c.id = o.contact_id
      WHERE o.status = 'waiting_for_accept' AND c.connection_status = 'connected' ORDER BY o.id LIMIT $1`, [limit]);
    for (const o of rows) {
      const contact = await getContact(o.contact_id);
      try { if (await deliverWaiting(o, contact)) result.sent++; }
      catch (err) { result.errors++; log(`Error sending held outreach ${o.id}: ${err.message}`); }
    }
    return result;
  }

  function isExpired(o) {
    const start = new Date(o.invite_sent_at || o.created_at).getTime();
    return Date.now() - start > inviteExpiryDays * 86400000;
  }

  return { refreshStatus, startOutreach, processWaiting, handleAcceptedConnections, deliverHeld, INVITE_NOTE_MAX };
}

function httpError(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}

/** Replaces {placeholders} in a template. Unknown or empty placeholders are left untouched. */
function renderTemplate(text, vars) {
  return String(text || '').replace(/\{([^{}\s]+)\}/g, (m, key) => {
    const v = vars[key.toLowerCase()];
    return v === undefined || v === null || v === '' ? m : String(v);
  });
}

module.exports = { createOutreachService, renderTemplate, httpError, INVITE_NOTE_MAX };
