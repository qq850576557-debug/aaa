import type { Express } from 'express';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { owner, type AuthRequest } from './auth';
import { transaction } from './db';
import { ApiError, audit, departedAccount, getState, hash, type Actor } from './store';
import { isHistorical } from '../src/lib/model';
import { canonical } from '../src/lib/history';
import { primaryPerson } from '../src/lib/person-links';
import { taskStaffIds } from '../src/lib/people';
import {
  emptyStudio,
  removeStudioStaff,
  studioDay,
  type StudioSettings,
} from '../src/lib/studio-daily';
import { rotationPreview } from '../src/lib/studio-rotation';

type Db = Pick<PoolClient, 'query'>;
type Action = 'suspend' | 'depart' | 'restore' | 'delete';
const idList = z.array(z.string().min(1).max(100)).min(1).max(100);
export const employeePreviewStamp = z.string().regex(/^[0-9a-f]{64}$/);

async function scope(c: Db, actor: Actor, id: string, write: boolean) {
  const workspace = actor.workspaceId;
  // Workspace -> account is the same order used by assignment, reminder and rotation writers.
  const state = await getState(c, workspace, write ? 'UPDATE' : 'SHARE');
  const account = (
    await c.query<{
      active: boolean;
      deleted: boolean;
      departed: boolean;
      purchase_grant: boolean;
    }>(
      `SELECT a.active,to_jsonb(a)->>'deleted_at' IS NOT NULL AS deleted,${departedAccount} AS departed,
        to_jsonb(a)->>'purchase_collaboration'='true' AS purchase_grant
     FROM account a JOIN cloud_workspace w ON w.id=a.workspace_id
     WHERE a.workspace_id=$1 AND a.id=$2 AND a.role='employee' AND a.id<>w.owner_account_id
     ${write ? 'FOR UPDATE OF a' : ''}`,
      [workspace, id],
    )
  ).rows[0];
  if (!account) throw new ApiError(404, '员工账号不存在或为最高负责人');
  const studio = (
    await c.query<{ version: number; value: StudioSettings }>(
      'SELECT version,value FROM studio_daily WHERE workspace_id=$1',
      [workspace],
    )
  ).rows[0];
  const people = state.data.people ?? [];
  const linked = people.filter((p) => p.employeeAccountId === id);
  const roots = new Set(linked.map((p) => p.id));
  const ids = new Set(
    people.filter((p) => roots.has(primaryPerson(people, p.id))).map((p) => p.id),
  );
  const relevant = (staffIds: string[] = []) => staffIds.some((personId) => ids.has(personId));
  const projects = state.data.projects.filter((p) => !isHistorical(p));
  const projectIds = new Set(projects.map((p) => p.id));
  const trades = state.data.trades.filter(
    (t) => projectIds.has(t.projectId) && relevant(t.staffIds),
  );
  const tradeProjects = new Set(trades.map((t) => t.projectId));
  const tasks = state.data.tasks.filter(
    (t) =>
      projectIds.has(t.projectId) &&
      t.status !== '已完成' &&
      (relevant(taskStaffIds(state.data, t)) || (!t.staffAssignment && relevant(t.staffIds))),
  );
  const taskProjects = new Set(tasks.map((t) => t.projectId));
  const day = studioDay();
  const value = studio?.value ?? emptyStudio();
  const clean = removeStudioStaff(value, new Set([id]), day);
  const nextDuty =
    value.rotation &&
    rotationPreview(value.rotation, day, value.rotation.people.length).find((r) => r.person === id);
  const status = account.deleted
    ? 'deleted'
    : account.active
      ? 'active'
      : account.departed
        ? 'departed'
        : 'suspended';
  const preview = {
    status,
    stamp: hash(canonical([workspace, id, status, state.revision, studio?.version ?? 0, day])),
    linked: linked.map(({ id, name, role }) => ({ id, name, role })),
    projects: projects
      .filter((p) => relevant(p.staffIds) || tradeProjects.has(p.id) || taskProjects.has(p.id))
      .map(({ id, name }) => ({ id, name })),
    tasks: tasks.map(({ id, name, projectId }) => ({ id, name, projectId })),
    duty: {
      inRotation: value.rotation?.people.includes(id) ?? false,
      nextDate: nextDuty?.planned,
      weekly: value.weekly.flat().filter((person) => person === id).length,
      exceptions: value.exceptions
        .filter((entry) => entry.date >= day && entry.people.includes(id))
        .map(({ date }) => date),
    },
    rules: value.rules
      .filter((rule, index) => clean.rules[index] !== rule)
      .map(({ id, text }) => ({ id, text })),
  };
  return { state, studio, clean, preview, purchaseGrant: account.purchase_grant };
}

async function touchWorkspace(c: Db, workspaceId: string, revision: number) {
  await c.query('UPDATE workspace_state SET revision=$2 WHERE workspace_id=$1', [
    workspaceId,
    revision,
  ]);
  await c.query("SELECT pg_notify('chunmo_updates',$1)", [
    JSON.stringify({ workspaceId, revision }),
  ]);
}

