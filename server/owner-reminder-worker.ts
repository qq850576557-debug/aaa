import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { openReminderRecipient } from './owner-reminder-crypto';
import {
  reminderMessage,
  shanghaiReminderTime,
  type NoticeOutcome,
  type ReminderMessage,
} from './owner-reminder-message';
import type { ReminderSettings } from './owner-reminder-settings';

export type ReminderSender = (
  openid: string,
  template: string,
  message: ReminderMessage,
) => Promise<NoticeOutcome>;
export const mockReminderSender: ReminderSender = async () => ({ state: 'sent', reason: '' });
type WorkerOptions = ReminderSettings & { appId: string; key: string; sender: ReminderSender };
type Group = { workspace_id: string; project_id: string; member_id: string };
type Candidate = { id: string; title: string; due: string; project_title: string };

const eligible = `FROM owner_portal.available_project p
  JOIN owner_portal.member m ON m.id=p.member_id
  JOIN owner_portal.purchase_staff x ON x.workspace_id=p.workspace_id AND x.project_id=p.id
  JOIN public.purchase canonical ON canonical.workspace_id=x.workspace_id AND canonical.project_id=x.project_id AND canonical.id=x.id
  LEFT JOIN owner_portal.reminder_item i ON i.workspace_id=p.workspace_id AND i.project_id=p.id
    AND i.purchase_id=x.id AND i.member_id=p.member_id AND i.app_id=$1 AND i.template_id=$2 AND i.mode=$3
  WHERE x.published AND x.responsibility='owner' AND NOT x.complete AND NOT x.bought
    AND canonical.payload->>'status'='待采购'
    AND x.due BETWEEN $4::text AND to_char(($4::text)::date+15,'YYYY-MM-DD')
    AND (m.app_id IS NULL OR m.app_id=$1) AND ($5::uuid[] IS NULL OR p.member_id=ANY($5))`;
const pending = eligible + ' AND i.attempt_id IS NULL';

async function saveItems(
  c: PoolClient,
  [app, template, mode]: string[],
  group: Group,
  ids: string[],
  id: string | null,
  reason: string | null,
  day: string,
) {
  await c.query(
    `INSERT INTO owner_portal.reminder_item
    (workspace_id,project_id,purchase_id,member_id,app_id,template_id,mode,attempt_id,reason,checked_on)
    SELECT $1,$2,entry,$3,$4,$5,$6,$7,$8,$9 FROM unnest($10::text[]) AS entry
    ON CONFLICT (workspace_id,project_id,purchase_id,member_id,app_id,template_id,mode)
    DO UPDATE SET attempt_id=excluded.attempt_id,reason=excluded.reason,checked_on=excluded.checked_on
    WHERE reminder_item.attempt_id IS NULL`,
    [
      group.workspace_id,
      group.project_id,
      group.member_id,
      app,
      template,
      mode,
      id,
      reason,
      day,
      ids,
    ],
  );
}

async function groupSend(
  c: PoolClient,
  options: WorkerOptions,
  group: Group,
  filters: [string, string, string, string, string[] | null],
) {
  const { workspace_id: workspace, project_id: project, member_id: member } = group;
  const [app, template, mode, day] = filters;
  // The same workspace advisory lock protects publication, owner grants and purchase writes.
  // Keep it through provider dispatch, with no open database transaction during network I/O.
  const locked = (
    await c.query('SELECT pg_try_advisory_lock(hashtextextended($1,16)) AS acquired', [workspace])
  ).rows[0].acquired;
  if (!locked) return { state: 'blocked' as const };
  try {
    await c.query('BEGIN');
    let delivery: { id: string; openid: string | undefined; message: ReminderMessage } | undefined;
    let unauthorized = false;
    try {
      const items = (
        await c.query<Candidate>(
          'SELECT x.id,x.title,x.due,p.title AS project_title ' +
            pending +
            ' AND p.workspace_id=$6 AND p.id=$7 AND p.member_id=$8 ORDER BY x.due,x.id',
          [...filters, workspace, project, member],
        )
      ).rows;
      if (items.length) {
        const grant = (
          await c.query<{ claim: string; recipient: Parameters<typeof openReminderRecipient>[6] }>(
            `SELECT g.claim,g.recipient FROM owner_portal.reminder_grant g
           JOIN owner_portal.member m ON m.id=g.member_id AND m.app_id=g.app_id
             AND m.identity_digest=g.identity_digest AND m.bound_at=g.bound_at
           WHERE g.member_id=$1 AND g.app_id=$2 AND g.template_id=$3 AND g.mode=$4
             AND g.used_at IS NULL AND m.deleted_at IS NULL
           ORDER BY g.granted_at,g.claim LIMIT 1 FOR UPDATE OF g`,
            [member, app, template, mode],
          )
        ).rows[0];
        const ids = items.map(({ id }) => id);
        if (grant) {
          let openid: string | undefined;
          try {
            openid = openReminderRecipient(
              options.key,
              app,
              template,
              mode,
              member,
              grant.claim,
              grant.recipient,
            );
          } catch {
            /* Closed failure, never disclose the envelope or provider identifier. */
          }
          const id = randomUUID();
          await c.query(
            'UPDATE owner_portal.reminder_grant SET used_at=clock_timestamp(),recipient=NULL WHERE claim=$1',
            [grant.claim],
          );
          await c.query(
            `INSERT INTO owner_portal.reminder_attempt
            (id,claim,workspace_id,project_id,member_id,app_id,template_id,mode,state)
            VALUES($1,$2,$3,$4,$5,$6,$7,$8,'sending')`,
            [id, grant.claim, workspace, project, member, app, template, mode],
          );
          await saveItems(c, filters.slice(0, 3) as string[], group, ids, id, null, day);
          delivery = {
            id,
            openid,
            message: reminderMessage(project, items[0].project_title ?? '', items, day),
          };
        } else {
          const bound = (
            await c.query(
              'SELECT identity_digest IS NOT NULL AND bound_at IS NOT NULL AS bound FROM owner_portal.member WHERE id=$1',
              [member],
            )
          ).rows[0]?.bound;
          await saveItems(
            c,
            filters.slice(0, 3) as string[],
            group,
            ids,
            null,
            bound ? 'not_authorized' : 'unbound',
            day,
          );
          unauthorized = true;
        }
      }
      await c.query('COMMIT'); // An attempt and its entire dedupe set are durable before any provider call.
    } catch (error) {
      await c.query('ROLLBACK').catch(() => {});
      throw error;
    }
    if (!delivery) return { state: unauthorized ? 'unauthorized' as const : 'skipped' as const };
    let outcome: NoticeOutcome = { state: 'failed', reason: 'invalid_recipient' };
    if (delivery.openid) {
      try {
        outcome = await options.sender(delivery.openid, template, delivery.message);
      } catch {
        outcome = { state: 'unknown', reason: 'transport_unknown' };
      }
    }
    await c.query(
      `UPDATE owner_portal.reminder_attempt SET state=$2,reason=$3,finished_at=clock_timestamp()
      WHERE id=$1 AND state='sending'`,
      [delivery.id, outcome.state, outcome.reason],
    );
    return outcome;
  } finally {
    await c.query('SELECT pg_advisory_unlock(hashtextextended($1,16))', [workspace]);
  }
}

