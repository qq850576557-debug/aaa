import {
  rotationCommand,
  changeRotation,
  RotationConflict,
  type RotationCommand,
} from '../src/lib/studio-rotation';
import type { Express } from 'express';
import { z } from 'zod';
import { owner, type AuthRequest } from './auth';
import { transaction } from './db';
import { ApiError, audit, hash } from './store';
import { canonical } from '../src/lib/history';
import {
  studioSettings,
  emptyStudio,
  studioDay,
  ruleActive,
  removeStudioStaff,
  type StudioSettings,
} from '../src/lib/studio-daily';
import { assertStudioDailyReady } from './database-readiness';
function currentSettings(value: StudioSettings, active: Set<string>, day: string) {
  const ids = [
    ...value.weekly.flat(),
    ...value.exceptions.flatMap((item) => item.people),
    ...value.rules.flatMap((rule) => rule.people),
    ...(value.rotation?.people ?? []),
  ];
  return removeStudioStaff(value, new Set(ids.filter((id) => !active.has(id))), day);
}
const added = (next: string[], previous: string[] = []) =>
  next.filter((id) => !previous.includes(id));

export function studioDailyRoutes(app: Express) {
  app.get('/api/studio-daily', async (req: AuthRequest, res, next) => {
    try {
      const result = await transaction(async (c) => {
        await assertStudioDailyReady(c);
        await c.query('SELECT revision FROM workspace_state WHERE workspace_id=$1 FOR SHARE', [
          req.actor!.workspaceId,
        ]);
        const row = (
          await c.query(
            'SELECT version,value,updated_at AS "updatedAt" FROM studio_daily WHERE workspace_id=$1',
            [req.actor!.workspaceId],
          )
        ).rows[0];
        const users = (
          await c.query(
            "SELECT id,active,COALESCE(NULLIF(display_name,''),login) AS name FROM account WHERE workspace_id=$1 ORDER BY id",
            [req.actor!.workspaceId],
          )
        ).rows;
        const now = Date.now();
        const day = studioDay(now);
        const value = currentSettings(
          row?.value ?? emptyStudio(),
          new Set(users.filter((u) => u.active).map((u) => u.id)),
          day,
        );
        if (!req.actor!.owner)
          value.rules = value.rules.filter(
            (r) =>
              ruleActive(r, day) &&
              (r.people.includes(req.actor!.id) || (!r.people.length && !r.needsAssignment)),
          );
        return {
          version: row?.version || 0,
          value,
          users,
          owner: req.actor!.owner,
          day,
          serverTime: now,
          updatedAt: row?.updatedAt || null,
        };
      });
      res.set('Cache-Control', 'no-store').json(result);
    } catch (e) {
      next(e);
    }
  });
  const write: import('express').RequestHandler = async (request, res, next) => {
    const req = request as AuthRequest;
    const rotation = req.path.endsWith('/rotation');
    try {
      const b = z
        .object({
          requestId: z.uuid(),
          version: z.number().int().min(0),
          value: rotation ? rotationCommand : studioSettings,
        })
        .strict()
        .parse(req.body);
      const result = await transaction(async (c) => {
        await assertStudioDailyReady(c);
        const a = req.actor!;
        // Reuse the existing writable workspace lock row; cloud_workspace is SELECT-only
        // for the production app role. FOR UPDATE there would fail with SQLSTATE 42501.
        const locked = await c.query(
          'SELECT revision FROM workspace_state WHERE workspace_id=$1 FOR UPDATE',
          [a.workspaceId],
        );
        if (locked.rowCount !== 1)
          throw new ApiError(503, '工作空间状态未就绪；输入内容保留，请联系管理员');
        const digest = hash(canonical(rotation ? { rotation, body: b } : b));
        const receipt = (
          await c.query(
            'SELECT * FROM studio_daily_submission WHERE workspace_id=$1 AND request_id=$2',
            [a.workspaceId, b.requestId],
          )
        ).rows[0];
        if (receipt) {
          if (receipt.actor_id !== a.id || receipt.body_hash !== digest)
            throw new ApiError(409, '重复提交编号冲突');
          return { version: receipt.version };
        }
        const old = (
          await c.query('SELECT version,value FROM studio_daily WHERE workspace_id=$1', [
            a.workspaceId,
          ])
        ).rows[0];
        if ((old?.version || 0) !== b.version)
          throw new ApiError(409, '设置已被其他负责人修改，请保留草稿并重新读取');
        const valid = new Set<string>(
          (
            await c.query('SELECT id FROM account WHERE workspace_id=$1 AND active', [
              a.workspaceId,
            ])
          ).rows.map((r) => r.id),
        );
        const now = Date.now();
        const day = studioDay(now);
        const previous = currentSettings(old?.value ?? emptyStudio(), valid, day);
        const cmd = rotation ? (b.value as RotationCommand) : undefined;
        let value: StudioSettings;
        let newPeople: string[];
        if (cmd) {
          try {
            value = {
              ...previous,
              rotation: changeRotation(
                previous.rotation,
                cmd,
                b.requestId,
                new Date(now).toISOString(),
                day,
              ),
            };
            newPeople = cmd.action === 'configure' ? cmd.people : [];
          } catch (e) {
            throw new ApiError(e instanceof RotationConflict ? 409 : 400, (e as Error).message);
          }
        } else {
          const settings = b.value as StudioSettings;
          if (
            settings.rotation &&
            ![old?.value.rotation, previous.rotation].some(
              (r) => canonical(settings.rotation) === canonical(r),
            )
          )
            throw new ApiError(400, '轮值请使用专用操作，历史不能覆盖');
          value = {
            ...settings,
            rotation: previous.rotation,
            rules: settings.rules.map((rule) => {
              const before = previous.rules.find((item) => item.id === rule.id);
              // Editing text must not convert a vacant rule into a company-wide assignment.
              return before?.needsAssignment && !added(rule.people, before.people).length
                ? { ...rule, needsAssignment: true }
                : rule;
            }),
          };
          newPeople = [
            ...value.rules.flatMap((rule) =>
              added(rule.people, previous.rules.find((item) => item.id === rule.id)?.people),
            ),
            ...value.weekly.flatMap((ids, i) => added(ids, previous.weekly[i])),
            ...value.exceptions.flatMap((item) =>
              added(
                item.people,
                previous.exceptions.find((prior) => prior.date === item.date)?.people,
              ),
            ),
          ];
        }
        if (newPeople.some((id) => !valid.has(id)))
          throw new ApiError(400, '请选择当前工作室有效账号');
        const version = b.version + 1;
        await c.query(
          'INSERT INTO studio_daily VALUES($1,$2,$3,$4,now()) ON CONFLICT(workspace_id) DO UPDATE SET version=$2,value=$3,updated_by=$4,updated_at=now()',
          [a.workspaceId, version, JSON.stringify(value), a.id],
        );
        await c.query('INSERT INTO studio_daily_submission VALUES($1,$2,$3,$4,$5)', [
          a.workspaceId,
          b.requestId,
          a.id,
          digest,
          version,
        ]);
        await audit(c, a, 'studio.daily.update', undefined, {
          entityType: 'studio_daily',
          entityId: a.workspaceId,
          operation: 'update',
          changedFields: cmd
            ? ['rotation:' + cmd.action]
            : ['rules', 'weekly', 'exceptions', 'cleaning'],
        });
        return { version };
      });
      res.json(result);
    } catch (e) {
      next(e);
    }
  };
  app.put('/api/studio-daily', owner, write);
  app.post('/api/studio-daily/rotation', owner, write);
}
