import type { Request, Router } from 'express';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { ApiError } from './store';
import type { OwnerWechat } from './owner-wechat';
import type { OwnerPortalOptions } from './owner-portal';
import { sealReminderRecipient } from './owner-reminder-crypto';
import { reminderSettings } from './owner-reminder-settings';
import { mockReminderSender, runPurchaseReminders } from './owner-reminder-worker';

type Identity = { id: string; hash: string };
type Digest = (purpose: string, ...values: string[]) => string;
export type ReminderTestScan = (member: string) => ReturnType<typeof runPurchaseReminders>;

export function memberReminderEnabled(wechat: OwnerWechat, member: string) {
  const settings = reminderSettings();
  return (
    !!settings &&
    !!wechat.openId &&
    (!settings.testMembers || settings.testMembers.includes(member))
  );
}

export function ownerReminderRoutes(
  router: Router,
  db: Pool,
  current: (req: Request) => Promise<Identity>,
  key: string,
  wechat: OwnerWechat,
  digest: Digest,
  testScan?: ReminderTestScan,
) {
  const path = '/purchase-reminders';
  const settings = reminderSettings();
  const channel = settings ? [wechat.appId, settings.template, settings.mode] : [];
  const permits = (member: string) => memberReminderEnabled(wechat, member);
  const source = (req: Request) => {
    if (
      req.get('origin') ||
      !req.get('referer')?.startsWith(`https://servicewechat.com/${wechat.appId}/`)
    )
      throw new ApiError(403, '小程序请求来源不允许');
  };
  const quota = async (session: string) => {
    const row = (
      await db.query('SELECT owner_portal.reminder_quota($1,$2,$3,$4) AS quota', [
        session,
        ...channel,
      ])
    ).rows[0];
    if (row.quota === null) throw new ApiError(403, '暂无有效住宅授权');
    return {
      enabled: true,
      mode: settings!.mode,
      templateId: settings!.template,
      quota: row.quota,
      ...(testScan && settings?.mode !== 'live' ? { testable: true } : {}),
    };
  };
  const limit = async (purpose: string, member: string, max: number) => {
    const rate = (
      await db.query(
        `INSERT INTO owner_portal.login_limit VALUES($1,1,now()+interval '1 minute')
         ON CONFLICT(digest) DO UPDATE SET
           attempts=CASE WHEN login_limit.expires_at<=now() THEN 1 ELSE login_limit.attempts+1 END,
           expires_at=CASE WHEN login_limit.expires_at<=now() THEN now()+interval '1 minute' ELSE login_limit.expires_at END
         RETURNING attempts`,
        [digest(purpose, member)],
      )
    ).rows[0].attempts;
    if (rate > max) throw new ApiError(429, '操作频繁，请稍后重试');
  };
  router.get(path, async (req, res) => {
    const member = await current(req);
    if (!permits(member.id)) {
      res.json({ enabled: false });
      return;
    }
    source(req);
    res.json(await quota(member.hash));
  });
  router.post(path + '/consent', async (req, res) => {
    const member = await current(req);
    if (!permits(member.id)) throw new ApiError(404, '采购订阅提醒暂未开放');
    source(req);
    if (!req.is('application/json')) throw new ApiError(415, '需要JSON请求');
    const { code, templateId } = z
      .object({
        code: z.string().regex(/^[a-zA-Z0-9_-]{1,256}$/),
        templateId: z.literal(settings!.template),
      })
      .strict()
      .parse(req.body);
    const claim = digest('owner-reminder-claim', wechat.appId, code);
    const register = async (identity: string | null, recipient: object | null) =>
      (
        await db.query('SELECT owner_portal.reminder_consent($1,$2,$3,$4,$5,$6,$7) AS accepted', [
          member.hash,
          ...channel,
          claim,
          identity,
          recipient,
        ])
      ).rows[0].accepted === true;
    if (!(await register(null, null))) {
      await limit('owner-reminder-rate', member.id, 12);
      const openid = await wechat.openId!(code);
      const sealed = sealReminderRecipient(
        key,
        wechat.appId,
        templateId,
        settings!.mode,
        member.id,
        claim,
        openid,
      );
      if (
        !(await register(digest('wechat', wechat.appId, openid), sealed)) &&
        !(await register(null, null))
      )
        throw new ApiError(409, '微信身份或住宅授权已变化，请重新打开采购提醒');
    }
    res.json(await quota(member.hash));
  });
  if (testScan && settings && settings.mode !== 'live') {
    router.post(path + '/test-run', async (req, res) => {
      const member = await current(req);
      if (!permits(member.id)) throw new ApiError(404, '采购提醒测试暂未开放');
      source(req);
      if (!req.is('application/json')) throw new ApiError(415, '需要JSON请求');
      z.object({}).strict().parse(req.body);
      await quota(member.hash);
      await limit('owner-reminder-test-rate', member.id, 6);
      const result = await testScan(member.id);
      res.json({ ...(await quota(member.hash)), result });
    });
  }
}

