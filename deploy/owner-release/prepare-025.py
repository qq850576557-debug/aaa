"""Check or install the global employee purchase permission on the formal database."""
import json
from pathlib import Path
import runpy
import sys

reminders = runpy.run_path(str(Path(__file__).with_name('prepare-024.py')))
purchase = reminders['purchase']
retirement = reminders['retirement']
baseline = reminders['baseline']
NAME = '025_employee_purchase_permission.sql'
DIGEST = 'f8792d0f2e78d6ebe7223318f4549786a799818817b965a5221ff9aa3d1d78ce'

READY = """
DO $permission_ready$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid='public.account'::regclass
      AND attname='purchase_collaboration' AND NOT (attisdropped OR attnotnull OR atthasdef)
      AND atttypid='boolean'::regtype)
    OR NOT has_column_privilege('cm_stg_app','public.account','purchase_collaboration','SELECT')
    OR NOT has_column_privilege('cm_stg_app','public.account','purchase_collaboration','UPDATE')
    OR NOT has_column_privilege('cm_stg_app','public.project_permission','can_write','UPDATE')
    OR NOT has_column_privilege('cm_stg_backup','public.account','purchase_collaboration','SELECT')
    OR has_column_privilege('cm_stg_owner_runtime','public.account','purchase_collaboration','SELECT,UPDATE')
  THEN RAISE EXCEPTION '025 结构或员工与业主权限隔离核验失败'; END IF;
END
$permission_ready$;
"""


def render(source, apply):
    checked = baseline['checked']
    migrations = source / 'server/proposed'
    migration = checked(migrations / NAME, DIGEST)
    reminder = checked(migrations / reminders['NAME'], reminders['DIGEST'])
    name, digest = purchase['MIGRATIONS'][-1]
    transitions = checked(migrations / name, digest)
    base = json.loads(checked(source / 'deploy/native/approved-migrations.json', baseline['BASE']))
    guards = baseline['GUARDS'].replace('BASE_LEDGER', json.dumps(base)).replace(
        'OWNER_LEDGER', json.dumps(baseline['OWNER_BASE']))
    ledger = {**baseline['V21'], retirement['NAME']: retirement['DIGEST'],
              **dict(purchase['MIGRATIONS']), reminders['NAME']: reminders['DIGEST']}
    installed = retirement['v21_ready']({**ledger, NAME: DIGEST}) + READY
    sql = '\\set ON_ERROR_STOP on\nBEGIN ISOLATION LEVEL REPEATABLE READ'
    sql += ';\n' if apply else ' READ ONLY;\n'
    sql += guards
    if apply:
        sql += 'SELECT pg_advisory_xact_lock(62109684);\n'
    sql += retirement['READY'] + purchase['readiness'](transitions, transitions) + reminders['readiness'](reminder)
    sql += f"SELECT EXISTS(SELECT 1 FROM owner_portal.v21_migration WHERE name='{NAME}') AS applied \\gset\n"
    sql += '\\if :applied\n' + installed + "SELECT 'ready';\n\\else\n"
    sql += retirement['v21_ready'](ledger)
    sql += """
DO $$BEGIN IF EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid='public.account'::regclass
    AND attname='purchase_collaboration' AND NOT attisdropped)
  THEN RAISE EXCEPTION '025 对象已存在但没有正式账本'; END IF; END$$;
"""
    if apply:
        counts = retirement['COUNTS']
        sql += (counts + ' AS before_counts \\gset\n'
                + 'SET LOCAL ROLE cm_stg_migrator;\n' + migration + '\n'
                + f"INSERT INTO owner_portal.v21_migration(name,checksum) VALUES ('{NAME}','{DIGEST}');\n"
                + 'RESET ROLE;\n' + installed
                + 'SELECT (' + counts + ") = :'before_counts'::jsonb AS preserved \\gset\n"
                + "\\if :preserved\nSELECT 'ready';\n\\else\n"
                + "DO $$BEGIN RAISE EXCEPTION '025 存量业务行数变化'; END$$;\n\\endif\n")
    else:
        sql += "SELECT 'pending';\n"
    return sql + '\\endif\n' + ('COMMIT;\n' if apply else 'ROLLBACK;\n')


if __name__ == '__main__':
    if len(sys.argv) != 3 or sys.argv[1] not in ('--check', '--apply'):
        raise SystemExit('用法 prepare-025.py --check|--apply 固定候选目录')
    print(render(Path(sys.argv[2]), sys.argv[1] == '--apply'), end='')