export async function runPurchaseReminders(
  db: Pool,
  options: WorkerOptions,
  now = new Date(),
  testScan = false,
) {
  const { day, due } = shanghaiReminderTime(now);
  if (testScan && (options.mode === 'live' || !options.testMembers?.length))
    throw Error('isolated scan only');
  const result = {
    day, sent: 0, failed: 0, unknown: 0, unauthorized: 0, skipped: 0, blocked: 0,
    alreadyAttempted: 0, reasons: [] as string[], wechatCodes: [] as number[],
  };
  if (!testScan && !due) return result;
  const c = await db.connect();
  let failed: Error | undefined;
  try {
    const { appId, template, mode, testMembers } = options;
    const channel = [appId, template, mode];
    const lockKey = JSON.stringify(['owner-purchase-reminders', ...channel]);
    const locked = (
      await c.query('SELECT pg_try_advisory_lock(hashtextextended($1,24)) AS acquired', [lockKey])
    ).rows[0].acquired;
    if (!locked) return { ...result, blocked: 1 };
    try {
      await c.query(
        `UPDATE owner_portal.reminder_attempt SET state='unknown',reason='restart_unknown',finished_at=clock_timestamp()
        WHERE app_id=$1 AND template_id=$2 AND mode=$3 AND state='sending'
          AND ($4::uuid[] IS NULL OR member_id=ANY($4))`,
        [...channel, testMembers],
      );
      if (
        !testScan &&
        (
          await c.query(
            'SELECT 1 FROM owner_portal.reminder_run WHERE app_id=$1 AND template_id=$2 AND mode=$3 AND day=$4',
            [...channel, day],
          )
        ).rowCount
      )
        return result;
      const filters: [string, string, string, string, string[] | null] = [
        appId,
        template,
        mode,
        day,
        testMembers,
      ];
      const groups = (
        await c.query<Group>(
          'SELECT p.workspace_id,p.id AS project_id,p.member_id,min(x.due) AS closest ' +
            pending +
            ' GROUP BY p.workspace_id,p.id,p.member_id ORDER BY closest,p.workspace_id,p.id,p.member_id',
          filters,
        )
      ).rows;
      if (testScan && !groups.length) {
        const attempted = await c.query<{ count: number }>(
          'SELECT count(*)::integer AS count ' + eligible + ' AND i.attempt_id IS NOT NULL', filters,
        );
        result.alreadyAttempted = attempted.rows[0].count;
      }
      for (const group of groups) {
        const outcome = await groupSend(c, options, group, filters);
        result[outcome.state]++;
        if (testScan && 'reason' in outcome && outcome.reason && !result.reasons.includes(outcome.reason))
          result.reasons.push(outcome.reason);
        if (testScan && outcome.state === 'failed' && outcome.wechatCode !== undefined &&
            !result.wechatCodes.includes(outcome.wechatCode))
          result.wechatCodes.push(outcome.wechatCode);
      }
      if (!testScan && !result.blocked)
        await c.query(
          `INSERT INTO owner_portal.reminder_run(app_id,template_id,mode,day)
        VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING`,
          [...channel, day],
        );
      return result;
    } finally {
      await c.query('SELECT pg_advisory_unlock(hashtextextended($1,24))', [lockKey]);
    }
  } catch (error) {
    failed = error instanceof Error ? error : Error('reminder scan failed');
    throw failed;
  } finally {
    c.release(failed);
  }
}