export async function changeEmployee(
  c: Db,
  actor: Actor,
  id: string,
  action: Action,
  stamp?: string,
) {
  if (!actor.owner) throw new ApiError(403, '仅最高负责人可管理员工状态');
  if (id === actor.id) throw new ApiError(409, '不能停用或删除负责人账号');
  const { state, studio, clean, preview, purchaseGrant } = await scope(c, actor, id, true);
  if (preview.status === 'deleted') {
    if (action === 'delete') return;
    throw new ApiError(404, '员工账号已删除');
  }
  if (stamp && stamp !== preview.stamp) throw new ApiError(409, '关联事项已变化，请重新查看后确认');
  if (preview.status === 'departed' && action === 'suspend')
    throw new ApiError(409, '账号已离职，请重新查看当前状态');
  const active = action === 'restore';
  if (active && preview.status === 'active') return;

  if (action === 'delete')
    await c.query(
      'UPDATE account SET deleted_at=now(),active=false WHERE workspace_id=$1 AND id=$2',
      [actor.workspaceId, id],
    );
  else
    await c.query('UPDATE account SET active=$3 WHERE workspace_id=$1 AND id=$2', [
      actor.workspaceId,
      id,
      active,
    ]);
  await c.query('DELETE FROM auth_session WHERE account_id=$1', [id]);

  // A temporary suspension retains the verified binding for a later fresh sign-in.
  if (action === 'depart' || action === 'delete') {
    if (purchaseGrant)
      await c.query('UPDATE account SET purchase_collaboration=NULL WHERE workspace_id=$1 AND id=$2', [actor.workspaceId, id]);
    if (
      (await c.query("SELECT to_regclass('public.employee_wechat_binding') AS binding")).rows[0]
        .binding
    )
      await c.query('DELETE FROM employee_wechat_binding WHERE account_id=$1', [id]);
    await c.query('DELETE FROM project_permission WHERE workspace_id=$1 AND account_id=$2', [
      actor.workspaceId,
      id,
    ]);
    await c.query('DELETE FROM assessment_recorder WHERE workspace_id=$1 AND account_id=$2', [
      actor.workspaceId,
      id,
    ]);
    await c.query('DELETE FROM material_operator WHERE workspace_id=$1 AND account_id=$2', [
      actor.workspaceId,
      id,
    ]);
  }
  if (studio && canonical(studio.value) !== canonical(clean)) {
    await c.query(
      'UPDATE studio_daily SET version=version+1,value=$2,updated_by=$3,updated_at=now() WHERE workspace_id=$1',
      [actor.workspaceId, JSON.stringify(clean), actor.id],
    );
  }
  const employmentStatus =
    action === 'delete'
      ? 'deleted'
      : action === 'depart'
        ? 'departed'
        : action === 'suspend'
          ? 'suspended'
          : undefined;
  await touchWorkspace(c, actor.workspaceId, state.revision + 1);
  await audit(
    c,
    actor,
    action === 'delete' ? 'account.delete' : 'account.lifecycle.' + action,
    state.revision + 1,
    {
      entityType: 'account',
      entityId: id,
      operation: action === 'delete' ? 'delete' : 'update',
      before: { status: preview.status },
      after: {
        status: employmentStatus ?? 'active',
        projects: preview.projects.map((p) => p.id),
        tasks: preview.tasks.map((t) => t.id),
        rules: preview.rules.map((r) => ({
          id: r.id,
          assigned: studio?.value.rules.find((x) => x.id === r.id)?.people,
        })),
        duty: preview.duty,
      },
      changedFields: ['active', 'sessions', 'dailyAssignments', 'dutyRotation', 'employmentStatus'],
    },
  );
}

export function employeeLifecycleRoutes(
  app: Express,
  revokeStreams: (id: string) => void,
  deletionEnabled: boolean,
) {
  const path = '/api/accounts/:id';
  app.get(path + '/lifecycle', owner, async (req: AuthRequest, res) => {
    const { preview, state } = await transaction((c) =>
      scope(c, req.actor!, String(req.params.id), false),
    );
    if (preview.status === 'deleted') throw new ApiError(404, '员工账号已删除');
    res.set('Cache-Control', 'no-store').json({
      ...preview,
      candidates: (state.data.people ?? [])
        .filter(
          (p) =>
            p.active &&
            !p.deleted &&
            !p.hiddenFromSelectors &&
            !p.identityLink &&
            !p.employeeAccountId,
        )
        .map(({ id, name, role, trade }) => ({ id, name, role, trade })),
    });
  });
  app.put(path + '/person-links', owner, async (req: AuthRequest, res) => {
    const { people: ids, stamp } = z
      .object({ people: idList, stamp: employeePreviewStamp })
      .strict()
      .parse(req.body);
    const actor = req.actor!,
      id = String(req.params.id);
    await transaction(async (c) => {
      const { preview, state } = await scope(c, actor, id, true);
      if (preview.status === 'deleted' || preview.stamp !== stamp)
        throw new ApiError(409, '账号或人员档案已变化，请重新核对');
      const people = state.data.people ?? [];
      const selected = new Set(ids);
      const candidates = people.filter(
        (p) =>
          selected.has(p.id) &&
          p.active &&
          !p.deleted &&
          !p.employeeAccountId &&
          !p.identityLink &&
          !p.hiddenFromSelectors,
      );
      if (candidates.length !== selected.size)
        throw new ApiError(400, '请选择未关联的在职人员档案');
      await touchWorkspace(c, actor.workspaceId, state.revision + 1);
      await audit(c, actor, 'account.person-links', state.revision + 1, {
        entityType: 'account',
        entityId: id,
        operation: 'update',
        after: { people: [...selected] },
        changedFields: ['personLinks'],
      });
    });
    res.json({ ok: true });
  });
  if (deletionEnabled)
    app.delete(path, owner, async (req: AuthRequest, res) => {
      const { stamp } = z
        .object({ stamp: employeePreviewStamp.optional() })
        .strict()
        .parse(req.body ?? {});
      const id = String(req.params.id);
      await transaction((c) => changeEmployee(c, req.actor!, id, 'delete', stamp));
      revokeStreams(id);
      res.json({ ok: true });
    });
}
