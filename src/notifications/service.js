/* Notifications service.
 *
 * Records first, delivery second. A notification row is written inside the
 * same transaction as the workflow change it describes (recordNotification),
 * so the sidebar bell can never disagree with the state machine. Email is
 * sent after the commit succeeds and never blocks the workflow: a failed
 * email logs and leaves emailed_at NULL.
 */

import { sendNotificationEmail } from '../mail/index.js';
import { log } from '../logging.js';
import * as db from '../db.js';

/** One recipient: everyone holding a role, active only. Used for "tell Finance". */
export async function employeesWithRole(client, role) {
  return client.many(
    `SELECT id FROM employee WHERE status = 'active' AND $1 = ANY(roles)`,
    [role]
  );
}

/** Insert one notification, inside the caller's transaction. Returns the row
 * with the recipient's email, ready for post-commit delivery. */
export async function recordNotification(client, { recipientId, kind, title, body, entityType, entityId }) {
  if (!recipientId) return null;
  return client.one(
    `INSERT INTO notification (recipient_id, kind, title, body, entity_type, entity_id)
     VALUES ($1, $2, $3, $4, $5, $6)
     RETURNING id, recipient_id, kind, title, body, entity_type, entity_id, created_at,
               (SELECT work_email FROM employee WHERE id = $1) AS recipient_email`,
    [recipientId, kind, title, body, entityType ?? null, entityId ?? null]
  );
}

/** Best-effort email after commit. Never throws. */
export async function dispatchNotificationEmails(rows) {
  for (const row of rows?.flat().filter(Boolean) ?? []) {
    if (!row.recipient_email) continue;
    try {
      await sendNotificationEmail({
        to: row.recipient_email,
        subject: row.title,
        text: `${row.title}\n\n${row.body}\n`,
        html: `<!doctype html><html><body style="margin:0;padding:24px;font-family:ui-sans-serif,system-ui,sans-serif">
<p style="margin:0 0 8px;font-size:15px;color:#14342A"><strong>${row.title.replace(/[&<>]/g, '')}</strong></p>
<p style="margin:0;font-size:14px;color:rgba(20,52,42,.72)">${row.body.replace(/[&<>]/g, '')}</p>
<p style="margin:16px 0 0;font-size:12px;color:rgba(20,52,42,.45)">Open Trek to act on this.</p>
</body></html>`,
      });
      await db.query('UPDATE notification SET emailed_at = now() WHERE id = $1', [row.id]);
    } catch (err) {
      log.error('mail.notification_failed', { notificationId: row.id, to: row.recipient_email, err });
    }
  }
}

/** The caller's own notifications, newest first, with the unread count. */
export async function listNotifications(db, employeeId, { limit = 25, unreadOnly = false } = {}) {
  const [notifications, unread] = await Promise.all([
    db.many(
      `SELECT id, kind, title, body, entity_type, entity_id, created_at, read_at
         FROM notification
        WHERE recipient_id = $1${unreadOnly ? ' AND read_at IS NULL' : ''}
        ORDER BY created_at DESC, id DESC
        LIMIT $2`,
      [employeeId, limit]
    ),
    db.one(
      `SELECT count(*)::int AS n FROM notification WHERE recipient_id = $1 AND read_at IS NULL`,
      [employeeId]
    ),
  ]);
  return { notifications, unread: unread.n };
}

/** Mark some (or, without ids, all) of the caller's notifications read. */
export async function markNotificationsRead(db, employeeId, ids = null) {
  if (ids?.length) {
    await db.query(
      `UPDATE notification SET read_at = now()
        WHERE recipient_id = $1 AND read_at IS NULL AND id = ANY($2)`,
      [employeeId, ids]
    );
  } else {
    await db.query(
      `UPDATE notification SET read_at = now() WHERE recipient_id = $1 AND read_at IS NULL`,
      [employeeId]
    );
  }
  return listNotifications(db, employeeId);
}
