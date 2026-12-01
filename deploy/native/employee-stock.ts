import type { Client, PoolClient } from 'pg';
import { z } from 'zod';
import { audit, departedAccount, hash, type Actor } from '../../server/store';
import { canonical } from '../../src/lib/history';
import {
  removeStudioStaff,
  studioDay,
  studioSettings,
  type StudioSettings,
} from '../../src/lib/studio-daily';

type Db = Pick<Client | PoolClient, 'query'>;
type Studio = { version: number; value: StudioSettings };
const uid = z.string().min(1).max(100);
export const confirmedEmployeeLinks = z
  .array(
    z
      .object({
        workspace: uid,
        account: uid,
        person: uid,
      })
      .strict(),
  )
  .min(1)
  .max(200);
type Links = z.infer<typeof confirmedEmployeeLinks>;
const action = 'account.lifecycle.stock-cleanup';

async function load(db: Db, lock: boolean) {
  const { rows: workspaces } = await db.query<{
    id: string;
    owner: string;
    revision: string;
    value: { people?: Profile[] };
  }>(`SELECT w.id,w.owner_account_id AS owner,s.revision,s.data AS value
    FROM cloud_workspace w JOIN workspace_state s ON s.workspace_id=w.id
    ORDER BY w.id ${lock ? 'FOR UPDATE OF s' : ''}`);
  const { rows: accounts } = await db.query<{
    workspace: string;
    id: string;
    name: string;
    status: string;
  }>(`SELECT a.workspace_id AS workspace,a.id,coalesce(nullif(a.display_name,''),a.login) AS name,
    CASE WHEN a.deleted_at IS NOT NULL THEN 'deleted' WHEN a.active THEN 'active'
         WHEN ${departedAccount} THEN 'departed' ELSE 'suspended' END AS status
    FROM account a JOIN cloud_workspace w ON w.id=a.workspace_id
    WHERE a.role='employee' AND a.id<>w.owner_account_id ORDER BY a.workspace_id,a.id`);
  const { rows: links } = await db.query<{ workspace: string; account: string; person: string }>(
    `SELECT e.workspace_id AS workspace,e.entity_id AS account,link.person
     FROM audit_event e CROSS JOIN LATERAL jsonb_array_elements_text(e.after_value->'people') AS link(person)
     WHERE e.entity_type='account' AND e.action='account.person-links'
     ORDER BY e.workspace_id,e.entity_id,link.person`,
  );
  const { rows: settings } = await db.query<Studio & { workspace: string }>(
    'SELECT workspace_id AS workspace,version,value FROM studio_daily ORDER BY workspace_id',
  );
  if (
    [...accounts, ...links, ...settings].some(
      (row) => !workspaces.some((w) => w.id === row.workspace),
    )
  )
    throw Error('有账号、档案关联或排班缺少工作空间，请先核对来源');
  return workspaces.map((w) => ({
    ...w,
    accounts: accounts.filter((a) => a.workspace === w.id),
    links: links.filter((link) => link.workspace === w.id),
    studio: settings.find((row) => row.workspace === w.id),
  }));
}

type Profile = {
  id: string;
  name: string;
  role: string;
  deleted?: boolean;
  active: boolean;
  identityLink?: unknown;
};
type Workspace = Awaited<ReturnType<typeof load>>[number];
function actor(w: Workspace): Actor {
  return { workspaceId: w.id, id: w.owner, login: 'Workbench 负责人发布操作', owner: true };
}

