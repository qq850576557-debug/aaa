"""Render production verification and the additive purchase reminder migration."""
import json
from pathlib import Path
import runpy
import sys

purchase = runpy.run_path(str(Path(__file__).with_name('prepare-023.py')))
retirement = purchase['retirement']
baseline = purchase['baseline']
NAME = '024_owner_purchase_reminders.sql'
DIGEST = '0e996faf5fe5cfe3aa2b174654192d2f54a0b1799d3f000d7b0190fe0b2c67f9'
TABLES = ('reminder_grant', 'reminder_attempt', 'reminder_item', 'reminder_run')
FUNCTIONS = {
    'reminder_consent': 'text,text,text,text,text,text,jsonb',
    'reminder_quota': 'text,text,text,text',
}


def readiness(migration):
    tables = ','.join("'owner_portal.{}'".format(table) for table in TABLES)
    checks = []
    for name, args in FUNCTIONS.items():
        signature = 'owner_portal.{}({})'.format(name, args)
        checks.append(f"""
    OR NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid=to_regprocedure('{signature}')
      AND prosecdef AND proowner='cm_stg_migrator'::regrole
      AND proconfig @> ARRAY['search_path=pg_catalog'] AND prosrc={purchase['body'](migration, name)}
      AND proacl IS NOT NULL AND NOT EXISTS (SELECT 1 FROM aclexplode(proacl) WHERE grantee=0))
    OR NOT has_function_privilege('cm_stg_owner_runtime','{signature}','EXECUTE')""")
    functions = ''.join(checks)
    return f"""
DO $reminder_ready$
BEGIN
  IF (SELECT count(*) FROM pg_class WHERE oid IN (
       SELECT to_regclass(rel) FROM unnest(ARRAY[{tables}]) rel
     ) AND relkind='r' AND relowner='cm_stg_migrator'::regrole)<>4
    OR EXISTS (SELECT 1 FROM unnest(ARRAY[{tables}]) rel
      WHERE has_any_column_privilege('cm_stg_owner_runtime',rel,'SELECT,INSERT,UPDATE,REFERENCES')
        OR has_table_privilege('cm_stg_owner_runtime',rel,'DELETE,TRUNCATE')
        OR NOT has_table_privilege('cm_stg_backup',rel,'SELECT')
        OR has_any_column_privilege('cm_stg_backup',rel,'INSERT,UPDATE,REFERENCES')
        OR has_table_privilege('cm_stg_backup',rel,'DELETE,TRUNCATE')
        OR NOT has_table_privilege('cm_stg_app',rel,'SELECT'))
    OR EXISTS (SELECT 1 FROM unnest(ARRAY['reminder_attempt','reminder_item','reminder_run']) rel
      WHERE NOT has_table_privilege('cm_stg_app','owner_portal.'||rel,'INSERT'))
    OR NOT has_column_privilege('cm_stg_app','owner_portal.reminder_grant','recipient','UPDATE')
    OR NOT has_column_privilege('cm_stg_app','owner_portal.reminder_grant','used_at','UPDATE')
    OR NOT has_column_privilege('cm_stg_app','owner_portal.reminder_attempt','state','UPDATE')
    OR NOT has_column_privilege('cm_stg_app','owner_portal.reminder_item','attempt_id','UPDATE')
    {functions}
  THEN RAISE EXCEPTION '024 结构、函数或角色隔离检查失败'; END IF;
END
$reminder_ready$;
"""


def render(source, apply):
    checked = baseline['checked']
    migrations = source / 'server/proposed'
    migration = checked(migrations / NAME, DIGEST)
    name, digest = purchase['MIGRATIONS'][-1]
    transitions = checked(migrations / name, digest)
    base = json.loads(checked(source / 'deploy/native/approved-migrations.json', baseline['BASE']))
    guards = baseline['GUARDS'].replace('BASE_LEDGER', json.dumps(base)).replace(
        'OWNER_LEDGER', json.dumps(baseline['OWNER_BASE']))
    ledger = {**baseline['V21'], retirement['NAME']: retirement['DIGEST'], **dict(purchase['MIGRATIONS'])}
    installed = retirement['v21_ready']({**ledger, NAME: DIGEST}) + readiness(migration)
    objects = ['to_regclass(\'owner_portal.{}\') IS NOT NULL'.format(table) for table in TABLES]
    objects += ["to_regprocedure('owner_portal.{}({})') IS NOT NULL".format(fn, sig)
                for fn, sig in FUNCTIONS.items()]
    sql = """\
\\set ON_ERROR_STOP on
\\set staff_role cm_stg_app
\\set owner_role cm_stg_owner_portal
\\set backup_role cm_stg_backup
BEGIN ISOLATION LEVEL REPEATABLE READ"""
    sql += ';\n' if apply else ' READ ONLY;\n'
    sql += guards
    if apply:
        sql += 'SELECT pg_advisory_xact_lock(62109684);\n'
    sql += retirement['READY'] + purchase['readiness'](transitions, transitions)
    sql += f"SELECT EXISTS(SELECT 1 FROM owner_portal.v21_migration WHERE name='{NAME}') AS applied \\gset\n"
    sql += '\\if :applied\n' + installed + "SELECT 'ready';\n\\else\n"
    sql += retirement['v21_ready'](ledger)
    sql += ("DO $$BEGIN IF " + ' OR '.join(objects)
            + " THEN RAISE EXCEPTION '024 对象已存在但没有正式账本'; END IF; END$$;\n")
    if apply:
        counts = retirement['COUNTS']
        sql += (counts + ' AS before_counts \\gset\n'
                + 'SET LOCAL ROLE cm_stg_migrator;\n' + migration + '\n'
                + f"INSERT INTO owner_portal.v21_migration(name,checksum) VALUES ('{NAME}','{DIGEST}');\n"
                + 'RESET ROLE;\n' + installed
                + 'SELECT (' + counts + ") = :'before_counts'::jsonb AS preserved \\gset\n"
                + "\\if :preserved\nSELECT 'ready';\n\\else\n"
                + "DO $$BEGIN RAISE EXCEPTION '024 存量数据数量核对失败'; END$$;\n\\endif\n")
    else:
        sql += "SELECT 'pending';\n"
    return sql + '\\endif\n' + ('COMMIT;\n' if apply else 'ROLLBACK;\n')


if __name__ == '__main__':
    if len(sys.argv) != 3 or sys.argv[1] not in ('--check', '--apply'):
        raise SystemExit('用法 prepare-024.py --check|--apply 固定候选目录')
    print(render(Path(sys.argv[2]), sys.argv[1] == '--apply'), end='')