export async function staffReminderStatus(
  c: PoolClient,
  wechat: OwnerWechat | undefined,
  workspace: string,
  project: string,
  purchase: string,
  purchasable: boolean,
) {
  const settings = reminderSettings();
  if (!settings || !wechat?.openId) return;
  const { rows } = await c.query<{ state: 'unauthorized' | 'pending' | 'sent' | 'failed' | null }>(
    `SELECT CASE WHEN a.state='sent' THEN 'sent'
      WHEN a.state IN ('failed','unknown') THEN 'failed'
      WHEN a.state='sending' THEN 'pending' WHEN NOT $8::boolean THEN NULL
      WHEN g.claim IS NULL THEN 'unauthorized' ELSE 'pending' END AS state
    FROM owner_portal.available_project p JOIN owner_portal.member m ON m.id=p.member_id
    LEFT JOIN owner_portal.reminder_item i ON i.workspace_id=p.workspace_id AND i.project_id=p.id
      AND i.member_id=p.member_id AND i.purchase_id=$3 AND i.app_id=$4 AND i.template_id=$5 AND i.mode=$6
    LEFT JOIN owner_portal.reminder_attempt a ON a.id=i.attempt_id
    LEFT JOIN LATERAL (SELECT q.claim FROM owner_portal.reminder_grant q
      WHERE q.member_id=p.member_id AND q.app_id=$4 AND q.template_id=$5 AND q.mode=$6
        AND q.identity_digest=m.identity_digest AND q.bound_at=m.bound_at AND q.used_at IS NULL LIMIT 1) g ON true
    WHERE p.workspace_id=$1 AND p.id=$2 AND (m.app_id IS NULL OR m.app_id=$4)
      AND ($7::uuid[] IS NULL OR p.member_id=ANY($7))`,
    [
      workspace,
      project,
      purchase,
      wechat.appId,
      settings.template,
      settings.mode,
      settings.testMembers,
      purchasable,
    ],
  );
  const counts = { pending: 0, sent: 0, unauthorized: 0, failed: 0 };
  for (const { state } of rows) if (state) counts[state]++;
  if (!purchasable && !Object.values(counts).some(Boolean)) return;
  return { counts, simulated: settings.mode === 'mock' };
}

export function createReminderWorker(pool: Pool, portal: OwnerPortalOptions | undefined) {
  const settings = reminderSettings();
  if (!settings || !portal?.wechat.openId) return;
  const { wechat, key } = portal;
  if (settings.mode !== 'mock' && !wechat.sendReminder) return;
  const sender =
    settings.mode === 'mock'
      ? mockReminderSender
      : (id: string, template: string, message: Parameters<typeof mockReminderSender>[2]) =>
          wechat.sendReminder!(id, template, message, settings.mode === 'trial');
  return (testScan = false, member?: string) => {
    if (member && (!testScan || !settings.testMembers?.includes(member)))
      throw new ApiError(404, '采购提醒测试暂未开放');
    return runPurchaseReminders(
      pool,
      { ...settings, testMembers: member ? [member] : settings.testMembers, appId: wechat.appId, key, sender },
      new Date(),
      testScan,
    );
  };
}

export async function assertReminderReady(staff: Pool, portal: OwnerPortalOptions | undefined) {
  if (!createReminderWorker(staff, portal)) return;
  const result = await staff.query(`SELECT
    has_table_privilege(current_user,'owner_portal.reminder_grant','SELECT')
    AND has_column_privilege(current_user,'owner_portal.reminder_grant','recipient','UPDATE')
    AND has_table_privilege(current_user,'owner_portal.reminder_item','SELECT,INSERT')
    AND has_table_privilege(current_user,'owner_portal.reminder_attempt','SELECT,INSERT')
    AND has_table_privilege(current_user,'owner_portal.reminder_run','SELECT,INSERT') AS ready`);
  const owner = await portal!.db.query(`SELECT has_function_privilege(current_user,
    'owner_portal.reminder_consent(text,text,text,text,text,text,jsonb)','EXECUTE')
    AND has_function_privilege(current_user,'owner_portal.reminder_quota(text,text,text,text)','EXECUTE')
    AND NOT has_table_privilege(current_user,'owner_portal.reminder_grant','SELECT,INSERT,UPDATE,DELETE') AS ready`);
  if (!result.rows[0]?.ready || !owner.rows[0]?.ready)
    throw Error('Purchase reminder database permissions incomplete');
}