export async function employeeStockPlan(db: Db, lock = false, day = studioDay()) {
  const workspaces = await load(db, lock);
  const summary = workspaces.map((w) => {
    const profiles = w.value.people ?? [];
    const byPerson = new Map<string, string[]>();
    for (const link of w.links)
      byPerson.set(link.person, [...(byPerson.get(link.person) ?? []), link.account]);
    const duplicateLinks = [...byPerson].flatMap(([person, ids]) =>
      ids.length > 1 ? [{ person, accounts: ids, conflictingAccounts: new Set(ids).size > 1 }] : [],
    );
    const invalidLinks = w.links.filter(
      (link) =>
        !w.accounts.some((a) => a.id === link.account) ||
        !profiles.some((p) => p.id === link.person),
    );
    const accounted = w.accounts.map((a) => ({
      ...a,
      profiles: [
        ...new Set(w.links.filter((link) => link.account === a.id).map((link) => link.person)),
      ],
    }));
    const value = w.studio?.value;
    if (value) studioSettings.parse(value);
    const residual = !value
      ? []
      : w.accounts
          .filter((a) => a.status !== 'active')
          .flatMap((a) => {
            const rotation = value.rotation?.people.includes(a.id) ?? false;
            const weekdays = value.weekly.flatMap((ids, i) => (ids.includes(a.id) ? [i] : []));
            const dates = value.exceptions
              .filter((item) => item.date >= day && item.people.includes(a.id))
              .map((item) => item.date);
            const rules = value.rules
              .filter((rule) => (!rule.to || rule.to >= day) && rule.people.includes(a.id))
              .map((rule) => rule.id);
            return rotation || weekdays.length || dates.length || rules.length
              ? [{ ...a, rotation, weekdays, dates, rules }]
              : [];
          });
    const referenced = value
      ? [
          ...(value.rotation?.people ?? []),
          ...value.weekly.flat(),
          ...value.exceptions.filter((item) => item.date >= day).flatMap((item) => item.people),
          ...value.rules
            .filter((rule) => !rule.to || rule.to >= day)
            .flatMap((rule) => rule.people),
        ]
      : [];
    const knownAccounts = new Set([w.owner, ...w.accounts.map((a) => a.id)]);
    const unknownScheduleIds = [
      ...new Set(referenced.filter((id) => !knownAccounts.has(id))),
    ].sort();
    const ids = residual.filter((a) => ['deleted', 'departed'].includes(a.status)).map((a) => a.id);
    const next = value && ids.length ? removeStudioStaff(value, new Set(ids), day) : undefined;
    return {
      w,
      next,
      ids,
      report: {
        workspace: w.id,
        unlinkedAccounts: accounted.filter((a) => !a.profiles.length),
        unlinkedProfiles: profiles
          .filter((p) => !p.deleted && !p.identityLink && !byPerson.has(p.id))
          .map(({ id, name, role, active }) => ({ id, name, role, active })),
        accountsWithMultipleProfiles: accounted.filter((a) => a.profiles.length > 1),
        unknownScheduleIds,
        duplicateLinks,
        invalidLinks,
        residual,
      },
    };
  });
  const plan = summary
    .filter((row) => row.next)
    .map((row) => ({
      w: row.w,
      next: row.next!,
      ids: row.ids,
    }));
  const stamp = hash(canonical([day, plan.map(({ w, ids }) => [w.id, w.studio, ids])]));
  return {
    report: {
      chinaDate: day,
      cleanupStamp: stamp,
      cleanupAccounts: plan.flatMap((row) => row.ids).length,
      workspaces: summary.map((row) => row.report),
    },
    plan,
    workspaces,
  };
}

async function writeStudio(db: Db, w: Workspace, value: StudioSettings) {
  const version = w.studio!.version;
  const result = await db.query(
    'UPDATE studio_daily SET version=version+1,value=$3,updated_by=$4,updated_at=now() WHERE workspace_id=$1 AND version=$2',
    [w.id, version, JSON.stringify(value), w.owner],
  );
  if (result.rowCount !== 1) throw Error('值日设置版本已变化，请重新预检');
}

function ambiguous(report: Awaited<ReturnType<typeof employeeStockPlan>>['report']) {
  return report.workspaces.some(
    (w) => w.duplicateLinks.some((row) => row.conflictingAccounts) || w.invalidLinks.length,
  );
}

