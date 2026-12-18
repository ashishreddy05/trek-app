/* HTTP routes for the notification bell — strictly the caller's own records.
 * The guard grants the self scope to nobody else, so one employee can never
 * read or mark another's notifications. */

import { authorize } from '../authz/guard.js';
import { listNotifications, markNotificationsRead } from '../notifications/service.js';

/* GET /api/v1/notifications?unread=1 */
export async function getNotifications(ctx) {
  await authorize(ctx.db, ctx.principal, 'notification.read', {}, ctx.requestId);
  const unreadOnly = ctx.query.get('unread') === '1';
  const body = await listNotifications(ctx.db, ctx.principal.employeeId, { unreadOnly });
  return { status: 200, body };
}

/* POST /api/v1/notifications/read — { ids: [...] } marks those read;
 * an empty body marks everything the caller has. */
export async function postNotificationsRead(ctx) {
  await authorize(ctx.db, ctx.principal, 'notification.update', {}, ctx.requestId);
  const ids = Array.isArray(ctx.body?.ids)
    ? ctx.body.ids.filter((x) => typeof x === 'string')
    : null;
  const body = await markNotificationsRead(ctx.db, ctx.principal.employeeId, ids);
  return { status: 200, body };
}