export async function applyEmployeeStock(db: Db, stamp: string) {
  const { report, plan } = await employeeStockPlan(db, true);
  if (!plan.length || stamp !== report.cleanupStamp || ambiguous(report))
    throw Error('清理预览已变化、没有可清理条目或存在不明确的身份关联');
  for (const { w, next, ids } of plan) {
    await writeStudio(db, w, next);
    await audit(db, actor(w), action, undefined, {
      entityType: 'studio_daily',
      entityId: w.id,
      operation: 'update',
      before: { stamp, studio: w.studio },
      after: {
        stamp,
        version: w.studio!.version + 1,
        digest: hash(canonical(next)),
        accounts: ids,
      },
      changedFields: ['rotation', 'weekly', 'exceptions', 'rules'],
    });
  }
  return { cleaned: report.cleanupAccounts, rollbackStamp: stamp };
}

export async function undoEmployeeStock(db: Db, stamp: string) {
  const workspaces = await load(db, true);
  const { rows } = await db.query<{
    workspace_id: string;
    before_value: { studio: Studio };
    after_value: { version: number; digest: string };
  }>(
    `SELECT workspace_id,before_value,after_value FROM audit_event
     WHERE action=$1 AND after_value->>'stamp'=$2 ORDER BY workspace_id`,
    [action, stamp],
  );
  if (!rows.length) throw Error('未找到该批次的清理审计');
  for (const row of rows) {
    const w = workspaces.find((workspace) => workspace.id === row.workspace_id);
    if (
      !w?.studio ||
      w.studio.version !== row.after_value.version ||
      hash(canonical(w.studio.value)) !== row.after_value.digest
    )
      throw Error('清理后的排班已有变更，已停止，需人工核对该工作空间');
    await writeStudio(db, w, row.before_value.studio.value);
    await audit(db, actor(w), 'account.lifecycle.stock-rollback', undefined, {
      entityType: 'studio_daily',
      entityId: w.id,
      operation: 'update',
      before: { cleanupStamp: stamp, version: w.studio.version },
      after: { version: w.studio.version + 1 },
      changedFields: ['rotation', 'weekly', 'exceptions', 'rules'],
    });
  }
  return { restored: rows.length };
}

export async function checkEmployeeStockRollback(db: Db) {
  const workspaces = await load(db, false);
  const incompatible = workspaces
    .filter(
      (w) =>
        w.studio &&
        (w.studio.value.rotation?.people.length === 0 ||
          w.studio.value.rules.some((r) => r.needsAssignment)),
    )
    .map((w) => w.id);
  if (incompatible.length)
    throw Error(
      '旧版无法读取这些排班状态，请先核对或按批次撤回清理：' + JSON.stringify(incompatible),
    );
}

export async function linkConfirmedEmployees(db: Db, confirmed: Links) {
  const { workspaces, report } = await employeeStockPlan(db, true);
  if (ambiguous(report)) throw Error('发现跨账号冲突或无效旧关联，请先人工核对');
  const found = new Set<string>();
  for (const input of confirmed) {
    const w = workspaces.find((row) => row.id === input.workspace);
    const person = w?.value.people?.find((p) => p.id === input.person);
    if (
      !w ||
      !w.accounts.some((a) => a.id === input.account && a.status === 'deleted') ||
      !person ||
      person.identityLink
    )
      throw Error('历史已删除账号或主档案编号无效，请人工复核');
    const key = JSON.stringify([input.workspace, input.person]);
    if (found.has(key) || w.links.some((link) => link.person === input.person))
      throw Error('档案已关联或确认清单中存在重复项');
    found.add(key);
    const updated = await db.query(
      'UPDATE workspace_state SET revision=revision+1 WHERE workspace_id=$1 RETURNING revision',
      [w.id],
    );
    await audit(db, actor(w), 'account.person-links', Number(updated.rows[0].revision), {
      entityType: 'account',
      entityId: input.account,
      operation: 'update',
      after: { people: [input.person], source: 'confirmed-legacy-id' },
      changedFields: ['personLinks'],
    });
  }
  return { linked: found.size };
}
