import { migrateEmployeeWechatTest } from '../deploy/owner-release/migrate-019-test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createHmac, randomUUID } from 'node:crypto';
import { purchaseReminderTemplate, reminderSettings } from './owner-reminder-settings';
import { runPurchaseReminders } from './owner-reminder-worker';
import { shanghaiReminderTime, type ReminderMessage } from './owner-reminder-message';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import test from 'node:test';
import pg from 'pg';
import sharp from 'sharp';
import { applyEmployeeStock, checkEmployeeStockRollback, employeeStockPlan,
  linkConfirmedEmployees, undoEmployeeStock } from '../deploy/native/employee-stock';
import { transaction } from './db';
import { createApp } from './app';
import { config } from './config';
import { pool, privatePool } from './db';
import { ApiError, hash } from './store';
import { migrate } from './migrate';
import { officialOwnerWechat } from './owner-wechat';
import { passwordHash } from './auth';
import { emptyData, newProject, plus } from '../src/lib/model';
import { emptyHistory } from '../src/lib/history';

test('reminders default off and test modes require explicit designated owners', () => {
  const ownerFlags = { CHUNMO_OWNER_PORTAL_ENABLED:'1', CHUNMO_OWNER_PURCHASE_ENABLED:'1' };
  assert.equal(reminderSettings({ ...ownerFlags, APP_ENV:'production' }), undefined);
  assert.equal(reminderSettings({ ...ownerFlags, APP_ENV:'production', CHUNMO_OWNER_REMINDER_MODE:'mock' }), undefined);
  assert.equal(reminderSettings({ ...ownerFlags, APP_ENV:'test', CHUNMO_OWNER_REMINDER_MODE:'live' }), undefined);
  assert.equal(reminderSettings({ ...ownerFlags, APP_ENV:'test', CHUNMO_OWNER_REMINDER_MODE:'trial' }), undefined);
  assert.equal(reminderSettings({ ...ownerFlags, APP_ENV:'test', CHUNMO_OWNER_REMINDER_MODE:'trial',
    CHUNMO_OWNER_REMINDER_TEST_MEMBERS:'5e7886b8-700d-4e36-8aec-8f91e26163d8' })?.mode, 'trial');
});

test('official adapter binds the verified phone to the configured app and never accepts a client phone', async () => {
  const appId = 'wx1111111111111111';
  const seen: string[] = [];
  let wrongApp = false;
  let providerFailure: number | 'timeout' = 0;
  const verifier = officialOwnerWechat(appId, 'isolated-example', async (input, init) => {
    const url = new URL(String(input));
    assert.equal(url.origin, 'https://api.weixin.qq.com');
    assert.equal(init?.redirect, 'error');
    seen.push(url.pathname);
    if (url.pathname === '/sns/jscode2session') {
      assert.equal(url.searchParams.get('js_code'), 'login-code');
      return Response.json({ openid: 'isolated_wx' });
    }
    if (url.pathname === '/cgi-bin/stable_token')
      return Response.json({ access_token: 'provider-token', expires_in: 7200 });
    if (url.pathname === '/cgi-bin/message/subscribe/send') {
      assert.equal(url.searchParams.get('access_token'), 'provider-token');
      const body = JSON.parse(String(init?.body));
      assert.equal(body.touser, 'isolated_wx');
      assert.equal(body.miniprogram_state, 'trial');
      assert.equal(body.template_id, purchaseReminderTemplate);
      if (providerFailure === 'timeout') throw Error('simulated timeout');
      return Response.json({ errcode: providerFailure });
    }
    assert.equal(url.pathname, '/wxa/business/getuserphonenumber');
    assert.deepEqual(JSON.parse(String(init?.body)), { code: 'phone-code' });
    return Response.json({
      errcode: 0,
      phone_info: {
        countryCode: '86',
        purePhoneNumber: '13900000001',
        watermark: { appid: wrongApp ? 'wrong' : appId },
      },
    });
  });
  assert.deepEqual(await verifier.verify('login-code', 'phone-code'), {
    openid: 'isolated_wx',
    phone: '13900000001',
  });
  wrongApp = true;
  await assert.rejects(() => verifier.verify('login-code', 'phone-code'), /无法验证/);
  const notice = { page:'owner-login/pages/purchases/index', data: {
    thing4:{value:'住宅'},thing2:{value:'地板'},time10:{value:'2026年12月18日 23:59'},
    phrase12:{value:'待采购'},thing5:{value:'共1项'},
  } };
  assert.deepEqual(await verifier.sendReminder!('isolated_wx',purchaseReminderTemplate,notice,true),{state:'sent',reason:''});
  providerFailure=43101;
  assert.deepEqual(await verifier.sendReminder!('isolated_wx',purchaseReminderTemplate,notice,true),{state:'failed',reason:'wx_no_authorization',wechatCode:43101});
  providerFailure=47003;
  assert.deepEqual(await verifier.sendReminder!('isolated_wx',purchaseReminderTemplate,notice,true),{state:'failed',reason:'wx_rejected',wechatCode:47003});
  providerFailure='timeout';
  assert.deepEqual(await verifier.sendReminder!('isolated_wx',purchaseReminderTemplate,notice,true),{state:'unknown',reason:'transport_unknown'});
  assert.equal(seen.filter((item) => item === '/cgi-bin/stable_token').length, 1);
});

test('real PostgreSQL roles, employee CSRF, invitation, two households, revocation, rebind and project deletion', async (t) => {
  const url = process.env.MIGRATION_DATABASE_URL;
  const ownerUrl = process.env.CHUNMO_OWNER_DATABASE_URL;
  assert.ok(process.env.APP_ENV === 'test' && url && ownerUrl);
  for (const config of [
    url,
    ownerUrl,
    process.env.DATABASE_URL!,
    process.env.PRIVATE_DATABASE_URL!,
  ]) {
    const address = new URL(config);
    assert.equal(address.hostname, '127.0.0.1');
    assert.equal(address.pathname, '/chunmo_owner_auth_test');
  }
  await migrate(url);
  const admin = new pg.Pool({ connectionString: url });
  const runtime = new pg.Pool({ connectionString: ownerUrl });
  t.after(async () => {
    await Promise.all([admin.end(), runtime.end(), pool.end(), privatePool.end()]);
  });
  const staff = new URL(process.env.DATABASE_URL!);
  const ownerDb = new URL(ownerUrl);
  function roleFor(user: URL) {
    assert.match(user.username, /^[a-z_]+$/);
    assert.match(user.password, /^[a-f0-9]{48}$/);
    return 'CREATE ROLE ' + user.username + " LOGIN NOINHERIT PASSWORD '" + user.password + "'";
  }
  await admin.query(roleFor(staff));
  await admin.query(roleFor(ownerDb));
  assert.equal(
    (await admin.query('SELECT count(*)::int AS n FROM schema_migration')).rows[0].n,
    15,
  );
  await admin.query(await readFile('server/proposed/016_owner_identity.sql', 'utf8'));
  await admin.query(
    (await readFile('server/proposed/016_owner_identity_grants.sql', 'utf8'))
      .replaceAll(':"staff_role"', staff.username)
      .replaceAll(':"owner_role"', ownerDb.username),
  );
  await admin.query(
    'GRANT SELECT ON account,auth_session,cloud_workspace,account_avatar,card_avatar,account_note TO ' +
      staff.username,
  );
  await admin.query('GRANT UPDATE ON account TO ' + staff.username);
  await admin.query('GRANT INSERT,DELETE ON auth_session TO ' + staff.username);
  await admin.query('GRANT SELECT,INSERT,UPDATE ON login_limit TO ' + staff.username);
  const migration = await readFile('server/proposed/017_owner_purchase.sql', 'utf8');
  const grants = await readFile('server/proposed/017_owner_purchase_grants.sql', 'utf8');
  const evidence = await readFile('server/proposed/018_owner_purchase_evidence.sql', 'utf8');
  const evidenceGrants = await readFile(
    'server/proposed/018_owner_purchase_evidence_grants.sql',
    'utf8',
  );
  await admin.query('CREATE ROLE owner_photo_backup NOLOGIN NOINHERIT');
  const migrationClient = await admin.connect();
  try {
    await migrationClient.query('BEGIN');
    await migrationClient.query(migration);
    await migrationClient.query(
      grants
        .replaceAll(':"staff_role"', staff.username)
        .replaceAll(':"owner_role"', ownerDb.username),
    );
    await migrationClient.query(
      "INSERT INTO owner_portal.purchase_migration(filename,sha256) VALUES('017_owner_purchase.sql',$1),('017_owner_purchase_grants.sql',$2)",
      [hash(migration), hash(grants)],
    );
    await migrationClient.query(`
      INSERT INTO owner_portal.purchase_collaboration
        (workspace_id,project_id,purchase_id,responsibility,title,description,specification,quantity,reference,bought,brand,model,note)
      VALUES ('legacy-w','legacy-home','legacy-item','owner','旧采购','','','','',true,'旧品牌','旧型号','旧备注')
    `);
    await migrationClient.query('COMMIT');
    await migrationClient.query('BEGIN');
    await migrationClient.query(evidence);
    await migrationClient.query(
      evidenceGrants
        .replaceAll(':"staff_role"', staff.username)
        .replaceAll(':"owner_role"', ownerDb.username)
        .replaceAll(':"backup_role"', 'owner_photo_backup'),
    );
    await migrationClient.query(
      "INSERT INTO owner_portal.purchase_migration(filename,sha256) VALUES('018_owner_purchase_evidence.sql',$1),('018_owner_purchase_evidence_grants.sql',$2)",
      [hash(evidence), hash(evidenceGrants)],
    );
    const legacy = await migrationClient.query(
      "SELECT bought,brand,model,note,feedback_link,feedback_photo FROM owner_portal.purchase_collaboration WHERE purchase_id='legacy-item'",
    );
    assert.deepEqual(legacy.rows, [
      {
        bought: true,
        brand: '旧品牌',
        model: '旧型号',
        note: '旧备注',
        feedback_link: '',
        feedback_photo: null,
      },
    ]);
    await migrationClient.query('COMMIT');
    await migrationClient.query(await readFile('server/proposed/022_owner_purchase_status.sql', 'utf8'));
    const transitions = await readFile('server/proposed/023_owner_purchase_transitions.sql', 'utf8');
    const transitionChecksum = hash(transitions);
    assert.ok(
      (await readFile('deploy/owner-test/upgrade-purchases.sh', 'utf8'))
        .includes('transitions_sha=' + transitionChecksum),
    );
    await migrationClient.query('BEGIN');
    await migrationClient.query(transitions.replaceAll(':"staff_role"', staff.username));
    await migrationClient.query(
      "INSERT INTO schema_migration(name,checksum) VALUES ('023_owner_purchase_transitions.sql',$1)",
      [transitionChecksum],
    );
    await migrationClient.query('COMMIT');
  } catch (error) {
    await migrationClient.query('ROLLBACK');
    throw error;
  } finally {
    migrationClient.release();
  }
  await assert.rejects(
    () => runtime.query("SELECT owner_portal.purchase_transition('reopen',true,false,'w','existing')"),
    (error: { code?: string }) => error.code === '42501',
  );
  await migrateEmployeeWechatTest(url, staff.username);
  await migrateEmployeeWechatTest(url, staff.username);
  const staffBindingLedger = await admin.query(
    "SELECT name,checksum FROM schema_migration WHERE name LIKE '019_%'",
  );
  assert.equal(staffBindingLedger.rowCount, 2);
  for (const row of staffBindingLedger.rows)
    assert.equal(row.checksum, hash(await readFile('server/proposed/' + row.name, 'utf8')));
  await admin.query("UPDATE schema_migration SET checksum='tampered' WHERE name=$1", [
    staffBindingLedger.rows[0].name,
  ]);
  await assert.rejects(() => migrateEmployeeWechatTest(url, staff.username), /checksum mismatch/);
  await admin.query('UPDATE schema_migration SET checksum=$2 WHERE name=$1', [
    staffBindingLedger.rows[0].name,
    staffBindingLedger.rows[0].checksum,
  ]);
  assert.equal(
    (
      await admin.query(
        "SELECT has_table_privilege($1,'public.employee_wechat_binding','SELECT') AS staff,has_table_privilege($2,'public.employee_wechat_binding','SELECT') AS owner",
        [staff.username, ownerDb.username],
      )
    ).rows[0].staff,
    true,
  );
  assert.equal(
    (
      await admin.query('SELECT has_table_privilege($1,$2,$3) AS ok', [
        ownerDb.username,
        'public.employee_wechat_binding',
        'SELECT',
      ])
    ).rows[0].ok,
    false,
  );
  const designFiles = ['020_owner_design.sql', '020_owner_design_grants.sql'];
  const [design, designGrants] = await Promise.all(
    designFiles.map((file) => readFile('server/proposed/' + file, 'utf8')),
  );
  const designMigration = await admin.connect();
  try {
    await designMigration.query('BEGIN');
    await designMigration.query(design);
    await designMigration.query(
      designGrants
        .replaceAll(':"staff_role"', staff.username)
        .replaceAll(':"owner_role"', ownerDb.username),
    );
    for (const [i, file] of designFiles.entries())
      await designMigration.query('INSERT INTO schema_migration(name,checksum) VALUES($1,$2)', [
        file,
        hash([design, designGrants][i]),
      ]);
    await designMigration.query('COMMIT');
  } catch (e) {
    await designMigration.query('ROLLBACK');
    throw e;
  } finally {
    designMigration.release();
  }
  const retirement = await readFile('server/proposed/021_account_retirement.sql', 'utf8');
  await admin.query(retirement);
  await admin.query('INSERT INTO schema_migration(name,checksum) VALUES($1,$2)', [
    '021_account_retirement.sql',
    hash(retirement),
  ]);
  const reminderMigration = await readFile('server/proposed/024_owner_purchase_reminders.sql','utf8');
  assert.ok((await readFile('deploy/owner-test/upgrade-purchases.sh','utf8')).includes('reminder_sha=' + hash(reminderMigration)));
  await admin.query(reminderMigration.replaceAll(':"staff_role"',staff.username)
    .replaceAll(':"owner_role"',ownerDb.username).replaceAll(':"backup_role"','owner_photo_backup'));
  await admin.query('GRANT INSERT,UPDATE ON account_avatar TO ' + staff.username);
  await admin.query(
    'GRANT SELECT,DELETE ON material_operator,assessment_recorder TO ' + staff.username,
  );
  const designRoles = (
    await admin.query(
      `SELECT
    has_table_privilege($1,'owner_portal.project_design','INSERT') AS staff_write,
    has_table_privilege($2,'owner_portal.project_design','SELECT') AS owner_table,
    has_function_privilege($2,'owner_portal.authorized_design(text,text)','EXECUTE') AS owner_checked`,
      [staff.username, ownerDb.username],
    )
  ).rows[0];
  assert.deepEqual(designRoles, { staff_write: true, owner_table: false, owner_checked: true });
  const migrationRows = await admin.query(
    'SELECT filename,sha256 FROM owner_portal.purchase_migration ORDER BY filename COLLATE "C"',
  );
  assert.deepEqual(migrationRows.rows, [
    { filename: '017_owner_purchase.sql', sha256: hash(migration) },
    { filename: '017_owner_purchase_grants.sql', sha256: hash(grants) },
    { filename: '018_owner_purchase_evidence.sql', sha256: hash(evidence) },
    { filename: '018_owner_purchase_evidence_grants.sql', sha256: hash(evidenceGrants) },
  ]);
  await admin.query(
    'GRANT SELECT,INSERT,UPDATE,DELETE ON workspace_state,assignment,purchase,purchase_record,project,task,trade,memo,person TO ' +
      staff.username,
  );
  await admin.query(
    'GRANT SELECT,INSERT ON audit_event,purchase_action,workspace_history_revision TO ' +
      staff.username,
  );
  await admin.query(
    'GRANT SELECT,INSERT ON legacy_record_link,mention_notification TO ' + staff.username,
  );
  await admin.query('GRANT USAGE ON SEQUENCE mention_notification_id_seq TO ' + staff.username);
  await admin.query(
    'GRANT SELECT ON studio_daily,studio_daily_submission,work_record,record_history,daily_assessment,assessment_history,assessment_recorder,department,member_card TO ' +
      staff.username,
  );
  await admin.query('GRANT SELECT ON schema_migration TO ' + staff.username);
  await admin.query('GRANT INSERT,UPDATE ON studio_daily TO ' + staff.username);
  await admin.query('GRANT INSERT ON studio_daily_submission TO ' + staff.username);
  process.env.CHUNMO_OWNER_PORTAL_ENABLED = '1';
  process.env.CHUNMO_OWNER_PURCHASE_ENABLED = '1';
  process.env.CHUNMO_OWNER_DESIGN_ENABLED = '1';
  process.env.CHUNMO_OWNER_DESIGN_ORIGINS = 'https://design.example.com';
  t.after(() => {
    delete process.env.CHUNMO_OWNER_PORTAL_ENABLED;
    delete process.env.CHUNMO_OWNER_PURCHASE_ENABLED;
    delete process.env.CHUNMO_OWNER_DESIGN_ENABLED;
    delete process.env.CHUNMO_OWNER_DESIGN_ORIGINS;
  });

  await admin.query(`BEGIN;
    INSERT INTO cloud_workspace VALUES ('w','模拟工作室','founder'),('other','外部','external');
    INSERT INTO account(id,workspace_id,login,password_hash,role) VALUES
      ('founder','w','founder','test','owner'),('employee','w','employee','test','employee'),('external','other','external','test','owner'),
      ('legacy-purchaser','w','legacy-purchaser','test','employee');
    INSERT INTO project VALUES
      ('w','p1','{"name":"一号住宅","status":"施工中","notes":"PRIVATE-NOTE"}'),
      ('w','p2','{"name":"二号住宅","status":"筹备中","address":"PRIVATE-ADDRESS"}'),
      ('other','secret','{"name":"外部住宅"}');
    INSERT INTO project_permission VALUES('w','p1','legacy-purchaser',true);
    COMMIT;`);
  const staffPermissionMigration = await readFile('server/proposed/025_employee_purchase_permission.sql', 'utf8');
  for (const script of ['deploy/owner-release/prepare-025.py', 'deploy/owner-test/upgrade-purchases.sh'])
    assert.ok((await readFile(script, 'utf8')).includes(hash(staffPermissionMigration)));
  await admin.query(staffPermissionMigration);
  assert.deepEqual((await admin.query("SELECT id,purchase_collaboration FROM account WHERE id IN ('employee','legacy-purchaser') ORDER BY id")).rows, [
    { id: 'employee', purchase_collaboration: null }, { id: 'legacy-purchaser', purchase_collaboration: true },
  ]);
  await assert.rejects(() => runtime.query('SELECT purchase_collaboration FROM public.account'), (error: { code?: string }) => error.code === '42501');
  await admin.query("INSERT INTO workspace_state VALUES('w',0,$1,$2)", [
    JSON.stringify(emptyData()), JSON.stringify(emptyHistory()),
  ]);
  const founder = '1'.repeat(64),
    employee = '2'.repeat(64);
  await admin.query(
    "INSERT INTO auth_session(token_hash,account_id,expires_at) VALUES($1,'founder',now()+interval '1 day'),($2,'employee',now()+interval '1 day')",
    [hash(founder), hash(employee)],
  );

  let verified = { openid: 'demo_a', phone: '13900000001' };
  let providerCalls = 0;
  process.env.CHUNMO_OWNER_WECHAT_APP_SECRET = 'synthetic-isolated-secret';
  t.after(() => {
    delete process.env.CHUNMO_OWNER_WECHAT_APP_SECRET;
  });
  const app = createApp({
    unifiedLogin: true,
    employeeWechat: {
      appId: 'wx1111111111111111',
      openId: async (code) => {
        if (code === 'invalid') throw new ApiError(401, '微信登录已失效，请重新授权');
        return code;
      },
      phone: async (code) => (code === 'different' ? '13900000028' : '13900000027'),
    },
    ownerPortal: {
      key: process.env.CHUNMO_OWNER_DATA_KEY!,
      db: runtime,
      wechat: {
        appId: 'wx1111111111111111',
        async verify() {
          providerCalls++;
          return verified;
        },
      },
    },
  });
  const artifacts = process.env.CHUNMO_OWNER_BROWSER_ARTIFACTS;
  if (artifacts || process.env.CHUNMO_V21_SCREENSHOTS) app.use(express.static('dist'));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(
    () => new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve()))),
  );
  const binding = server.address() as import('node:net').AddressInfo;
  const base = 'http://127.0.0.1:' + binding.port;
  const savedOrigin = config.APP_ORIGIN;
  config.APP_ORIGIN = base;
  t.after(() => {
    config.APP_ORIGIN = savedOrigin;
  });
  async function request(
    path: string,
    method = 'GET',
    body?: object,
    staffToken = '',
    bearer = '',
    csrf = true,
  ) {
    const response = await fetch(base + '/api' + path, {
      method,
      headers: {
        'Content-Type': 'application/json',
        Origin: base,
        ...(staffToken
          ? {
              Cookie: 'chunmo_session=' + staffToken,
              ...(csrf ? { 'X-CSRF-Token': hash('csrf:' + staffToken) } : {}),
            }
          : {}),
        ...(bearer ? { Authorization: 'Bearer ' + bearer } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  }
  await t.test('desktop seven-day cookie persists across browser restarts and revokes immediately', async () => {
    const password = 'Web-remember-2026!';
    for (const id of ['remember-web', 'remember-delete']) {
      await admin.query(
        "INSERT INTO account(id,workspace_id,login,password_hash,role) VALUES($1,'w',$1,$2,'employee')",
        [id, await passwordHash(password)],
      );
    }
    const signIn = async (remember: boolean, login = 'remember-web') => {
      const response = await fetch(base + '/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: base },
        body: JSON.stringify({ login, password, remember }),
      });
      assert.equal(response.status, 200);
      const cookie = response.headers.get('set-cookie')!;
      assert.match(cookie, remember ? /Max-Age=604800/ : /Max-Age=28800/);
      assert.match(cookie, /HttpOnly;.*SameSite=Strict/);
      if (remember) assert.match(cookie, /; Secure;/);
      return /chunmo_session=([a-f0-9]{64})/.exec(cookie)![1];
    };
    const ordinary = await signIn(false);
    assert.equal((await request('/auth/session', 'GET', undefined, ordinary)).status, 200);
    const seven = await signIn(true);
    const expiry = await admin.query(
      "SELECT extract(epoch FROM expires_at-now()) AS seconds FROM auth_session WHERE token_hash=$1",
      [hash(seven)],
    );
    assert.ok(Number(expiry.rows[0].seconds) > 604790);
    await admin.query("UPDATE auth_session SET expires_at=now()-interval '1 second' WHERE token_hash=$1", [hash(seven)]);
    assert.equal((await request('/auth/session', 'GET', undefined, seven)).status, 401);
    const signedOut = await signIn(true);
    assert.equal((await request('/auth/logout', 'POST', {}, signedOut)).status, 200);
    assert.equal((await request('/auth/session', 'GET', undefined, signedOut)).status, 401);

    if (process.env.CHUNMO_V21_SCREENSHOTS) {
      const { chromium, expect } = await import('@playwright/test');
      const directory = await mkdtemp(join(tmpdir(), 'chunmo-remember-web-'));
      const launch = () => chromium.launchPersistentContext(directory, {
        executablePath: '/usr/bin/chromium', args: ['--no-sandbox'], viewport: { width: 1440, height: 900 },
      });
      let context = await launch();
      try {
        let page = context.pages()[0];
        await page.goto(base);
        const remember = page.getByRole('checkbox', { name: '7天免登录' });
        await expect(remember).toBeChecked();
        await remember.uncheck();
        await expect(remember).not.toBeChecked();
        await remember.check();
        await page.getByRole('textbox', { name: '登录账号' }).fill('remember-web');
        await page.getByLabel('登录密码').fill(password);
        const login = page.waitForResponse((r) => r.url().endsWith('/api/auth/login'));
        await page.getByRole('button', { name: '登录', exact: true }).click();
        assert.equal((await login).status(), 200);
        await expect(page.getByRole('form', { name: '登录' })).toHaveCount(0);
        await context.close();
        context = await launch();
        page = context.pages()[0];
        let check = page.waitForResponse((r) => r.url().endsWith('/api/auth/session'));
        await page.goto(base);
        assert.equal((await check).status(), 200);
        await expect(page.getByRole('form', { name: '登录' })).toHaveCount(0);
        check = page.waitForResponse((r) => r.url().endsWith('/api/auth/session'));
        await page.reload();
        assert.equal((await check).status(), 200);
        const token = (await context.cookies(base + '/api/auth/session')).find(({ name }) => name === 'chunmo_session');
        assert.ok(token);
        await admin.query("UPDATE auth_session SET expires_at=now()-interval '1 second' WHERE token_hash=$1", [hash(token.value)]);
        await page.evaluate(() => window.dispatchEvent(new Event('focus')));
        await expect(page.getByRole('form', { name: '登录' })).toBeVisible();
      } finally {
        await context.close();
        await rm(directory, { recursive: true, force: true });
      }
    }
    const beforeChange = await signIn(true);
    const next = 'Web-changed-2026!';
    assert.equal((await request('/auth/password', 'POST', {
      currentPassword: password, newPassword: next, confirmPassword: next,
    }, beforeChange)).status, 200);
    for (const token of [beforeChange, ordinary])
      assert.equal((await request('/auth/session', 'GET', undefined, token)).status, 401);
    const deleted = await signIn(true, 'remember-delete');
    assert.equal((await request('/accounts/remember-delete', 'PATCH', { active: false }, founder)).status, 200);
    assert.equal((await request('/auth/session', 'GET', undefined, deleted)).status, 401);
    assert.equal((await request('/accounts/remember-delete', 'PATCH', { active: true }, founder)).status, 200);
    const deletedNew = await signIn(true, 'remember-delete');
    assert.equal((await request('/accounts/remember-delete', 'DELETE', {}, founder)).status, 200);
    assert.equal((await request('/auth/session', 'GET', undefined, deletedNew)).status, 401);
    assert.equal((await request('/accounts/remember-web', 'DELETE', {}, founder)).status, 200);
  });
  await t.test(
    'employee remembered sign-in uses a separate, WeChat-bound 30-day credential',
    async () => {
      const oldPassword = 'Test-monthly-2026!';
      const newPassword = 'Changed-monthly-2026!';
      await admin.query(
        "INSERT INTO account(id,workspace_id,login,password_hash,role) VALUES('monthly','w','monthly',$1,'employee')",
        [await passwordHash(oldPassword)],
      );
      const passwordLogin = async (password: string) => {
        const response = await fetch(base + '/api/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Origin: base },
          body: JSON.stringify({ login: 'monthly', password }),
        });
        assert.equal(response.status, 200);
        assert.match(response.headers.get('set-cookie') ?? '', /Max-Age=28800/);
        return /chunmo_session=([a-f0-9]{64})/.exec(response.headers.get('set-cookie') ?? '')![1];
      };
      const call = (route: string, body: object, cookie = '', sendCsrf = true, referer = true) =>
        fetch(base + '/api/mini-employee/v1/' + route, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(referer
              ? { Referer: 'https://servicewechat.com/wx1111111111111111/0/page-frame.html' }
              : {}),
            ...(cookie ? { Cookie: 'chunmo_session=' + cookie } : {}),
            ...(cookie && sendCsrf ? { 'X-CSRF-Token': hash('csrf:' + cookie) } : {}),
          },
          body: JSON.stringify(body),
        });
      let cookie = await passwordLogin(oldPassword);
      const code = 'verified_employee_wx';
      assert.equal((await call('remember', { code }, cookie, false)).status, 403);
      const issued = await call('remember', { code }, cookie);
      assert.equal(issued.status, 200);
      const { token, expiresAt } = await issued.json();
      const remaining = Date.parse(expiresAt) - Date.now();
      assert(remaining > 29.99 * 86400000 && remaining <= 30 * 86400000);
      assert.equal((await request('/auth/session', 'GET', undefined, token)).status, 401);
      assert.equal((await call('resume', { code, token }, '', false, false)).status, 403);
      assert.equal((await call('resume', { code: 'other_wechat', token })).status, 401);
      await admin.query('DELETE FROM auth_session WHERE token_hash=$1', [hash(cookie)]);
      assert.equal((await request('/auth/session', 'GET', undefined, cookie)).status, 401);
      const restored = await call('resume', { code, token });
      assert.equal(restored.status, 200);
      const short = /chunmo_session=([a-f0-9]{64})/.exec(
        restored.headers.get('set-cookie') ?? '',
      )![1];
      assert.equal(
        (await request('/auth/session', 'GET', undefined, short)).body.user.id,
        'monthly',
      );
      assert.equal((await call('forget', { code, token })).status, 200);
      assert.equal((await call('resume', { code, token })).status, 401);
      const again = await call('remember', { code }, short);
      assert.equal(again.status, 200);
      const second = (await again.json()).token;
      const password = await request(
        '/auth/password',
        'POST',
        {
          currentPassword: oldPassword,
          newPassword,
          confirmPassword: newPassword,
        },
        short,
      );
      assert.equal(password.status, 200);
      assert.equal((await call('resume', { code, token: second })).status, 401);
      cookie = await passwordLogin(newPassword);
      const third = (await (await call('remember', { code }, cookie)).json()).token;
      await admin.query(
        "UPDATE auth_session SET expires_at=now()-interval '1 second' WHERE account_id='monthly'",
      );
      assert.equal((await call('resume', { code, token: third })).status, 401);
    },
  );
  const staffApi = (p = 'p1') => '/projects/' + p + '/owner-access';
  const auth = '/mini-owner/v1/auth/login';
  const projects = '/mini-owner/v1/projects';
  const login = (invite?: string) =>
    request(auth, 'POST', {
      loginCode: 'mock_login',
      phoneCode: 'mock_phone',
      ...(invite ? { invite } : {}),
    });
  assert.equal((await request(staffApi(), 'GET', undefined, employee)).status, 403);
  assert.equal(
    (await request(staffApi() + '/members', 'POST', { name: '甲', phone: '13900000001' }, employee))
      .status,
    403,
  );
  assert.equal(
    (
      await request(
        staffApi() + '/members',
        'POST',
        { name: '甲', phone: '13900000001' },
        founder,
        '',
        false,
      )
    ).status,
    403,
  );
  assert.equal((await request(staffApi('secret'), 'GET', undefined, founder)).status, 404);
  for (const p of ['p1', 'p2'])
    assert.equal(
      (await request(staffApi(p) + '/service', 'PUT', { enabled: true }, founder)).status,
      200,
    );
  const inviteA = (
    await request(staffApi() + '/members', 'POST', { name: '甲', phone: '13900000001' }, founder)
  ).body.invite;
  const inviteB = (
    await request(staffApi() + '/members', 'POST', { name: '乙', phone: '13900000002' }, founder)
  ).body.invite;
  await request(staffApi('p2') + '/members', 'POST', { name: '甲', phone: '13900000001' }, founder);
  assert.ok(inviteA && inviteB);
  assert.equal(
    (await request(auth, 'POST', { loginCode: 'fake', phoneCode: 'fake', phone: '13900000001' }))
      .status,
    400,
  );
  assert.equal((await login('f'.repeat(64))).status, 403);
  assert.equal(providerCalls, 0);
  const result = await login(inviteA);
  assert.equal(result.status, 200);
  const ownerWindow = (
    await admin.query(
      'SELECT extract(epoch from expires_at-now()) AS seconds FROM owner_portal.session',
    )
  ).rows[0].seconds;
  assert(Number(ownerWindow) > 29.99 * 86400 && Number(ownerWindow) <= 30 * 86400);
  const tokenA = result.body.token as string;
  assert.deepEqual(result.body.projects.map((item: { id: string }) => item.id).sort(), [
    'p1',
    'p2',
  ]);
  for (const item of result.body.projects)
    assert.deepEqual(Object.keys(item).sort(), ['id', 'phase', 'title']);
  assert.equal((await login(inviteA)).status, 403);
  verified = { openid: 'demo_conflict', phone: '13900000001' };
  const replacement = (
    await request(staffApi() + '/members', 'POST', { name: '甲', phone: '13900000001' }, founder)
  ).body.invite;
  assert.equal((await login(replacement)).status, 403);
  verified = { openid: 'demo_b', phone: '13900000002' };
  const resultB = await login(inviteB);
  assert.equal(resultB.status, 200);
  const tokenB = resultB.body.token as string;
  assert.equal((await request('/auth/session', 'GET', undefined, '', tokenA)).status, 401);
  assert.equal((await request(projects, 'GET', undefined, founder)).status, 401);
  assert.equal((await request('/mini-owner/v1/records', 'GET', undefined, '', tokenA)).status, 404);
  assert.equal((await request('/auth/session', 'GET', undefined, employee)).status, 200);
  for (const table of [
    'project',
    'purchase',
    'work_record',
    'account',
    'workspace_state',
    'owner_portal.project_grant',
  ])
    await assert.rejects(
      () => runtime.query('SELECT * FROM ' + table),
      (e: any) => e.code === '42501',
    );
  await assert.rejects(
    () => runtime.query('SELECT phone_sealed FROM owner_portal.member'),
    (e: any) => e.code === '42501',
  );
  let evidencePhotoPath = '';
  await t.test(
    'existing and new purchases publish safely and synchronize through completion',
    async (purchaseTest) => {
      const original = {
        id: 'existing',
        projectId: 'p1',
        name: '内部采购',
        notes: 'PRIVATE-DETAIL',
        specification: '旧采购规格 A',
        quantity: '2 套',
        due: '2026-12-09',
        taskId: '',
        leadDays: 0,
        status: '待采购' as const,
        owner: 'PRIVATE-STAFF',
      };
      const fixtures = {
        ...emptyData(),
        projects: [
          { ...newProject(), id: 'p1', name: '一号住宅' },
          { ...newProject(), id: 'p2', name: '二号住宅' },
        ],
        purchases: [original],
      };
      await admin.query("UPDATE workspace_state SET data=$1,history=$2 WHERE workspace_id='w'", [
        JSON.stringify(fixtures),
        JSON.stringify(emptyHistory()),
      ]);
      await admin.query("INSERT INTO purchase VALUES('w','existing','p1',NULL,$1)", [
        JSON.stringify(original),
      ]);
      await admin.query(
        `INSERT INTO owner_portal.purchase_collaboration
         (workspace_id,project_id,purchase_id,responsibility,published,title,description,specification,quantity,reference)
         VALUES ('w','p1','existing','supplier',false,$1,'旧对外说明','','','')`,
        [original.name],
      );
      await pool.query("UPDATE project SET payload=$1 WHERE workspace_id='w' AND id='p1'", [
        JSON.stringify(fixtures.projects[0]),
      ]);

      const desktop = '/owner-purchases/p1/existing';
      const phone = projects + '/p1/purchases';
      const postPhone = phone + '/existing/feedback';
      const feed = (p = phone, bearer = tokenA) => request(p, 'GET', undefined, '', bearer);
      const read = () =>
        request(desktop, 'GET', undefined, founder).then((r) => {
          assert.equal(r.status, 200, JSON.stringify(r.body));
          return r.body.item;
        });
      const change = (body: object, actor = founder) => request(desktop, 'POST', body, actor);
      const published = {
        responsibility: 'owner',
        published: true,
        title: '业主端灯具',
        description: '经确认的对外说明',
        specification: '规格 A',
        quantity: '2',
        reference: 'https://example.com/store',
      };
      const write = async (action: string, fields: object, actor = founder) =>
        change(
          { action, ...fields, version: (await read()).version, requestId: randomUUID() },
          actor,
        );
      assert.deepEqual((await feed()).body.items, []);
      assert.equal((await feed(phone, '')).status, 401);
      assert.equal((await feed(projects + '/p2/purchases', tokenB)).status, 404);
      assert.equal((await request(desktop, 'GET', undefined, '', tokenA)).status, 401);
      assert.equal((await request(desktop, 'GET', undefined, employee)).status, 403);
      assert.equal(
        (await request('/owner-purchases/secret/existing', 'GET', undefined, founder)).status,
        403,
      );
      assert.equal((await write('publication', { publication: published }, employee)).status, 403);
      assert.equal(
        (await write('publication', { publication: { ...published, responsibility: 'company' } }))
          .status,
        400,
      );
      if (artifacts) {
        await mkdir(artifacts, { recursive: true });
        const { chromium, expect } = await import('@playwright/test');
        const browser = await chromium.launch({
          executablePath: '/usr/bin/chromium',
          args: ['--no-sandbox'],
        });
        try {
          const open = async (
            credential: string,
            width: number,
            reducedMotion: 'no-preference' | 'reduce',
          ) => {
            const page = await browser.newPage({ viewport: { width, height: 900 }, reducedMotion });
            page.setDefaultTimeout(10000);
            await page
              .context()
              .addCookies([{ name: 'chunmo_session', value: credential, url: base + '/api' }]);
            await page.addInitScript(() => {
              sessionStorage.setItem('chunmo-space', 'cloud');
              // Keep the desktop editor mounted when exercising its CSS below the mobile switch.
              const match = window.matchMedia.bind(window);
              window.matchMedia = (query) =>
                query === '(max-width:700px), (pointer:coarse) and (max-width:1024px)'
                  ? match('(max-width: 0px)')
                  : match(query);
            });
            await page.goto(base);
            await page.getByRole('button', { name: '采购管理', exact: true }).click();
            await page.getByRole('button', { name: '编辑采购内部采购' }).click();
            return page;
          };
          const normal = await open(founder, 1440, 'no-preference');
          assert.equal(await normal.getByText('业主采购协同', { exact: true }).count(), 0);
          assert.equal(await normal.getByLabel('采购责任方').count(), 0);
          assert.equal(await normal.getByLabel('型号 / 规格').inputValue(), '旧采购规格 A');
          assert.equal(await normal.getByLabel('数量').inputValue(), '2 套');
          const checkbox = normal.getByRole('checkbox', { name: '业主可见' });
          await checkbox.check();
          await normal.getByLabel('采购说明（内部）').fill('PRIVATE-UPDATED');
          const inspectRow = async (page: typeof normal) => {
            const row = page.locator('.purchase-visibility-row');
            await row.scrollIntoViewIfNeeded();
            const boxes = await row.evaluate((node) => {
              const [left, right] = Array.from(node.children, (child) =>
                child.getBoundingClientRect(),
              );
              const status = node.querySelector('select')!.getBoundingClientRect();
              const toggle = node.querySelector('input')!.getBoundingClientRect();
              const panel = node.closest('dialog')!.getBoundingClientRect();
              const body = node.closest('.modal-body')!.getBoundingClientRect();
              return {
                metrics: [left, right, toggle, status].map((box) => box.toJSON()),
                sameLine:
                  Math.abs(left.y - right.y) <= 2 && Math.abs(left.height - right.height) <= 2,
                columns:
                  left.right <= right.left && left.left >= panel.left && right.right <= panel.right,
                controls:
                  Math.abs(toggle.y + toggle.height / 2 - status.y - status.height / 2) <= 2 &&
                  status.right <= right.right &&
                  toggle.right <= left.right,
                covered: left.top < body.top - 1 || right.bottom > body.bottom + 1,
                overflow: node.scrollWidth > node.clientWidth,
              };
            });
            const { metrics, ...checks } = boxes;
            assert.deepEqual(
              checks,
              { sameLine: true, columns: true, controls: true, covered: false, overflow: false },
              JSON.stringify(metrics),
            );
          };
          await inspectRow(normal);
          const mainSave = normal
            .locator('dialog')
            .getByRole('button', { name: '保存', exact: true });
          await mainSave.hover();
          await mainSave.focus();
          await normal.evaluate(() => document.fonts.ready);
          await normal.screenshot({ path: join(artifacts, '01-desktop-purchase-editor.png') });
          await mainSave.click();
          await normal.getByRole('heading', { name: '编辑采购事项' }).waitFor({ state: 'hidden' });
          assert.equal((await feed()).body.items[0].title, original.name);
          const savedWorkspace = (await request('/workspace', 'GET', undefined, founder)).body;
          assert.equal(
            savedWorkspace.data.purchases.find((row: { id: string }) => row.id === 'existing')
              .notes,
            'PRIVATE-UPDATED',
          );
          await normal.getByRole('button', { name: '新增采购', exact: true }).click();
          await normal.getByRole('heading', { name: '新建采购事项' }).waitFor();
          assert.equal(await normal.getByRole('checkbox', { name: '业主可见' }).isEnabled(), true);
          assert.equal(await normal.getByLabel('采购责任方').count(), 0);

          const pendingName = '待同步采购灯具';
          let releaseWorkspaceSave!: () => void;
          const holdWorkspaceSave = new Promise<void>((resolve) => {
            releaseWorkspaceSave = resolve;
          });
          const workspaceEndpoint = '**/api/workspace';
          await normal.route(workspaceEndpoint, async (route) => {
            if (route.request().method() === 'PUT') await holdWorkspaceSave;
            await route.continue();
          });
          const submitting = normal.waitForRequest(
            (r) => r.url().endsWith('/api/workspace') && r.method() === 'PUT',
          );
          try {
            await normal.getByLabel('采购名称').fill(pendingName);
            await mainSave.click();
            await submitting;
            await normal.getByRole('button', { name: '编辑采购' + pendingName }).click();
            const waitingVisibility = normal.getByRole('checkbox', { name: '业主可见' });
            await waitingVisibility.check();
            assert.equal(
              await normal.getByText('采购尚未保存或已移除', { exact: true }).count(),
              0,
            );
            assert.ok(
              !(await feed()).body.items.some(
                (row: { title: string }) => row.title === pendingName,
              ),
            );
            await waitingVisibility.scrollIntoViewIfNeeded();
            await normal.screenshot({
              path: join(artifacts, '04-pending-purchase-visibility.png'),
            });
            await mainSave.click();
          } finally {
            releaseWorkspaceSave();
          }
          await normal.getByRole('heading', { name: '编辑采购事项' }).waitFor({ state: 'hidden' });
          assert.equal(
            (await feed()).body.items.filter((row: { title: string }) => row.title === pendingName)
              .length,
            1,
          );
          await normal.unroute(workspaceEndpoint);
          const visibleNames = [
            '测试采购三',
            '测试采购四',
            '测试采购五',
            '测试采购六',
            '测试采购七',
          ];
          const privateName = '测试未发布采购';
          for (const [index, name] of [...visibleNames, privateName].entries()) {
            await normal.getByRole('button', { name: '新增采购', exact: true }).click();
            await normal.getByRole('heading', { name: '新建采购事项' }).waitFor();
            await normal.getByLabel('采购名称').fill(name);
            const visibility = normal.getByRole('checkbox', { name: '业主可见' });
            assert.equal(await visibility.isChecked(), false);
            if (name !== privateName) await visibility.check();
            else {
              await normal.locator('dialog').getByLabel('采购状态').selectOption('已下单');
              await normal.locator('dialog').getByLabel('品牌', { exact: true }).fill('内部品牌');
              await normal.locator('dialog').getByLabel('型号', { exact: true }).fill('内部型号');
            }
            await normal.getByText('本地已保存，待提交', { exact: true }).waitFor();
            await mainSave.click();
            await normal.locator('dialog').waitFor({ state: 'hidden' });
            await normal.getByRole('button', { name: '编辑采购' + name }).waitFor();
            const delivered = (await feed()).body.items.map(
              ({ title }: { title: string }) => title,
            );
            assert.deepEqual(
              delivered.sort(),
              [original.name, pendingName, ...visibleNames.slice(0, index + 1)].sort(),
            );
          }
          const statusName = visibleNames[0];
          const changedCard = normal.getByRole('combobox', { name: '采购状态' + statusName });
          const phoneItem = async () =>
            (await feed()).body.items.find(({ title }: { title: string }) => title === statusName);
          await expect(changedCard.locator('option')).toHaveText(['待采购', '已下单', '已到货']);
          await changedCard.selectOption('已到货');
          const arrived = normal.getByRole('dialog', { name: '标为已到货' });
          await expect(arrived.getByText('请先填写品牌和型号并确认下单。')).toBeVisible();
          await arrived.getByRole('button', { name: '取消', exact: true }).click();
          await expect(changedCard).toHaveValue('待采购');
          await changedCard.selectOption('已下单');
          const ordered = normal.getByRole('dialog', { name: '标为已下单' });
          const confirmOrder = ordered.getByRole('button', { name: '确认', exact: true });
          await ordered.getByLabel('型号').fill('测试型号');
          await expect(confirmOrder).toBeDisabled();
          await ordered.getByLabel('品牌').fill('测试品牌');
          await ordered.screenshot({ path: join(artifacts, '05-confirm-order.png') });
          await confirmOrder.click();
          await expect(changedCard).toHaveValue('已下单');
          assert.equal((await phoneItem()).state, 'bought');
          await changedCard.selectOption('已到货');
          await expect(arrived.getByText('确认这项采购已到货？')).toBeVisible();
          await expect(arrived.getByLabel('品牌')).toHaveCount(0);
          await expect(arrived.getByLabel('型号')).toHaveCount(0);
          await arrived.screenshot({ path: join(artifacts, '06-confirm-arrival.png') });
          await arrived.getByRole('button', { name: '确认', exact: true }).focus();
          await normal.keyboard.press('Enter');
          await expect(arrived).toBeHidden();
          await expect(changedCard).toHaveValue('已到货');
          assert.equal((await phoneItem()).state, 'complete');
          assert.equal((await phoneItem()).feedback.brand, '测试品牌');
          await changedCard.selectOption('待采购');
          const reopen = normal.getByRole('dialog', { name: '撤销到货' });
          await expect(reopen.getByRole('button', { name: '确认', exact: true })).toBeDisabled();
          await reopen.getByLabel('对外说明').fill('测试重新采购');
          await normal.setViewportSize({ width: 390, height: 844 });
          await expect
            .poll(async () => {
              const bounds = await reopen.boundingBox();
              return !!bounds && bounds.x >= 0 && bounds.x + bounds.width <= 390;
            })
            .toBe(true);
          await reopen.screenshot({ path: join(artifacts, '07-confirm-reopen.png') });
          await reopen.getByRole('button', { name: '确认', exact: true }).click();
          await expect(reopen).toBeHidden();
          await expect(changedCard).toHaveValue('已下单');
          assert.equal((await phoneItem()).state, 'bought');
          assert.equal((await phoneItem()).feedback.model, '测试型号');
          assert.equal((await phoneItem()).returnReason, '测试重新采购');
          await normal.close();
          const savedPending = (await request('/workspace', 'GET', undefined, founder)).body;
          const browserNames = new Set([pendingName, ...visibleNames, privateName]);
          assert.equal(savedPending.data.purchases.length, browserNames.size + 1);
          const privateOrder = savedPending.data.purchases.find(
            (p: { name: string }) => p.name === privateName,
          );
          assert.equal(privateOrder.status, '已下单');
          const privateFeedback = (
            await request('/owner-purchases/p1/' + privateOrder.id, 'GET', undefined, founder)
          ).body.item;
          assert.equal(privateFeedback.published, false);
          assert.equal(privateFeedback.brand, '内部品牌');
          assert.equal(privateFeedback.model, '内部型号');
          // Keep the fixture set for the remaining cases unchanged.
          const cleanup = await request(
            '/workspace',
            'PUT',
            {
              revision: savedPending.revision,
              data: {
                ...savedPending.data,
                purchases: savedPending.data.purchases.filter(
                  (row: { name: string }) => !browserNames.has(row.name),
                ),
              },
            },
            founder,
          );
          assert.equal(cleanup.status, 200, JSON.stringify(cleanup.body));

          const alias = await write('publication', {
            publication: {
              ...published,
              title: '789',
              description: '旧对外说明',
              specification: original.specification,
              quantity: original.quantity,
            },
          });
          assert.equal(alias.status, 200, JSON.stringify(alias.body));
          assert.equal((await feed()).body.items[0].title, '789');
          const narrow = await open(founder, 760, 'reduce');
          await narrow.getByRole('checkbox', { name: '业主可见' }).waitFor();
          await inspectRow(narrow);
          await narrow.screenshot({ path: join(artifacts, '02-narrow-purchase-editor.png') });
          await narrow.setViewportSize({ width: 390, height: 844 });
          await inspectRow(narrow);
          await narrow.screenshot({ path: join(artifacts, '03-compact-purchase-editor.png') });
          await narrow.getByRole('button', { name: '选择最迟采购日期' }).click();
          await narrow.locator('.calendar-popover:popover-open').waitFor();
          await narrow.keyboard.press('Escape');
          await narrow.locator('.calendar-popover:popover-open').waitFor({ state: 'hidden' });
          // Saving an unchanged, already visible editor repairs its stale public title.
          await narrow.locator('dialog').getByRole('button', { name: '保存', exact: true }).click();
          await narrow.getByRole('heading', { name: '编辑采购事项' }).waitFor({ state: 'hidden' });
          assert.equal((await feed()).body.items[0].title, original.name);
          await narrow.close();
          const lowMotion = await open(founder, 1280, 'reduce');
          await lowMotion.getByRole('button', { name: '代为确认购买' }).click();
          await lowMotion.getByLabel('购买备注').fill('测试商品链接 https://example.com/item');
          await lowMotion.getByLabel('购买备注').focus();
          assert.equal(
            await lowMotion
              .getByLabel('购买备注')
              .evaluate((node) => getComputedStyle(node).filter),
            'none',
          );
          await lowMotion.screenshot({ path: join(artifacts, '02-desktop-purchase-feedback.png') });
          await lowMotion.getByRole('button', { name: '取消', exact: true }).last().click();
          await lowMotion.goto(base);
          await lowMotion.context().grantPermissions(['clipboard-read', 'clipboard-write']);
          await lowMotion
            .getByRole('button', { name: /编辑当前项目|编辑项目一号住宅/ })
            .first()
            .click();
          const accessPanel = lowMotion.locator('dialog .owner-access');
          await accessPanel.getByText('业主授权', { exact: true }).click();
          await accessPanel.getByLabel('业主称呼').fill('邀请口令验收');
          await accessPanel.getByLabel('业主手机号', { exact: true }).fill('13900000009');
          await accessPanel.getByRole('button', { name: '授权并生成邀请' }).click();
          const inviteField = accessPanel.getByLabel('一次性邀请口令（24 小时有效）');
          const code = await inviteField.inputValue();
          assert.match(code, /^[a-f0-9]{64}$/);
          await accessPanel.getByRole('button', { name: '复制邀请口令' }).click();
          assert.equal(await lowMotion.evaluate(() => navigator.clipboard.readText()), code);
          const pathField = accessPanel.getByLabel('开发工具邀请路径');
          assert.equal(
            await pathField.inputValue(),
            'owner-login/pages/welcome/index?invite=' + code,
          );
          await pathField.scrollIntoViewIfNeeded();
          await lowMotion.locator('dialog').screenshot({
            path: join(artifacts, '08-owner-invitation.png'),
            mask: [inviteField, pathField],
            maskColor: '#e8ebe4',
          });
          await accessPanel
            .locator('.owner-access-member')
            .filter({ hasText: '邀请口令验收' })
            .getByRole('button', { name: '撤销本项目授权' })
            .click();
          await lowMotion.close();
          const limited = await open(employee, 1280, 'no-preference');
          assert.equal(await limited.getByText('业主采购协同', { exact: true }).count(), 0);
          assert.equal(await limited.getByRole('checkbox', { name: '业主可见' }).count(), 0);
          await limited.close();
        } finally {
          await browser.close();
        }
      } else {
        const workspace = (await request('/workspace', 'GET', undefined, founder)).body;
        assert.equal(
          (await write('edit', { revision: workspace.revision, publication: { visible: true } }))
            .status,
          200,
        );
      }
      assert.equal((await request('/accounts/employee/purchase-permission','PUT',{ granted:true },founder)).status,200);
      assert.equal((await request(desktop, 'GET', undefined, employee)).status, 200);
      assert.equal((await request(staffApi(), 'GET', undefined, employee)).status, 403);
      assert.equal(
        (await request('/owner-purchases/p2/existing', 'GET', undefined, employee)).status,
        404,
      );
      let record = (await feed()).body.items[0];
      assert.equal(record.title, original.name);
      assert.equal(record.specification, original.specification);
      assert.equal(record.quantity, original.quantity);
      assert.equal(record.due, original.due);
      assert.equal(record.description, '旧对外说明');
      assert.equal(record.state, 'pending');
      assert.ok(!JSON.stringify(record).includes('PRIVATE-'));
      assert.deepEqual(Object.keys(record).sort(), [
        'description',
        'due',
        'feedback',
        'id',
        'quantity',
        'reference',
        'returnReason',
        'specification',
        'state',
        'title',
        'version',
      ]);
      assert.equal((await write('finish', {})).status, 409);
      const confirm = {
        action: 'purchase',
        requestId: randomUUID(),
        version: record.version,
        feedback: { brand: '品牌', model: 'A-01', note: 'https://example.com/item' },
      };
      const respond = (body: object, bearer = tokenA, route = postPhone) =>
        request(route, 'POST', body, '', bearer);
      async function sharedStatus(status: string, state: string) {
        const workspace = (await request('/workspace', 'GET', undefined, founder)).body;
        assert.equal(workspace.data.purchases.find((p: { id: string }) => p.id === 'existing').status, status);
        const db = await admin.query("SELECT payload->>'status' AS status FROM purchase WHERE id='existing'");
        assert.equal(db.rows[0].status, status);
        assert.equal((await feed()).body.items[0].state, state);
        const staff = await read();
        assert.equal(staff.complete ? 'complete' : staff.bought ? 'bought' : 'pending', state);
        return workspace;
      }
      assert.equal(
        (await respond({ ...confirm, feedback: { ...confirm.feedback, brand: '' } })).status,
        400,
      );
      assert.equal(
        (await respond(confirm, tokenB, projects + '/p2/purchases/existing/feedback')).status,
        404,
      );
      const otherConfirm = { ...confirm, requestId: randomUUID() };
      const competing = await Promise.all([respond(confirm), respond(otherConfirm, tokenB)]);
      assert.deepEqual(competing.map((r) => r.status).sort(), [200, 409]);
      const firstWon = competing[0].status === 200;
      assert.equal(
        (await respond(firstWon ? confirm : otherConfirm, firstWon ? tokenA : tokenB)).status,
        200,
      );
      assert.equal((await read()).model, 'A-01');
      record = (await feed()).body.items[0];
      assert.equal(record.state, 'bought');
      const orderedWorkspace = await sharedStatus('已下单', 'bought');
      const withdraw = { action: 'withdraw', requestId: randomUUID(), version: record.version };
      assert.equal((await respond(withdraw)).status, 200);
      assert.equal((await respond(withdraw)).status, 200);
      const withdrawnWorkspace = await sharedStatus('待采购', 'pending');
      assert.equal(withdrawnWorkspace.revision, orderedWorkspace.revision + 1);
      assert.equal((await request('/workspace', 'PUT', {
        revision: orderedWorkspace.revision, data: orderedWorkspace.data,
      }, founder)).status, 409);
      assert.equal((await feed()).body.items[0].feedback.model, 'A-01');
      assert.equal((await write('purchase', { feedback: confirm.feedback }, employee)).status, 200);
      assert.equal((await read()).feedbackActor, 'employee');
      assert.equal((await write('return', { reason: '请重新核对尺寸' }, employee)).status, 200);
      record = (await feed()).body.items[0];
      assert.equal(record.returnReason, '请重新核对尺寸');
      assert.equal(
        (await respond({ ...confirm, requestId: randomUUID(), version: record.version })).status,
        200,
      );
      const beforeHide = (await request('/workspace', 'GET', undefined, founder)).body;
      const hide = {
        action: 'edit',
        requestId: randomUUID(),
        revision: beforeHide.revision,
        version: (await read()).version,
        publication: { visible: false },
      };
      assert.equal((await change(hide, employee)).status, 200);
      assert.equal((await change(hide, employee)).status, 200);
      assert.equal((await change({ ...hide, requestId: randomUUID() }, employee)).status, 409);
      assert.equal((await read()).model, 'A-01');
      assert.equal(
        (await request('/workspace', 'GET', undefined, founder)).body.revision,
        beforeHide.revision,
      );
      assert.deepEqual((await feed()).body.items, []);
      assert.equal((await respond(withdraw)).status, 404);
      assert.equal((await write('publication', { publication: published })).status, 200);
      assert.equal((await feed()).body.items[0].title, published.title);
      const dbState = (await request('/workspace', 'GET', undefined, founder)).body;
      const syncName = await write('edit', {
        revision: dbState.revision,
        publication: { visible: true },
      });
      assert.equal(syncName.status, 200, JSON.stringify(syncName.body));
      const syncedItem = (await feed()).body.items[0];
      assert.equal(syncedItem.title, original.name);
      assert.equal(syncedItem.state, 'bought');
      assert.equal(syncedItem.feedback.model, 'A-01');
      assert.equal(syncedItem.description, published.description);
      assert.equal(syncName.body.workspace.revision, dbState.revision);
      const updated = await request(
        '/workspace',
        'PUT',
        {
          revision: dbState.revision,
          data: {
            ...dbState.data,
            purchases: [{ ...dbState.data.purchases[0], due: '2026-12-08' }],
          },
        },
        founder,
      );
      assert.equal(updated.status, 200, JSON.stringify(updated.body));
      assert.equal((await feed()).body.items[0].due, '2026-12-08');
      assert.equal((await feed()).body.items[0].state, 'bought');
      const done = await write('finish', {}, employee);
      assert.equal(done.status, 200, JSON.stringify(done.body));
      record = (await feed()).body.items[0];
      assert.equal(record.state, 'complete');
      assert.equal(
        (await respond({ ...confirm, requestId: randomUUID(), version: record.version })).status,
        409,
      );
      const reopened = await write('reopen', { reason: '计划变更' }, employee);
      assert.equal(reopened.status, 200, JSON.stringify(reopened.body));
      await sharedStatus('已下单', 'bought');
      record = (await feed()).body.items[0];
      assert.equal((await respond({ action: 'withdraw', requestId: randomUUID(), version: record.version })).status, 200);
      await sharedStatus('待采购', 'pending');

      const canonical = (await request('/workspace', 'GET', undefined, founder)).body;
      const creation = {
        action: 'create',
        requestId: randomUUID(),
        revision: canonical.revision,
        purchase: { ...original, id: 'new-purchase', name: '第二笔', status: '已完成' },
        publication: { visible: true },
      };
      const endpoint = '/owner-purchases/p1/new-purchase';
      const created = await request(endpoint, 'POST', creation, founder);
      assert.equal(created.status, 200, JSON.stringify(created.body));
      assert.ok(
        created.body.workspace.data.purchases.some((p: { id: string }) => p.id === 'new-purchase'),
      );
      assert.equal((await request(endpoint, 'POST', creation, founder)).status, 200);
      const both = (await feed()).body.items;
      assert.equal(both.length, 2);
      assert.equal(
        both.find((item: { id: string }) => item.id === 'new-purchase').state,
        'complete',
      );
      for (const table of [
        'owner_portal.purchase_collaboration',
        'owner_portal.purchase_staff',
        'owner_portal.purchase_event',
      ])
        await assert.rejects(
          () => runtime.query('SELECT * FROM ' + table),
          (error: any) => error.code === '42501',
        );
      await assert.rejects(() =>
        admin.query("DELETE FROM owner_portal.purchase_event WHERE workspace_id='w'"),
      );
      await pool.query("DELETE FROM purchase WHERE workspace_id='w' AND id='new-purchase'");
      await admin.query("INSERT INTO purchase VALUES('w','new-purchase','p1',NULL,$1)", [
        JSON.stringify(creation.purchase),
      ]);
      assert.equal((await feed()).body.items.length, 1);
      assert.equal(
        (
          await admin.query(
            "SELECT count(*)::int AS count FROM owner_portal.purchase_event WHERE workspace_id='w' AND purchase_id IN ('existing','new-purchase')",
          )
        ).rows[0].count,
        artifacts ? 15 : 13,
      );
      const originalImage = await sharp({
        create: { width: 48, height: 32, channels: 3, background: '#728c62' },
      })
        .png()
        .withMetadata({ exif: { IFD0: { Artist: 'PRIVATE-IMAGE-METADATA' } } })
        .toBuffer();
      const photoRequest = {
        action: 'purchase',
        requestId: randomUUID(),
        version: (await feed()).body.items[0].version,
        feedback: {
          brand: '示例品牌',
          model: 'A-18',
          note: '示例图片反馈',
          link: 'HTTPS://example.com/item?sku=18',
          image: originalImage.toString('base64'),
        },
      };
      await purchaseTest.test(
        'purchase link and private JPEG synchronize and retain an exact retry receipt',
        async () => {
          assert.equal(
            (
              await respond({
                ...photoRequest,
                feedback: { ...photoRequest.feedback, link: 'https://user:pwd@example.com/item' },
              })
            ).status,
            400,
          );
          assert.equal(
            (
              await respond({
                ...photoRequest,
                feedback: {
                  ...photoRequest.feedback,
                  image: Buffer.from('not an image').toString('base64'),
                },
              })
            ).status,
            400,
          );
          const rivalPhoto = {
            ...photoRequest,
            requestId: randomUUID(),
            feedback: { ...photoRequest.feedback, note: '并发反馈' },
          };
          const raced = await Promise.all([respond(photoRequest), respond(rivalPhoto)]);
          assert.deepEqual(raced.map((r) => r.status).sort(), [200, 409]);
          const accepted = raced[0].status === 200 ? photoRequest : rivalPhoto;
          const visible = (await feed()).body.items[0];
          assert.equal(visible.feedback.link, 'https://example.com/item?sku=18');
          assert.equal(visible.feedback.brand, '示例品牌');
          assert.match(visible.feedback.imageId, /^[a-f0-9]{64}$/);
          const imageId = visible.feedback.imageId;
          evidencePhotoPath = phone + '/existing/photo/' + imageId;
          if (accepted) {
            assert.equal((await respond(accepted)).status, 200);
            assert.equal(
              (
                await respond({
                  ...accepted,
                  feedback: { ...accepted.feedback, link: 'https://example.com/different' },
                })
              ).status,
              409,
            );
          }
          assert.equal((await read()).link, visible.feedback.link);
          assert.equal((await read()).imageId, imageId);
          if (process.env.CHUNMO_V21_SCREENSHOTS) {
            const { chromium, expect } = await import('@playwright/test');
            const browser = await chromium.launch({
              executablePath: '/usr/bin/chromium',
              args: ['--no-sandbox'],
            });
            try {
              const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
              await page.context().addCookies([
                { name: 'chunmo_session', value: founder, url: base + '/api' },
              ]);
              await page.addInitScript(() => sessionStorage.setItem('chunmo-space', 'cloud'));
              await page.goto(base);
              await page.getByRole('button', { name: '采购管理', exact: true }).click();
              const status = page.getByRole('combobox', { name: '采购状态内部采购' });
              await expect(status).toHaveValue('已下单');
              const release = { action: 'withdraw', requestId: randomUUID(), version: visible.version };
              assert.equal((await respond(release)).status, 200);
              await expect(status).toHaveValue('待采购', { timeout: 8000 });
              await page.reload();
              await expect(status).toHaveValue('待采购');
              assert.deepEqual((await feed()).body.items[0].feedback, visible.feedback);
              await page.screenshot({ path: join(process.env.CHUNMO_V21_SCREENSHOTS, '采购撤销实时同步.png') });
            } finally {
              await browser.close();
            }
          }
          const ownerPhoto = await request(evidencePhotoPath, 'GET', undefined, '', tokenA);
          assert.equal(ownerPhoto.status, 200);
          assert.equal((await request(evidencePhotoPath)).status, 401);
          assert.equal(
            (await request(evidencePhotoPath.replace('/p1/', '/p2/'), 'GET', undefined, '', tokenA))
              .status,
            404,
          );
          assert.equal(
            (
              await request(
                evidencePhotoPath.replace('/existing/', '/new-purchase/'),
                'GET',
                undefined,
                '',
                tokenA,
              )
            ).status,
            404,
          );
          const staffPhoto = await request(
            desktop + '/photo/' + imageId,
            'GET',
            undefined,
            founder,
          );
          assert.equal(staffPhoto.status, 200);
          assert.equal(staffPhoto.body.image, ownerPhoto.body.image);
          const meta = await sharp(Buffer.from(ownerPhoto.body.image, 'base64')).metadata();
          assert.equal(meta.format, 'jpeg');
          assert.equal(meta.exif, undefined);
          const events = (
            await admin.query(
              `
          SELECT input,before_value,after_value FROM owner_portal.purchase_event
          WHERE actor_kind='owner' AND purchase_id='existing' AND input#>>'{feedback,imageId}'=$1
        `,
              [imageId],
            )
          ).rows;
          assert.equal(events.length, 1);
          assert.ok(!JSON.stringify(events).includes(ownerPhoto.body.image));
          assert.equal(
            (await admin.query('SELECT count(*)::int n FROM owner_portal.purchase_feedback_photo'))
              .rows[0].n,
            1,
          );
          await assert.rejects(
            () => runtime.query('SELECT jpeg FROM owner_portal.purchase_feedback_photo'),
            (error: any) => error.code === '42501',
          );
          const replacement = await write('purchase', {
            feedback: {
              brand: '公司代确认',
              model: '005',
              note: '公司核对',
              link: visible.feedback.link,
            },
          });
          assert.equal(replacement.status, 200);
          assert.equal(replacement.body.item.imageId, imageId);
          assert.equal((await feed()).body.items[0].feedback.brand, '公司代确认');
          assert.equal(
            (await write('publication', { publication: { ...published, published: false } }))
              .status,
            200,
          );
          assert.equal(
            (await request(evidencePhotoPath, 'GET', undefined, '', tokenA)).status,
            404,
          );
          assert.equal((await write('publication', { publication: published })).status, 200);
          assert.equal(
            (await request(evidencePhotoPath, 'GET', undefined, '', tokenA)).status,
            200,
          );
          const activePhoto = (await feed()).body.items[0];
          const removed = {
            ...photoRequest,
            requestId: randomUUID(),
            version: activePhoto.version,
            feedback: { ...photoRequest.feedback, brand: '公司代确认', image: '' },
          };
          assert.equal((await respond(removed)).status, 200);
          assert.equal(
            (await request(evidencePhotoPath, 'GET', undefined, '', tokenA)).status,
            404,
          );
          assert.equal((await read()).imageId, null);
          assert.equal(
            (
              await respond({
                ...removed,
                requestId: randomUUID(),
                version: (await feed()).body.items[0].version,
                feedback: { ...removed.feedback, image: photoRequest.feedback.image },
              })
            ).status,
            200,
          );
          assert.equal(
            (await request(evidencePhotoPath, 'GET', undefined, '', tokenA)).status,
            200,
          );
          assert.equal(
            (await admin.query('SELECT count(*)::int n FROM owner_portal.purchase_feedback_photo'))
              .rows[0].n,
            1,
          );
          if (artifacts) {
            const { chromium, expect } = await import('@playwright/test');
            const browser = await chromium.launch({
              executablePath: '/usr/bin/chromium',
              args: ['--no-sandbox'],
            });
            try {
              const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
              await page
                .context()
                .addCookies([{ name: 'chunmo_session', value: founder, url: base + '/api' }]);
              await page.addInitScript(() => sessionStorage.setItem('chunmo-space', 'cloud'));
              await page.goto(base);
              await page.getByRole('button', { name: '采购管理', exact: true }).click();
              await page.getByRole('button', { name: '编辑采购内部采购' }).click();
              const modal = page.getByRole('dialog');
              await expect(modal.getByText(visible.feedback.link, { exact: false })).toBeVisible();
              await modal.getByRole('button', { name: '查看购买图片' }).click();
              await expect(modal.getByRole('img', { name: '业主购买图片' })).toBeVisible();
              assert.ok(
                await modal
                  .getByRole('img', { name: '业主购买图片' })
                  .evaluate(
                    (img) =>
                      img instanceof HTMLImageElement && img.complete && img.naturalWidth > 0,
                  ),
              );
              await modal.screenshot({ path: join(artifacts, 'owner-005-desktop-feedback.png') });
            } finally {
              await browser.close();
            }
          }
        },
      );
      await purchaseTest.test('home and project reminders share purchase status and owner reversals', async () => {
        const shanghai = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);
        const entries = [
          { id: 'reminder-today', name: '今日采购测试', due: shanghai, status: '待采购' },
          { id: 'reminder-tomorrow', name: '明日采购测试', due: plus(shanghai, 1), status: '待采购' },
          { id: 'legacy-arrival', name: '历史直接到货', due: plus(shanghai, 3), status: '已到货' },
        ];
        for (const entry of entries) {
          const workspace = (await request('/workspace', 'GET', undefined, founder)).body;
          const created = await request('/owner-purchases/p1/' + entry.id, 'POST', {
            action: 'create', revision: workspace.revision, requestId: randomUUID(),
            purchase: { ...original, ...entry }, publication: { visible: true },
          }, founder);
          assert.equal(created.status, 200, JSON.stringify(created.body));
        }
        const phoneItem = async (key: string) =>
          (await feed()).body.items.find(({ id }: { id: string }) => id === key);
        const ownerAction = async (key: string, action: string, project = 'p1', token = tokenB) =>
          respond({ action, requestId: randomUUID(), version: (await phoneItem(key)).version },
            token, projects + '/' + project + '/purchases/' + key + '/feedback');
        const afterLegacy = await ownerAction('legacy-arrival', 'reopen');
        assert.equal(afterLegacy.status, 200);
        assert.equal((await phoneItem('legacy-arrival')).state, 'pending');
        assert.equal((await ownerAction('reminder-today', 'finish')).status, 409);
        assert.equal((await ownerAction('reminder-today', 'reopen', 'p2')).status, 404);

        async function statusIs(key: string, state: string, status: string) {
          const database = await admin.query("SELECT payload->>'status' AS status FROM purchase WHERE id=$1", [key]);
          const workspace = (await request('/workspace', 'GET', undefined, founder)).body;
          assert.equal(database.rows[0].status, status);
          assert.equal(workspace.data.purchases.find(({ id }: { id: string }) => id === key).status, status);
          assert.equal((await phoneItem(key)).state, state);
        }
        const evidence = process.env.CHUNMO_V21_SCREENSHOTS;
        if (evidence) {
          const { chromium, expect } = await import('@playwright/test');
          const browser = await chromium.launch({ executablePath: '/usr/bin/chromium', args: ['--no-sandbox'] });
          try {
            const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
            await page.context().addCookies([{ name: 'chunmo_session', value: employee, url: base + '/api' }]);
            await page.addInitScript(() => sessionStorage.setItem('chunmo-space', 'cloud'));
            await page.goto(base + '/?view=overview');
            const change = (name: string) => page.getByRole('button', { name: '更改采购状态：' + name });
            const choose = page.getByRole('dialog', { name: '更改采购状态' });
            const order = page.getByRole('dialog', { name: '标为已下单' });
            const arrival = page.getByRole('dialog', { name: '标为已到货' });
            const fillOrder = async (dialog: typeof order) => {
              await dialog.getByLabel('品牌').fill('测试品牌');
              await dialog.getByLabel('型号').fill('QA-01');
              await dialog.getByRole('button', { name: '确认', exact: true }).click();
            };
            const today = page.getByTestId('today-panel');
            await today.getByRole('button', { name: '更改采购状态：今日采购测试' }).click();
            await expect(choose.getByRole('button', { name: '已下单', exact: true })).toBeVisible();
            await expect(choose.getByRole('button', { name: '已到货', exact: true })).toBeVisible();
            assert.equal((await phoneItem('reminder-today')).state, 'pending');
            await choose.screenshot({ path: join(evidence, '今日提醒采购状态选项.png') });
            await page.emulateMedia({ reducedMotion: 'reduce' });
            await page.setViewportSize({ width: 1024, height: 730 });
            const option = choose.getByRole('button', { name: '已下单', exact: true });
            await option.focus();
            await expect(option).toBeFocused();
            const [left, right, frame] = await Promise.all([
              option.boundingBox(),
              choose.getByRole('button', { name: '已到货', exact: true }).boundingBox(),
              choose.boundingBox(),
            ]);
            assert.ok(left && right && frame && left.x >= frame.x && left.x + left.width <= right.x);
            assert.ok(right.x + right.width <= frame.x + frame.width && frame.x + frame.width <= 1024);
            await page.setViewportSize({ width: 1440, height: 900 });
            await choose.getByRole('button', { name: '已下单', exact: true }).click();
            await fillOrder(order);
            await expect(page.locator('[data-agenda-id="reminder-today"]')).toHaveAttribute('data-purchase-status', '已下单');
            await statusIs('reminder-today', 'bought', '已下单');

            await page.getByRole('button', { name: '打开工地：一号住宅' }).click();
            await page.getByTestId('tomorrow-panel').getByRole('button', { name: '更改采购状态：明日采购测试' }).click();
            await choose.getByRole('button', { name: '已到货', exact: true }).click();
            await arrival.getByRole('button', { name: '填写下单信息' }).click();
            await fillOrder(arrival);
            await arrival.getByRole('button', { name: '确认', exact: true }).click();
            await expect(arrival).toHaveCount(0);
            await expect(page.locator('[data-agenda-id="reminder-tomorrow"]')).toHaveAttribute('data-purchase-status', '已到货');
            await statusIs('reminder-tomorrow', 'complete', '已到货');
            const before = (await phoneItem('reminder-tomorrow')).feedback;
            const reopen = { action: 'reopen', requestId: randomUUID(), version: (await phoneItem('reminder-tomorrow')).version };
            const endpoint = phone + '/reminder-tomorrow/feedback';
            const competing = { ...reopen, requestId: randomUUID() };
            const race = await Promise.all([
              respond(reopen, tokenB, endpoint), respond(competing, tokenB, endpoint),
            ]);
            assert.deepEqual(race.map((result) => result.status).sort(), [200, 409]);
            assert.equal((await respond(race[0].status === 200 ? reopen : competing, tokenB, endpoint)).status, 200);
            await expect(page.locator('[data-agenda-id="reminder-tomorrow"]')).toHaveAttribute('data-purchase-status', '已下单');
            await statusIs('reminder-tomorrow', 'bought', '已下单');
            assert.equal((await ownerAction('reminder-tomorrow', 'withdraw')).status, 200);
            await expect(page.getByTestId('tomorrow-panel').locator('[data-agenda-id="reminder-tomorrow"]')).toHaveAttribute('data-purchase-status', '待采购');
            assert.deepEqual((await phoneItem('reminder-tomorrow')).feedback, before);

            await page.getByRole('button', { name: '采购管理', exact: true }).click();
            const card = page.getByRole('combobox', { name: '采购状态今日采购测试' });
            await expect(card).toHaveValue('已下单');
            assert.equal((await ownerAction('reminder-today', 'finish')).status, 200);
            await expect(card).toHaveValue('已到货');
            const completion = await admin.query(
              `SELECT r.completed_name,e.actor_name FROM purchase_record r
               JOIN owner_portal.purchase_event e ON e.workspace_id=r.workspace_id AND e.purchase_id=r.id
               WHERE r.id='reminder-today' AND e.actor_kind='owner' AND e.operation='finish'`,
            );
            assert.ok(completion.rows[0].completed_name);
            assert.equal(completion.rows[0].completed_name, completion.rows[0].actor_name);
            await card.selectOption('待采购');
            const reopenDialog = page.getByRole('dialog', { name: '撤销到货' });
            await reopenDialog.getByLabel('对外说明').fill('员工复核到货状态');
            await reopenDialog.getByRole('button', { name: '确认', exact: true }).click();
            await expect(card).toHaveValue('已下单');
            await card.selectOption('待采购');
            await page.getByRole('dialog', { name: '标为待采购' })
              .getByRole('button', { name: '确认', exact: true }).click();
            await expect(card).toHaveValue('待采购');
            await page.reload();
            await expect(card).toHaveValue('待采购');
            await statusIs('reminder-today', 'pending', '待采购');
            await statusIs('reminder-tomorrow', 'pending', '待采购');
            await expect(change('明日采购测试')).toHaveCount(0);
          } finally {
            await browser.close();
          }
        }
      });
    },
  );
  await t.test(
    'unified WeChat login, canonical claims, independent sessions, binding conflicts and permission revocation',
    async () => {
      const browserAssets = process.env.CHUNMO_V21_SCREENSHOTS;
      const pwd = 'Test-unified-2026!';
      await admin.query(
        "INSERT INTO account(id,workspace_id,login,password_hash,role,display_name) VALUES('unified-user','w','unified-user',$1,'employee','秦实'),('another-user','w','another-user',$1,'employee','周审')",
        [await passwordHash(pwd)],
      );
      const call = async (path: string, input: object, referer = true) => {
        const response = await fetch(base + '/api/mini-login/v1/' + path, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(referer
              ? { Referer: 'https://servicewechat.com/wx1111111111111111/0/page-frame.html' }
              : {}),
          },
          body: JSON.stringify(input),
        });
        return {
          status: response.status,
          body: await response.json(),
          cookie: (/chunmo_session=([a-f0-9]{64})/.exec(response.headers.get('set-cookie') ?? '') ??
            [])[1],
        };
      };
      const which = async (code: string) => (await call('discover', { code })).body.roles;
      const target = '/accounts/unified-user/wechat';
      assert.equal((await request('/accounts/wechat', 'GET', undefined, employee)).status, 403);
      assert.equal((await request('/owner-accounts', 'GET', undefined, employee)).status, 403);
      assert.equal((await call('discover', { code: 'demo_a' }, false)).status, 403);
      assert.equal((await call('discover', { code: 'invalid' })).status, 401);
      assert.equal((await call('discover', { code: 'demo_a', role: 'employee' })).status, 400);
      assert.deepEqual(await which('demo_a'), ['owner']);
      assert.deepEqual(await which('stranger'), []);
      assert.equal((await call('enter', { code: 'stranger', role: 'employee' })).status, 403);
      assert.equal((await call('enter', { code: 'stranger', role: 'owner' })).status, 403);
      assert.equal(
        (await request(target, 'PUT', { action: 'set-phone', phone: '13900000027' }, founder))
          .status,
        200,
      );
      assert.equal(
        (
          await request(
            '/accounts/another-user/wechat',
            'PUT',
            { action: 'set-phone', phone: '13900000027' },
            founder,
          )
        ).status,
        409,
      );
      const attrs = { code: 'demo_a', phoneCode: 'valid', login: 'unified-user', password: pwd };
      assert.equal(
        (await call('bind-employee', { ...attrs, password: 'Wrong-password' })).status,
        401,
      );
      assert.equal((await call('bind-employee', { ...attrs, phoneCode: 'different' })).status, 409);
      const staffResult = await call('bind-employee', attrs);
      assert.equal(staffResult.status, 200, JSON.stringify(staffResult.body));
      assert.ok(staffResult.cookie);
      assert.equal(
        (await request('/auth/session', 'GET', undefined, staffResult.cookie)).body.user.id,
        'unified-user',
      );
      assert.deepEqual(await which('demo_a'), ['employee', 'owner']);
      await admin.query(
        "INSERT INTO department(id,workspace_id,name,english_name,active) VALUES('design-dept','w','设计部','',true)",
      );
      await admin.query(
        "INSERT INTO member_card(workspace_id,account_id,english_name,department_id,job_title) VALUES('w','unified-user','','design-dept','主案设计师')",
      );
      const miniProfileUrl = base + '/api/mini-employee/v1/profile';
      const employeeProfile = await fetch(miniProfileUrl, {
        headers: {
          Referer: 'https://servicewechat.com/wx1111111111111111/0/page-frame.html',
          Cookie: 'chunmo_session=' + staffResult.cookie,
        },
      });
      assert.equal(employeeProfile.status, 200);
      assert.deepEqual(await employeeProfile.json(), {
        name: '秦实',
        department: '设计部',
        jobTitle: '主案设计师',
      });
      assert.equal((await fetch(miniProfileUrl)).status, 403);
      const gatewayHeaders = {
        'Content-Type': 'application/json',
        Referer: 'https://servicewechat.com/wx1111111111111111/0/page-frame.html',
      };
      const gateway = base + '/api/mini-photo-candidate/';
      const proofReply = await fetch(gateway + 'bootstrap', {
        method: 'POST',
        headers: gatewayHeaders,
        body: JSON.stringify({ code: 'demo_a' }),
      });
      assert.equal(proofReply.status, 200);
      const proof = (await proofReply.json()).proof;
      const signed = { ...gatewayHeaders, 'X-Chunmo-Mini-Proof': proof };
      assert.equal((await fetch(gateway + 'workbench/workspace', { headers: signed })).status, 401);
      const records = await fetch(gateway + 'workbench/records', {
        headers: { ...signed, Cookie: 'chunmo_session=' + staffResult.cookie },
      });
      assert.equal(records.status, 200);
      async function saveMiniStatus(status: string, cookie = founder, viaSidecar = false) {
        const headers = {
          ...signed,
          Cookie: 'chunmo_session=' + cookie,
          'X-CSRF-Token': hash('csrf:' + cookie),
        };
        const url = gateway + 'workbench/workspace';
        const snapshot = await (await fetch(url, { headers })).json();
        const item = snapshot.data.purchases.find((row: { id: string }) => row.id === 'existing');
        const body = {
          protocol: 3,
          revision: snapshot.revision,
          requestId: randomUUID(),
          changes: [{
            collection: 'purchases', kind: 'record', id: item.id,
            before: item, after: { ...item, status },
            proof: snapshot.resourceProofs[JSON.stringify(['purchases', 'record', item.id])],
          }],
        };
        // The production sidecar forwards only the body, trusted Origin, session and CSRF.
        if (viaSidecar) return request('/workspace', 'PUT', body, cookie);
        return fetch(url, { method: 'PUT', headers, body: JSON.stringify(body) });
      }
      const expectMiniStatus = async (status: string, ownerState: string) => {
        const browser = (await request('/workspace', 'GET', undefined, founder)).body;
        assert.equal(browser.data.purchases.find(({ id }: { id: string }) => id === 'existing').status, status);
        const persisted = await admin.query("SELECT payload->>'status' AS status FROM purchase WHERE id='existing'");
        assert.equal(persisted.rows[0].status, status);
        const list = await request(projects + '/p1/purchases', 'GET', undefined, '', tokenA);
        assert.equal(list.body.items.find(({ id }: { id: string }) => id === 'existing').state, ownerState);
      };
      assert.equal((await saveMiniStatus('待采购')).status, 200);
      await expectMiniStatus('待采购', 'pending');
      assert.equal((await saveMiniStatus('已下单')).status, 200);
      await expectMiniStatus('已下单', 'bought');
      assert.equal((await saveMiniStatus('已到货', founder, true)).status, 200);
      await expectMiniStatus('已到货', 'complete');
      assert.equal((await saveMiniStatus('待采购', staffResult.cookie)).status, 200);
      await expectMiniStatus('已下单', 'bought');
      assert.equal((await saveMiniStatus('待采购', staffResult.cookie, true)).status, 200);
      await expectMiniStatus('待采购', 'pending');
      assert.equal(
        (
          await fetch(gateway + 'workbench/workspace', {
            method: 'PUT',
            headers: { ...signed, Cookie: 'chunmo_session=' + staffResult.cookie },
            body: JSON.stringify({
              protocol: 3,
              changes: [{ collection: 'projects', kind: 'record', after: {} }],
            }),
          })
        ).status,
        400,
      );

      assert.equal(
        (await call('bind-employee', { ...attrs, code: 'other', login: 'another-user' })).status,
        409,
      );
      const ownerResult = await call('enter', { code: 'demo_a', role: 'owner' });
      assert.equal(ownerResult.status, 200);
      assert.equal(ownerResult.cookie, undefined);
      assert.equal(
        (await request('/auth/session', 'GET', undefined, ownerResult.body.token)).status,
        401,
      );
      assert.equal(
        (await request(projects, 'GET', undefined, '', staffResult.body.remembered.token)).status,
        401,
      );
      const listing = await request('/owner-accounts', 'GET', undefined, founder);
      assert.equal(listing.status, 200);
      assert.equal(
        listing.body.members.find((r: { name: string }) => r.name === '甲').projects.length,
        2,
      );
      assert.ok(!JSON.stringify(listing).includes('13900000001'));
      assert.equal(
        (
          await request(
            staffApi('p2') + '/members',
            'POST',
            { name: '其他人', phone: '13900000001', create: true },
            founder,
          )
        ).status,
        409,
      );
      const perm = '/accounts/unified-user/purchase-permission';
      assert.equal((await request('/accounts/legacy-purchaser/purchase-permission','PUT',{ granted:false },founder)).status,200);
      assert.equal((await admin.query("SELECT can_write FROM project_permission WHERE workspace_id='w' AND account_id='legacy-purchaser'")).rows[0].can_write,false);
      assert.equal(
        (await request(perm, 'PUT', { granted: true }, employee)).status,
        403,
      );
      assert.equal(
        (await request(perm, 'PUT', { project: 'secret', granted: true }, founder)).status,
        400,
      );
      assert.equal((await request(perm, 'GET', undefined, founder)).body.granted, true);
      assert.equal(
        (await request(perm, 'PUT', { granted: false }, founder)).status,
        200,
      );
      assert.equal((await request(perm, 'GET', undefined, founder)).body.granted, false);
      assert.equal((await request('/owner-purchases/p1/existing', 'GET', undefined, staffResult.cookie)).status,403);
      assert.equal((await saveMiniStatus('已下单', staffResult.cookie)).status,403);
      assert.equal(
        (await request(perm, 'PUT', { granted: true }, founder)).status,
        200,
      );
      const globalProjects = (await request('/owner-purchases', 'GET', undefined, staffResult.cookie)).body.projects;
      assert.ok(['p1','p2'].every((id) => globalProjects.some((project: {id:string}) => project.id === id)));

      assert.deepEqual(
        (await request('/auth/wechat-binding', 'GET', undefined, staffResult.cookie)).body,
        { phoneSuffix: '0027', bound: true },
      );
      assert.deepEqual((await request('/auth/wechat-binding', 'GET', undefined, employee)).body, {
        phoneSuffix: null,
        bound: false,
      });
      assert.equal((await request('/auth/wechat-binding')).status, 401);

      if (browserAssets) {
        await admin.query(`
          INSERT INTO account(id,workspace_id,login,password_hash,role,display_name)
          SELECT 'layout-user-' || n,'w','layout-user-' || n,a.password_hash,'employee',
            '联调员工 ' || lpad(n::text,2,'0')
          FROM generate_series(1,12) n JOIN account a ON a.id='unified-user'
        `);
        for (let n = 0; n < 12; n++) {
          const fixture = await request(
            staffApi() + '/members',
            'POST',
            {
              name: '联调业主 ' + String(n + 1).padStart(2, '0'),
              phone: '139006000' + String(n).padStart(2, '0'),
            },
            founder,
          );
          assert.equal(fixture.status, 200);
        }
        const { chromium, expect } = await import('@playwright/test');
        await mkdir(browserAssets, { recursive: true });
        const browser = await chromium.launch({
          executablePath: '/usr/bin/chromium',
          args: ['--no-sandbox'],
        });
        try {
          async function open(
            token: string,
            width: number,
            height: number,
            reducedMotion: 'reduce' | 'no-preference',
            legacy = false,
          ) {
            const page = await browser.newPage({ viewport: { width, height }, reducedMotion });
            await page
              .context()
              .addCookies([{ name: 'chunmo_session', value: token, url: base + '/api' }]);
            await page.addInitScript(() => sessionStorage.setItem('chunmo-space', 'cloud'));
            await page.goto(legacy ? base + '/?ui=legacy' : base);
            const trigger = page.getByRole('button', { name: '账号管理', exact: true });
            await trigger.waitFor();
            await trigger.click();
            return page;
          }
          function panel(page: import('@playwright/test').Page) {
            const shell = page.getByRole('dialog', { name: '账号管理', exact: true });
            const primary = shell.getByRole('tablist', { name: '账号管理功能' });
            const secondary = shell.getByRole('tablist', { name: '账号分类' });
            const dir = shell.locator('.account-directory');
            const frame = () =>
              shell.evaluate((node) => {
                const [shell, menu, footer] = [
                  node,
                  node.querySelector('.account-tabs')!,
                  node.querySelector(':scope > .modal-foot')!,
                ].map((element) => {
                  const b = element.getBoundingClientRect();
                  return [b.x, b.y, b.width, b.height];
                });
                return {
                  shell,
                  menu,
                  footer,
                  radius: getComputedStyle(node).borderRadius,
                  animation: getComputedStyle(node).animationName,
                };
              });
            return { shell, primary, secondary, dir, frame };
          }
          const page = await open(founder, 1440, 920, 'no-preference');
          const { shell, primary, secondary, dir, frame } = panel(page);
          await expect(primary.getByRole('tab')).toHaveText(['账号管理', '个人中心']);
          await expect(secondary.getByRole('tab')).toHaveText(['员工账号', '业主账号']);
          const original = await frame();
          assert.deepEqual(original.shell, [160, 80, 1120, 760]);
          assert.equal(original.animation, 'none');
          const unchanged = async () => expect.poll(frame).toEqual(original);
          const rows = dir.locator('tbody tr');
          const scroll = dir.getByLabel('账号列表滚动区');
          const heading = dir.getByRole('columnheader', { name: '姓名' });
          const pagination = dir.getByLabel('账号列表分页');
          const search = dir.getByRole('searchbox');
          const screenshot = async (name: string) =>
            shell.screenshot({ path: join(browserAssets, name) });
          await expect(rows).toHaveCount(10);
          await expect(pagination).toContainText('共 18 条');
          await expect(pagination).toContainText('1 / 2');
          await expect(dir.getByRole('button', { name: '上一页' })).toBeDisabled();
          const startHead = await heading.boundingBox();
          const startPager = await pagination.boundingBox();
          const startRow = await rows.first().boundingBox();
          assert.ok(startHead && startPager && startRow);
          await scroll.hover();
          await page.mouse.wheel(0, 420);
          await expect.poll(() => scroll.evaluate((node) => node.scrollTop)).toBeGreaterThan(0);
          assert.deepEqual(await heading.boundingBox(), startHead);
          assert.deepEqual(await pagination.boundingBox(), startPager);
          assert.ok((await rows.first().boundingBox())!.y < startRow.y);
          await unchanged();
          await screenshot('01-员工列表-滚动.png');
          await dir.getByRole('button', { name: '下一页' }).click();
          await expect(rows).toHaveCount(8);
          await expect(pagination).toContainText('2 / 2');
          await expect(dir.getByRole('button', { name: '下一页' })).toBeDisabled();
          await expect.poll(() => scroll.evaluate((node) => node.scrollTop)).toBe(0);
          await screenshot('02-员工列表-第二页.png');
          await search.fill('无效筛选');
          await expect(rows).toHaveCount(0);
          await expect(pagination).toContainText('共 0 条');
          await expect(pagination).toContainText('0 / 0');
          await unchanged();
          await search.fill('秦实');
          const person = dir.getByRole('button', { name: '秦实', exact: true });
          await expect(person).toBeVisible();
          const avatar = (await person.locator('.account-avatar').boundingBox())!;
          assert.equal(avatar.height, 36);
          assert.equal(avatar.width, 36);
          assert.equal(Math.round((await rows.first().boundingBox())!.height), 56);
          await person.click();
          const profileCard = page.getByRole('dialog', { name: '秦实', exact: true });
          await expect(profileCard.locator('.member-card')).toBeVisible();
          await page.keyboard.press('Escape');
          await expect(profileCard).toHaveCount(0);
          await dir.getByRole('button', { name: '秦实的操作' }).press('Enter');
          const menu = page.locator('.directory-menu:popover-open');
          await expect(menu).toBeVisible();
          const menuBounds = (await menu.boundingBox())!;
          assert(
            menuBounds.x >= 0 && menuBounds.x + menuBounds.width <= page.viewportSize()!.width,
          );
          await expect(menu.getByRole('button').last()).toHaveText('删除账号');
          await menu.getByRole('button', { name: '采购协同权限' }).click();
          const purchasePermission = page.getByRole('dialog', { name: '采购协同权限 · 秦实' });
          await expect(purchasePermission.getByText('全部工地 · 已授权')).toBeVisible();
          const globalAction = purchasePermission.getByRole('combobox', { name: '全局采购协同权限' });
          await expect(purchasePermission.getByRole('combobox')).toHaveCount(1);
          await expect(globalAction).toHaveValue('');
          await expect(purchasePermission.getByText('秦实', { exact:true })).toBeVisible();
          await expect(purchasePermission.getByRole('button', { name:'确认', exact:true })).toBeDisabled();
          await expect(globalAction.locator('option')).toHaveText(['请选择操作','授予全局权限','撤销全局权限']);
          for (const width of [1440, 810]) {
            await page.setViewportSize({ width, height: 920 });
            const box = (await purchasePermission.boundingBox())!;
            assert.ok(box.x >= 0 && box.x + box.width <= width);
            await purchasePermission.screenshot({ path: join(browserAssets, `员工全局采购权限-${width}.png`) });
          }
          await page.setViewportSize({ width: 1440, height: 920 });
          await globalAction.focus();
          await expect(globalAction).toBeFocused();
          await purchasePermission.getByRole('button', { name: '取消', exact: true }).click();
          await expect(purchasePermission).toHaveCount(0);
          await dir.getByRole('button', { name: '秦实的操作' }).click();
          await menu.getByRole('button', { name: '删除账号' }).click();
          const retirementConfirm = page.getByRole('dialog', { name: '删除账号 · 秦实' });
          await expect(retirementConfirm).toBeVisible();
          await retirementConfirm.screenshot({ path: join(browserAssets, '05-删除账号确认.png') });
          await retirementConfirm.getByRole('button', { name: '取消' }).click();
          await dir.getByRole('button', { name: '秦实的操作' }).click();
          await menu.getByRole('button', { name: '编辑名片' }).click();
          const cardEditor = page.getByRole('dialog', { name: '编辑名片 · 秦实' });
          await expect(cardEditor).toBeVisible();
          await cardEditor.getByRole('button', { name: '关闭浮窗' }).click();
          await expect(cardEditor).toHaveCount(0);
          await dir.getByRole('button', { name: '部门管理' }).click();
          const departments = page.getByRole('dialog', { name: '部门管理' });
          await expect(departments).toBeVisible();
          await departments.getByRole('button', { name: '关闭浮窗' }).click();
          await expect(departments).toHaveCount(0);

          await secondary.getByRole('tab', { name: '业主账号' }).click();
          await expect(rows).toHaveCount(10);
          await expect(pagination).toContainText('共 14 条');
          await expect(dir.getByRole('button', { name: '部门管理' })).toHaveCount(0);
          await dir.getByRole('button', { name: '下一页' }).click();
          await expect(rows).toHaveCount(4);
          await expect(pagination).toContainText('2 / 2');
          await dir.getByRole('combobox', { name: '按工地筛选' }).selectOption('p2');
          await expect(pagination).toContainText('共 1 条');
          await expect(pagination).toContainText('1 / 1');
          await expect(rows).toHaveCount(1);
          await expect(rows.first()).toContainText('甲');
          await unchanged();
          await dir.getByRole('combobox', { name: '按工地筛选' }).selectOption('');
          await expect(rows).toHaveCount(10);
          const toolbar = await Promise.all([
            search.boundingBox(),
            dir.getByRole('combobox', { name: '按工地筛选' }).boundingBox(),
            dir.getByRole('button', { name: '新增授权' }).boundingBox(),
          ]);
          const centers = toolbar.map((box) => box!.y + box!.height / 2);
          assert.ok(Math.max(...centers) - Math.min(...centers) < 2);
          await screenshot('03-业主列表.png');
          await dir.getByRole('button', { name: '新增授权' }).click();
          const grant = page.getByRole('dialog', { name: '新增业主授权' });
          await expect(grant.getByLabel('工地')).toBeVisible();
          await grant.getByRole('button', { name: '关闭浮窗' }).click();
          await expect(grant).toHaveCount(0);

          for (const [name, file] of [['个人中心', '04-个人中心.png']]) {
            await primary.getByRole('tab', { name, exact: true }).click();
            await expect(primary.getByRole('tab', { name, exact: true })).toHaveAttribute(
              'aria-selected',
              'true',
            );
            await unchanged();
            await screenshot(file);
          }
          await primary.getByRole('tab', { name: '账号管理', exact: true }).click();
          await expect(secondary.getByRole('tab', { name: '业主账号' })).toHaveAttribute(
            'aria-selected',
            'true',
          );
          await secondary.getByRole('tab', { name: '员工账号' }).click();
          await unchanged();
          await shell.getByRole('button', { name: '关闭', exact: true }).click();
          await expect(shell).toHaveCount(0);
          await page.getByRole('button', { name: '编辑项目一号住宅' }).click();
          const projectDialog = page.getByRole('dialog', { name: '编辑项目', exact: true });
          const rendering = projectDialog.getByLabel('效果图链接', { exact: true });
          const sharePath = '/pano/page/publik/pklimit?inf=isolated@@sample&sig=a%2Fb#scene';
          const pastedLink = 'https://vr.shinewonder.com' + sharePath;
          const publishedLink = 'https://8ec387dc.shinewonder.com' + sharePath;
          await rendering.fill(pastedLink);
          await page.mouse.click(4, 4);
          await expect(projectDialog).toBeVisible();
          await projectDialog.getByRole('button', { name: '取消', exact: true }).click();
          const discard = page.getByRole('dialog', { name: '放弃未保存的修改？' });
          await expect(discard).toBeVisible();
          await discard.getByRole('button', { name: '取消' }).click();
          await expect(rendering).toHaveValue(pastedLink);
          await expect(projectDialog.getByRole('link', { name: '预览效果图' })).toHaveAttribute(
            'rel',
            'noopener noreferrer',
          );
          await expect(projectDialog.getByRole('link', { name: '预览效果图' })).toHaveAttribute(
            'href',
            publishedLink,
          );
          await projectDialog.locator('.modal-body').evaluate((body) => {
            body.scrollTop = 0;
          });
          await projectDialog.screenshot({ path: join(browserAssets, '08-编辑项目.png') });
          await projectDialog.getByLabel('项目备注').fill('PROJECT-LINK-ATOMIC');
          const save = projectDialog.getByRole('button', { name: '保存', exact: true });
          await page.route(
            '**/api/projects/p1/owner-design',
            async (route) => {
              const committed = await route.fetch();
              assert.equal(committed.status(), 200);
              assert.equal((await committed.json()).rendering, publishedLink);
              await route.fulfill({ status: 503, json: { error: '隔离测试模拟网络异常' } });
            },
            { times: 1 },
          );
          await save.click();
          await expect(projectDialog.getByRole('alert')).toContainText('隔离测试模拟网络异常');
          await expect(rendering).toHaveValue(pastedLink);
          const replay = page.waitForResponse(
            (response) =>
              response.url().endsWith('/api/projects/p1/owner-design') &&
              response.request().method() === 'PUT',
          );
          await save.click();
          assert.equal((await (await replay).json()).rendering, publishedLink);
          await expect(projectDialog).toHaveCount(0);
          assert.equal(
            (await request('/projects/p1/owner-design', 'GET', undefined, founder)).body.rendering,
            publishedLink,
          );
          assert.equal(
            (await request('/workspace', 'GET', undefined, founder)).body.data.projects.find(
              (project: { id: string }) => project.id === 'p1',
            ).notes,
            'PROJECT-LINK-ATOMIC',
          );
          await page.getByRole('button', { name: '编辑当前项目' }).click();
          await rendering.waitFor();
          await projectDialog.getByRole('button', { name: '清空效果图' }).click();
          await save.click();
          await expect(projectDialog).toHaveCount(0);
          await page.close();

          const narrow = await open(founder, 720, 650, 'reduce', true);
          const compact = panel(narrow);
          const compactFrame = await compact.frame();
          assert.ok(Math.abs(compactFrame.shell[2] - 720 * 0.94) < 1);
          assert.equal(compactFrame.shell[3], 585);
          assert.equal(compactFrame.animation, 'none');
          for (const name of ['个人中心', '账号管理']) {
            await compact.primary.getByRole('tab', { name, exact: true }).click();
            await expect.poll(compact.frame).toEqual(compactFrame);
          }
          await compact.secondary.getByRole('tab', { name: '业主账号' }).click();
          await expect.poll(compact.frame).toEqual(compactFrame);
          const compactScroll = compact.dir.getByLabel('账号列表滚动区');
          await compactScroll.evaluate((node) => {
            node.scrollLeft = node.scrollWidth;
            node.scrollTop = node.scrollHeight;
          });
          await expect
            .poll(() => compactScroll.evaluate((node) => node.scrollLeft))
            .toBeGreaterThan(0);
          await expect
            .poll(() => compactScroll.evaluate((node) => node.scrollTop))
            .toBeGreaterThan(0);
          await expect(compact.dir.getByRole('columnheader', { name: '操作' })).toBeInViewport();
          assert.equal(
            await compact.shell.evaluate((node) => node.scrollWidth),
            await compact.shell.evaluate((node) => node.clientWidth),
          );
          await compactScroll.evaluate((node) => {
            node.scrollLeft = 0;
            node.scrollTop = 0;
          });
          await compact.shell.screenshot({ path: join(browserAssets, '07-窄屏账号管理.png') });
          await expect.poll(compact.frame).toEqual(compactFrame);
          await compact.shell.getByRole('button', { name: '关闭', exact: true }).click();
          await narrow.locator('.mobile-project-toggle').click();
          await narrow.getByTitle('一号住宅 · 项目设置').click();
          const narrowProject = narrow.getByRole('dialog', { name: '编辑项目', exact: true });
          await expect(
            narrowProject.getByRole('button', { name: '保存', exact: true }),
          ).toBeEnabled();
          const projectBody = narrowProject.locator('.modal-body');
          const projectFooter = narrowProject.locator('.modal-foot');
          await narrowProject.evaluate(async (modal) => {
            await Promise.all(
              modal.getAnimations().map((animation) => animation.finished.catch(() => {})),
            );
          });
          const footerPosition = () =>
            projectFooter.evaluate((footer) => (footer as HTMLElement).offsetTop);
          const startFooter = await footerPosition();
          await projectBody.evaluate((body) => {
            body.scrollTop = body.scrollHeight;
          });
          await expect
            .poll(() => projectBody.evaluate((body) => body.scrollTop))
            .toBeGreaterThan(0);
          assert.equal(await footerPosition(), startFooter);
          const bodyBox = (await projectBody.boundingBox())!;
          assert.ok(bodyBox.y + bodyBox.height <= (await projectFooter.boundingBox())!.y + 1);
          await expect(narrowProject.getByLabel('水电图链接')).toBeInViewport();
          await narrowProject.screenshot({ path: join(browserAssets, '09-窄屏编辑项目.png') });
          await narrow.close();

          const staffBrowser = await open(staffResult.cookie, 720, 850, 'reduce');
          const ordinary = panel(staffBrowser);
          await expect(ordinary.secondary.getByRole('tab', { name: '业主账号' })).toHaveCount(0);
          await expect(ordinary.primary.getByRole('tab', { name: '备份导入' })).toHaveCount(0);
          await expect(ordinary.dir.getByRole('button', { name: '部门管理' })).toHaveCount(0);
          await ordinary.primary.getByRole('tab', { name: '个人中心' }).click();
          await expect(ordinary.shell.getByText('•••••••0027')).toBeVisible();
          await expect(ordinary.shell.getByText('已绑定', { exact: true })).toBeVisible();
          await expect(ordinary.shell.getByRole('button', { name: '退出登录' })).toBeVisible();
          await staffBrowser.close();
        } finally {
          await browser.close();
        }
      }

      assert.equal((await request(target, 'PUT', { action: 'unlink' }, founder)).status, 200);
      assert.equal(
        (await request('/auth/session', 'GET', undefined, staffResult.cookie)).status,
        401,
      );
      assert.deepEqual(await which('demo_a'), ['owner']);
      assert.equal(
        (await request(projects, 'GET', undefined, '', ownerResult.body.token)).status,
        200,
      );
      const linkedAgain = await call('bind-employee', attrs);
      assert.equal(linkedAgain.status, 200);
      await admin.query(
        "UPDATE auth_session SET expires_at=now()-interval '1 second' WHERE account_id='unified-user'",
      );
      assert.equal(
        (await request('/auth/session', 'GET', undefined, linkedAgain.cookie)).status,
        401,
      );
      const again = await call('enter', { role: 'employee', code: 'demo_a' });
      assert.equal(again.status, 200);
      assert.equal(
        (
          await request(
            '/accounts/unified-user',
            'PATCH',
            { active: false, reason: 'departure' },
            founder,
          )
        ).status,
        200,
      );
      assert.equal((await request('/auth/session', 'GET', undefined, again.cookie)).status, 401);
      assert.deepEqual(await which('demo_a'), ['owner']);
      assert.equal(
        (await request('/accounts/unified-user', 'PATCH', { active: true }, founder)).status,
        200,
      );
      assert.equal((await call('enter', { role: 'employee', code: 'demo_a' })).status, 403);
    },
  );
  await t.test(
    'design links use the residence grant, a fixed HTTPS origin, and versioned audited writes',
    async () => {
      const settings = (id: string) => '/projects/' + id + '/owner-design';
      const feedDesign = (id: string, token: string) =>
        request('/mini-owner/v1/projects/' + id + '/design', 'GET', undefined, '', token);
      const startingAudits = (
        await admin.query("SELECT 1 FROM audit_event WHERE action='owner.design.update'")
      ).rowCount!;
      const body = {
        rendering: 'https://design.example.com/render/one',
        panorama: 'https://design.example.com/360/one',
        version: (await request(settings('p1'), 'GET', undefined, founder)).body.version as number,
      };
      assert.equal((await request(settings('p1'), 'GET', undefined, employee)).status, 403);
      assert.equal((await request(settings('p1'), 'PUT', body, employee)).status, 403);
      assert.equal((await request(settings('secret'), 'GET', undefined, founder)).status, 404);
      assert.equal((await feedDesign('p1', '')).status, 401);
      assert.deepEqual((await feedDesign('p1', tokenA)).body, { rendering: '', panorama: '' });
      for (const rendering of [
        'http://design.example.com/one',
        'https://design.example.com@external.example.com/one',
      ]) {
        assert.equal(
          (await request(settings('p1'), 'PUT', { ...body, rendering }, founder)).status,
          400,
        );
      }
      const stored = await request(settings('p1'), 'PUT', body, founder);
      assert.equal(stored.status, 200);
      assert.equal(stored.body.version, body.version + 1);
      assert.deepEqual((await feedDesign('p1', tokenA)).body, {
        rendering: body.rendering,
        panorama: body.panorama,
      });
      assert.deepEqual((await feedDesign('p1', tokenB)).body, {
        rendering: body.rendering,
        panorama: body.panorama,
      });
      assert.deepEqual((await feedDesign('p2', tokenA)).body, { rendering: '', panorama: '' });
      assert.equal((await feedDesign('p2', tokenB)).status, 404);
      assert.equal((await feedDesign('secret', tokenA)).status, 404);
      assert.equal((await request(settings('p1'), 'PUT', body, founder)).status, 409);
      assert.equal(
        (
          await request(
            settings('p1'),
            'PUT',
            { rendering: '', panorama: body.panorama, version: stored.body.version },
            founder,
          )
        ).status,
        200,
      );
      assert.deepEqual((await feedDesign('p1', tokenB)).body, {
        rendering: '',
        panorama: body.panorama,
      });
      const sharePath = '/pano/page/publik/pklimit?inf=sample@@demo&sig=a%2Fb&n=1&n=2#scene';
      const publicShare = 'https://vr.shinewonder.com' + sharePath;
      const dedicatedShare = 'https://8ec387dc.shinewonder.com' + sharePath;
      const submission = {
        rendering: publicShare,
        panorama: dedicatedShare,
        version: stored.body.version + 1,
      };
      for (const [rendering, message] of [
        ['https://vr.shinewonder.com/pano/page/preview?inf=sample', /预览/],
        ['https://8ec387dc.shinewonder.com/pano/page/publik/pklimit?inf=', /格式不正确/],
        ['https://8ec387dc.shinewonder.com.external.example.com' + sharePath, /域名未加入/],
        ['https://another.shinewonder.com' + sharePath, /域名未加入/],
      ] as const) {
        const rejected = await request(
          settings('p1'),
          'PUT',
          { ...submission, rendering },
          founder,
        );
        assert.equal(rejected.status, 400);
        assert.match(rejected.body.error, message);
      }
      const published = await request(settings('p1'), 'PUT', submission, founder);
      assert.equal(published.status, 200);
      assert.ok(published.body.origins.includes('https://8ec387dc.shinewonder.com'));
      assert.equal(published.body.rendering, dedicatedShare);
      assert.equal(published.body.panorama, dedicatedShare);
      assert.deepEqual((await feedDesign('p1', tokenA)).body, {
        rendering: dedicatedShare,
        panorama: dedicatedShare,
      });

      await admin.query(
        "UPDATE owner_portal.project_design SET rendering=$1,panorama=$2 WHERE project_id='p1'",
        [publicShare, 'https://outside.example.com/old'],
      );
      assert.deepEqual((await feedDesign('p1', tokenB)).body, {
        rendering: dedicatedShare,
        panorama: '',
        panoramaUnavailable: true,
        panoramaIssue: 'domain_unconfigured',
      });
      assert.equal((await feedDesign('secret', tokenA)).status, 404);
      const retained = await request(
        settings('p1'),
        'PUT',
        {
          rendering: publicShare,
          panorama: 'https://outside.example.com/old',
          version: published.body.version,
        },
        founder,
      );
      assert.equal(retained.status, 200);
      assert.equal(retained.body.version, published.body.version);
      assert.equal((await request(settings('p1'), 'GET', undefined, founder)).body.rendering, publicShare);
      const auditRows = (
        await admin.query(
          "SELECT after_value,changed_fields FROM audit_event WHERE action='owner.design.update'",
        )
      ).rows;
      assert.equal(auditRows.length, startingAudits + 3);
      assert.ok(!JSON.stringify(auditRows).includes('https://'));
    },
  );
  const list = (await request(staffApi(), 'GET', undefined, founder)).body.members;
  assert.equal(list.find((row: { name: string }) => row.name === '甲').maskedPhone, '*******0001');
  assert.ok(!JSON.stringify(list).includes('13900000001'));
  const id = list.find((row: { name: string }) => row.name === '甲').id;
  assert.equal((await request(staffApi() + '/members/' + id, 'DELETE', {}, founder)).status, 200);
  assert.ok(evidencePhotoPath);
  assert.equal(
    (await request('/mini-owner/v1/projects/p1/design', 'GET', undefined, '', tokenA)).status,
    404,
  );
  assert.equal(
    (await request('/mini-owner/v1/projects/p2/design', 'GET', undefined, '', tokenA)).status,
    200,
  );
  assert.equal((await request(evidencePhotoPath, 'GET', undefined, '', tokenA)).status, 404);
  assert.equal((await request(evidencePhotoPath, 'GET', undefined, '', tokenB)).status, 200);
  assert.deepEqual(
    (await request(projects, 'GET', undefined, '', tokenA)).body.projects.map(
      (row: { id: string }) => row.id,
    ),
    ['p2'],
  );
  assert.equal((await request(projects, 'GET', undefined, '', tokenB)).status, 200);
  const rebind = (await request(staffApi('p2') + '/members/' + id + '/rebind', 'POST', {}, founder))
    .body.invite;
  assert.equal((await request(projects, 'GET', undefined, '', tokenA)).status, 401);
  verified = { openid: 'demo_new_a', phone: '13900000001' };
  const newSession = await login(rebind);
  assert.equal(newSession.status, 200);
  await pool.query("DELETE FROM project WHERE workspace_id='w' AND id='p2'");
  await admin.query("INSERT INTO project VALUES('w','p2','{}')");
  assert.equal((await request(projects, 'GET', undefined, '', newSession.body.token)).status, 403);
  assert.equal((await request(projects, 'GET', undefined, '', tokenB)).status, 200);
  assert.equal((await request('/mini-owner/v1/auth/logout', 'POST', {}, '', tokenB)).status, 200);
  assert.equal((await request(projects, 'GET', undefined, '', tokenB)).status, 401);
  await t.test('employee lifecycle is atomic across sessions, assignments and studio history', async () => {
    const w = 'lifecycle', manager = 'lifecycle-admin', worker = 'lifecycle-staff', peer = 'lifecycle-peer';
    const adminToken = 'a5'.repeat(32), workerToken = 'b5'.repeat(32), peerToken = 'c5'.repeat(32);
    const miniToken = 'd5'.repeat(32);
    await admin.query('BEGIN');
    try {
      await admin.query('INSERT INTO cloud_workspace VALUES($1,$2,$3)', [w, '员工生命周期联调', manager]);
      await admin.query(
        "INSERT INTO account(id,workspace_id,login,password_hash,role,display_name) VALUES ($1,$4,$1,'unused','owner','朱负责人'),($2,$4,$2,'unused','employee','赵设计'),($3,$4,$3,'unused','employee','周监理')",
        [manager, worker, peer, w],
      );
      await admin.query(
        'INSERT INTO workspace_state VALUES($1,0,$2,$3)',
        [w, JSON.stringify(emptyData()), JSON.stringify(emptyHistory())],
      );
      await admin.query('COMMIT');
    } catch (error) {
      await admin.query('ROLLBACK');
      throw error;
    }
    const addSession = (account: string, token: string) => admin.query(
      "INSERT INTO auth_session(token_hash,account_id,expires_at) VALUES($1,$2,now()+interval '1 day')",
      [hash(token), account],
    );
    await Promise.all([addSession(manager, adminToken), addSession(worker, workerToken),
      addSession(worker, miniToken), addSession(peer, peerToken)]);
    const active = (await request('/studio-daily', 'GET', undefined, adminToken)).body.day;
    const expired = plus(active, -7), future = plus(active, 4);
    const project = { ...newProject(), name: '员工联调住宅', id: 'lifecycle-home', start: expired, end: future, staffIds: ['designer'] };
    const people = [
      { id: 'designer', name: '赵设计', role: '设计人员', active: true, notes: '', trade: '主案' },
      { id: 'external', name: '赵设计', role: '施工人员', active: true, notes: '', trade: '木工' },
    ];
    const trade = { id: 'stage', projectId: project.id, name: '准备', color: '#244e42', defaultColor: '#244e42', order: 0, staffIds: ['designer'] };
    const task = { id: 'open', projectId: project.id, tradeId: trade.id, name: '确认图纸', start: active,
      end: future, owner: '', notes: '', status: '进行中', staffAssignment: 'inherit' };
    const data = { ...emptyData(), projects: [project], trades: [trade], people,
      tasks: [task, { ...task, id: 'done', name: '历史量房', status: '已完成' }] };
    const initial = await request('/workspace', 'PUT', { revision: 0, data }, adminToken);
    assert.equal(initial.status, 200, JSON.stringify(initial.body));
    await admin.query(
      "INSERT INTO work_record(workspace_id,id,project_id,project_name,title,status,version,created_by,created_name,updated_by,updated_name) VALUES($1,'historical',$2,'员工联调住宅','历史现场记录','已完成',1,$3,'赵设计',$3,'赵设计')",
      [w, project.id, worker],
    );
    await admin.query('INSERT INTO project_permission VALUES($1,$2,$3,true)', [w, project.id, worker]);
    const completed = { id: randomUUID(), person: worker, planned: expired, actual: expired, interval: 3, at: new Date().toISOString() };
    const rule = (text: string, ids: string[], to = '') => ({
      id: randomUUID(), text, enabled: true, people: ids, weekdays: [0, 1, 2, 3, 4, 5, 6], from: '', to,
    });
    const duty = {
      rules: [rule('个人任务', [worker]), rule('共同任务', [worker, peer]), rule('已结束规则', [worker], expired)],
      weekly: [[worker], [], [], [], [], [], []],
      exceptions: [{ date: expired, people: [worker] }, { date: future, people: [worker, peer] }],
      cleaning: '',
      rotation: { interval: 3, people: [peer, worker], position: 0, start: expired, currentDate: active, history: [completed], corrections: [] },
    };
    await admin.query('INSERT INTO studio_daily VALUES($1,1,$2,$3,now())', [w, JSON.stringify(duty), manager]);
    const path = '/accounts/' + worker;
    const preview = async () => {
      const lookup = await request(path + '/lifecycle', 'GET', undefined, adminToken);
      assert.equal(lookup.status, 200, JSON.stringify(lookup.body));
      return lookup.body;
    };
    assert.equal((await request(path + '/lifecycle', 'GET', undefined, peerToken)).status, 403);
    const unbound = await preview();
    assert.equal(unbound.projects.length, 0);
    assert.equal(unbound.rules.length, 2);
    const link = await request(path + '/person-links', 'PUT', { stamp: unbound.stamp, people: ['designer'] }, adminToken);
    assert.equal(link.status, 200, JSON.stringify(link.body));
    assert.equal((await request(path, 'PATCH', { stamp: unbound.stamp, active: false }, adminToken)).status, 409);
    const linked = await preview();
    assert.deepEqual(linked.projects, [{ id: project.id, name: project.name }]);
    assert.deepEqual(linked.tasks.map((x: { id: string }) => x.id), ['open']);
    assert.equal(linked.duty.inRotation, true);
    assert.deepEqual(linked.duty.exceptions, [future]);

    const screenshots = process.env.CHUNMO_V21_SCREENSHOTS;
    if (screenshots) {
      const { chromium, expect } = await import('@playwright/test');
      await mkdir(screenshots, { recursive: true });
      const browser = await chromium.launch({ executablePath: '/usr/bin/chromium', args: ['--no-sandbox'] });
      try {
        for (const width of [1440, 810]) {
          const page = await browser.newPage({ viewport: { width, height: 760 }, reducedMotion: width === 810 ? 'reduce' : 'no-preference' });
          await page.context().addCookies([{ name: 'chunmo_session', value: adminToken, url: base + '/api' }]);
          await page.addInitScript(() => sessionStorage.setItem('chunmo-space', 'cloud'));
          await page.goto(base + '/');
          await page.getByRole('button', { name: '账号管理', exact: true }).click();
          const menu = page.getByRole('button', { name: '赵设计的操作', exact: true });
          await menu.press('Enter');
          await page.locator('.directory-menu:popover-open').getByRole('button', { name: '停用 / 离职' }).click();
          const panel = page.getByRole('dialog', { name: '停用员工账号 · 赵设计' });
          await expect(panel.getByText('1 个')).toBeVisible();
          await panel.getByRole('combobox', { name: '处理方式' }).selectOption('depart');
          const departure = page.getByRole('dialog', { name: '确认员工离职 · 赵设计' });
          await departure.locator('summary').first().click();
          await expect(departure.getByText('员工联调住宅', { exact: true })).toBeVisible();
          await expect(departure.getByRole('button', { name: '确认离职' })).toBeEnabled();
          const box = (await departure.boundingBox())!;
          assert.ok(box.x >= 0 && box.x + box.width <= width);
          assert.ok(box.y >= 0 && box.y + box.height <= 760);
          await departure.screenshot({ path: join(screenshots, `员工离职关联预览-${width}.png`) });
          await departure.getByRole('button', { name: '取消' }).click();
          await expect(departure).toHaveCount(0);
          await page.close();
        }
      } finally {
        await browser.close();
      }
    }
    assert.equal(await (await fetch(base + '/api/mini-employee/v1/profile', {
      headers: { Cookie: 'chunmo_session=' + miniToken, Referer: 'https://servicewechat.com/wx1111111111111111/0/page-frame.html' },
    })).status, 200);
    const suspend = await request(path, 'PATCH', { stamp: linked.stamp, active: false }, adminToken);
    assert.equal(suspend.status, 200, JSON.stringify(suspend.body));
    assert.equal((await request('/auth/session', 'GET', undefined, workerToken)).status, 401);
    const mini = await fetch(base + '/api/mini-employee/v1/profile', {
      headers: { Cookie: 'chunmo_session=' + miniToken, Referer: 'https://servicewechat.com/wx1111111111111111/0/page-frame.html' },
    });
    assert.equal(mini.status, 401);
    assert.equal((await request('/auth/session', 'GET', undefined, peerToken)).status, 200);
    const workspace = (await request('/workspace', 'GET', undefined, adminToken)).body;
    assert.equal(workspace.data.people.find((p: { id: string }) => p.id === 'designer').employmentStatus, 'suspended');
    assert.equal(workspace.data.people.find((p: { id: string }) => p.id === 'external').employmentStatus, undefined);
    assert.deepEqual(workspace.data.tasks.find((t: { id: string }) => t.id === 'done'), data.tasks[1]);
    const studio = (await request('/studio-daily', 'GET', undefined, adminToken)).body;
    assert.equal(studio.version, 2);
    assert.deepEqual(studio.value.rotation.people, [peer]);
    assert.equal(studio.value.rotation.currentDate, active);
    assert.deepEqual(studio.value.rotation.history, [completed]);
    assert.deepEqual(studio.value.exceptions, [{ date: expired, people: [worker] }, { date: future, people: [peer] }]);
    assert.deepEqual(studio.value.rules.map((r: { needsAssignment?: boolean }) => r.needsAssignment), [true, true, undefined]);
    const peersStudio = (await request('/studio-daily', 'GET', undefined, peerToken)).body;
    assert.deepEqual(peersStudio.value.rules.map((r: { text: string }) => r.text), ['共同任务']);
    const newTask = { ...task, id: 'bad', name: '旧草稿分配', staffIds: ['designer'], staffAssignment: 'explicit' };
    assert.equal((await request('/workspace', 'PUT', { revision: workspace.revision,
      data: { ...workspace.data, tasks: [...workspace.data.tasks, newTask] } }, adminToken)).status, 400);
    const purchase = { id: 'mention', projectId: project.id, name: '新的采购', taskId: '', due: future, leadDays: 0,
      status: '待采购', owner: '', notes: '', mentionIds: [worker] };
    assert.equal((await request('/workspace', 'PUT', { revision: workspace.revision,
      data: { ...workspace.data, purchases: [purchase] } }, adminToken)).status, 400);
    assert.equal((await admin.query('SELECT id FROM mention_notification WHERE workspace_id=$1', [w])).rowCount, 0);
    const reassigned = await request('/workspace', 'PUT', {
      revision: workspace.revision,
      data: {
        ...workspace.data,
        tasks: workspace.data.tasks.map((item: { id: string }) => item.id === 'open'
          ? { ...item, staffIds: ['external'], staffAssignment: 'explicit' } : item),
      },
    }, adminToken);
    assert.equal(reassigned.status, 200, JSON.stringify(reassigned.body));
    assert.equal((await request(path, 'PATCH', { stamp: (await preview()).stamp, active: true }, adminToken)).status, 200);
    assert.equal((await request('/auth/session', 'GET', undefined, workerToken)).status, 401);
    assert.deepEqual((await request('/studio-daily', 'GET', undefined, adminToken)).body.value, studio.value);
    assert.deepEqual((await request('/workspace', 'GET', undefined, adminToken)).body.data.tasks
      .find((item: { id: string }) => item.id === 'open').staffIds, ['external']);
    await addSession(worker, 'e5'.repeat(32));
    assert.equal((await request(path, 'PATCH', { stamp: (await preview()).stamp, active: false, reason: 'departure' }, adminToken)).status, 200);
    assert.equal((await request('/auth/session', 'GET', undefined, 'e5'.repeat(32))).status, 401);
    assert.equal((await preview()).status, 'departed');
    assert.equal((await request(path, 'DELETE', { stamp: (await preview()).stamp }, adminToken)).status, 200);
    assert.equal((await request(path, 'DELETE', {}, adminToken)).status, 200);
    assert.equal((await admin.query('SELECT * FROM project_permission WHERE account_id=$1', [worker])).rowCount, 0);
    assert.equal((await admin.query('SELECT * FROM work_record WHERE workspace_id=$1 AND created_by=$2', [w, worker])).rowCount, 1);
    const snapshot = (await admin.query('SELECT data FROM workspace_state WHERE workspace_id=$1', [w])).rows[0].data;
    assert.ok(!JSON.stringify(snapshot.people).includes('employeeAccountId'));
    assert.ok(!JSON.stringify(snapshot.people).includes('employmentStatus'));
    assert.deepEqual(snapshot.projects[0].staffIds, ['designer']);
    assert.deepEqual(snapshot.tasks.find((t: { id: string }) => t.id === 'done'), data.tasks[1]);
    assert.deepEqual((await admin.query("SELECT action FROM audit_event WHERE workspace_id=$1 AND entity_id=$2 ORDER BY revision",
      [w, worker])).rows.map((r) => r.action), ['account.person-links', 'account.lifecycle.suspend', 'account.lifecycle.restore',
        'account.lifecycle.depart', 'account.delete']);

    // Recreate raw pre-upgrade residue for an already deleted employee.
    // This bypasses the new application projections only in this isolated fixture.
    await admin.query('UPDATE studio_daily SET version=version+1,value=$2 WHERE workspace_id=$1',
      [w, JSON.stringify(duty)]);
    const rawStudio = async () => (await admin.query(
      'SELECT version,value FROM studio_daily WHERE workspace_id=$1', [w])).rows[0];
    const legacy = await rawStudio();
    const report = await transaction(async (c) => {
      await c.query('SET TRANSACTION READ ONLY');
      return (await employeeStockPlan(c)).report;
    });
    assert.deepEqual(await rawStudio(), legacy);
    const affected = report.workspaces.find((row) => row.workspace === w)!;
    assert.deepEqual(affected.unlinkedProfiles.map((p) => p.id), ['external']);
    assert.ok(affected.unlinkedAccounts.some((a) => a.id === peer));
    assert.deepEqual(affected.residual.map(({ id, status, dates }) => ({ id, status, dates })), [
      { id: worker, status: 'deleted', dates: [future] },
    ]);
    const error = new Error('rollback defect fixture');
    {
      const c = await admin.connect();
      try {
        await c.query('BEGIN');
        await c.query(
          `INSERT INTO audit_event(id,workspace_id,actor_id,action,entity_type,entity_id,after_value)
           VALUES($1,$2,$3,'account.person-links','account',$4,'{"people":["designer"]}')`,
          [randomUUID(), w, manager, peer]);
        const conflict = (await employeeStockPlan(c)).report.workspaces.find((row) => row.workspace === w)!;
        assert.deepEqual(conflict.duplicateLinks, [
          { person: 'designer', accounts: [peer, worker], conflictingAccounts: true },
        ]);
        await assert.rejects(() => applyEmployeeStock(c, report.cleanupStamp), /不明确/);
        await c.query('ROLLBACK');
      } finally { c.release(); }
    }
    await assert.rejects(() => transaction((c) => applyEmployeeStock(c, '0'.repeat(64))), /预览已变化/);
    assert.deepEqual(await transaction((c) => applyEmployeeStock(c, report.cleanupStamp)),
      { cleaned: 1, rollbackStamp: report.cleanupStamp });
    const clean = await rawStudio();
    assert.deepEqual(clean.value.rotation.history, [completed]);
    assert.deepEqual(clean.value.rotation.people, [peer]);
    assert.equal(clean.value.rotation.currentDate, active);
    assert.deepEqual(clean.value.exceptions, [{ date: expired, people: [worker] }, { date: future, people: [peer] }]);
    assert.deepEqual(clean.value.rules[0].people, []);
    assert.equal(clean.value.rules[0].needsAssignment, true);
    assert.equal((await transaction((c) => employeeStockPlan(c))).report.cleanupAccounts, 0);
    await assert.rejects(() => transaction((c) => checkEmployeeStockRollback(c)), /旧版无法读取/);
    await assert.rejects(() => transaction(async (c) => {
      await c.query("UPDATE studio_daily SET version=version+1 WHERE workspace_id=$1", [w]);
      await undoEmployeeStock(c, report.cleanupStamp);
      throw error;
    }), /已有变更/);
    assert.deepEqual(await rawStudio(), clean);
    assert.deepEqual(await transaction(async (c) => {
      const undone = await undoEmployeeStock(c, report.cleanupStamp);
      await checkEmployeeStockRollback(c);
      return undone;
    }), { restored: 1 });
    assert.deepEqual((await rawStudio()).value, legacy.value);
    await assert.rejects(() => transaction((c) => linkConfirmedEmployees(c, [
      { workspace: w, account: worker, person: 'designer' },
    ])), /已关联/);
    await assert.rejects(() => transaction((c) => linkConfirmedEmployees(c, [
      { workspace: w, account: peer, person: 'external' },
    ])), /已删除账号/);
    // A confirmed historical mapping has no effect on login state or original schedules.
    await transaction(async (c) => {
      assert.deepEqual(await linkConfirmedEmployees(c, [
        { workspace: w, account: worker, person: 'external' },
      ]), { linked: 1 });
      const result = (await employeeStockPlan(c)).report.workspaces.find((row) => row.workspace === w)!;
      assert.deepEqual(result.accountsWithMultipleProfiles[0].profiles, ['designer', 'external']);
      assert.deepEqual(result.unlinkedProfiles, []);
      assert.deepEqual((await c.query(
        'SELECT active,deleted_at IS NOT NULL AS deleted FROM account WHERE id=$1', [worker],
      )).rows, [{ active: false, deleted: true }]);
    });
  });
  await t.test(
    'employee avatar shares both authenticated surfaces; logical deletions revoke access and retain history',
    async () => {
      const localImage = async (width: number, background: string) =>
        'data:image/jpeg;base64,' +
        (
          await sharp({ create: { width, height: width, channels: 3, background } })
            .jpeg()
            .toBuffer()
        ).toString('base64');
      const miniHeaders = {
        Cookie: 'chunmo_session=' + employee,
        Referer: 'https://servicewechat.com/wx1111111111111111/0/page-frame.html',
      };
      const miniAvatar = base + '/api/mini-employee/v1/avatar';
      const miniRead = () => fetch(miniAvatar, { headers: miniHeaders });
      assert.equal((await miniRead()).status, 404);
      assert.equal(
        (
          await request(
            '/auth/avatar',
            'PUT',
            { image: await localImage(800, '#335b49') },
            employee,
          )
        ).status,
        200,
      );
      const saved = await miniRead();
      assert.equal(saved.status, 200);
      const savedBytes = await saved.arrayBuffer();
      assert.match(saved.headers.get('cache-control') ?? '', /no-store/);
      const upload = (csrf: string) =>
        localImage(512, '#2e403b').then((image) =>
          fetch(miniAvatar, {
            method: 'PUT',
            headers: { ...miniHeaders, 'Content-Type': 'application/json', 'X-CSRF-Token': csrf },
            body: JSON.stringify({ image }),
          }),
        );
      assert.equal((await upload('')).status, 403);
      assert.equal((await upload(hash('csrf:' + employee))).status, 200);
      const web = await fetch(base + '/api/accounts/employee/avatar', {
        headers: { Cookie: miniHeaders.Cookie },
      });
      assert.equal(web.status, 200);
      const webBytes = await web.arrayBuffer();
      assert.notDeepEqual(webBytes, savedBytes);
      assert.deepEqual(await (await miniRead()).arrayBuffer(), webBytes);
      assert.equal((await request('/accounts/employee', 'DELETE', {}, employee)).status, 403);
      assert.equal((await request('/accounts/founder', 'DELETE', {}, founder)).status, 409);
      assert.equal((await request('/accounts/employee', 'DELETE', {}, founder)).status, 200);
      assert.equal((await miniRead()).status, 401);
      assert.equal(
        (await request('/accounts/employee', 'PATCH', { active: true }, founder)).status,
        404,
      );
      assert.equal(
        (await request('/directory', 'GET', undefined, founder)).body.accounts.some(
          (account: { id: string }) => account.id === 'employee',
        ),
        false,
      );
      assert.equal(
        (await admin.query("SELECT active FROM account WHERE id='employee'")).rows[0].active,
        false,
      );
      assert.equal(
        (
          await admin.query(
            "SELECT id FROM audit_event WHERE action='account.delete' AND entity_id='employee'",
          )
        ).rowCount,
        1,
      );

      await admin.query('DELETE FROM owner_portal.login_limit');
      verified = { openid: 'retirement', phone: '13900000112' };
      const authorization = async () =>
        request(
          staffApi() + '/members',
          'POST',
          { name: '隔离账号', phone: verified.phone, create: true },
          founder,
        );
      const original = await authorization();
      const signed = await login(original.body.invite);
      assert.equal(signed.status, 200);
      const id = signed.body.owner.id;
      assert.equal(
        (await request('/owner-accounts/' + id + '/unlink', 'POST', {}, founder)).status,
        200,
      );
      assert.equal((await request(projects, 'GET', undefined, '', signed.body.token)).status, 401);
      const stillAuthorized = (
        await request(staffApi(), 'GET', undefined, founder)
      ).body.members.find((member: { id: string }) => member.id === id);
      assert.equal(stillAuthorized.active, true);
      assert.equal(stillAuthorized.bound, false);
      const invitedAgain = await request(
        staffApi() + '/members/' + id + '/invite',
        'POST',
        {},
        founder,
      );
      const signedAgain = await login(invitedAgain.body.invite);
      assert.equal(signedAgain.status, 200);
      assert.equal((await request('/owner-accounts/' + id, 'DELETE', {}, founder)).status, 200);
      assert.equal(
        (await request(projects, 'GET', undefined, '', signedAgain.body.token)).status,
        401,
      );
      assert.equal(
        (await request('/owner-accounts', 'GET', undefined, founder)).body.members.some(
          (member: { id: string }) => member.id === id,
        ),
        false,
      );
      assert.equal(
        (await request(staffApi() + '/members', 'POST', { memberId: id }, founder)).status,
        404,
      );
      assert.equal(
        (
          await admin.query(
            'SELECT revoked_at FROM owner_portal.project_grant WHERE member_id=$1 AND revoked_at IS NOT NULL',
            [id],
          )
        ).rowCount,
        1,
      );
      const replacement = await authorization();
      assert.equal(replacement.status, 200);
      const again = await login(replacement.body.invite);
      assert.equal(again.status, 200);
      assert.notEqual(again.body.owner.id, id);
    },
  );
  await t.test('ordinary design and engineering logins share global purchase permission across PC and WeChat', async () => {
    const workspace = 'staff-purchase-policy';
    const ids = ['policy-founder', 'policy-design', 'policy-engineer', 'policy-other'];
    const password = 'Isolated-purchase-policy-2026!';
    const project = { ...newProject(), id: 'policy-house', name: '权限联调住宅' };
    const item = {
      id: 'policy-item', projectId: project.id, name: '权限联调采购', taskId: '', leadDays: 0,
      status: '待采购', due: shanghaiReminderTime(new Date()).day, owner: '', notes: '',
    };
    const data = { ...emptyData(), projects: [project], purchases: [item] };
    const hashed = await passwordHash(password);
    const setup = await admin.connect();
    try {
      await setup.query('BEGIN');
      await setup.query('INSERT INTO cloud_workspace VALUES($1,$2,$3)', [workspace,'采购权限联调',ids[0]]);
      for (const [index, id] of ids.entries())
        await setup.query('INSERT INTO account(id,workspace_id,login,password_hash,role) VALUES($1,$2,$1,$3,$4)',
          [id,workspace,hashed,index ? 'employee' : 'owner']);
      for (const [index, name] of ['设计部','工程部','行政部'].entries()) {
        await setup.query('INSERT INTO department(workspace_id,id,name) VALUES($1,$2,$3)', [workspace,String(index),name]);
        await setup.query('INSERT INTO member_card(workspace_id,account_id,department_id) VALUES($1,$2,$3)', [workspace,ids[index+1],String(index)]);
      }
      await setup.query('INSERT INTO workspace_state VALUES($1,0,$2,$3)', [workspace,data,emptyHistory()]);
      await setup.query('INSERT INTO project VALUES($1,$2,$3)', [workspace,project.id,project]);
      await setup.query('INSERT INTO purchase VALUES($1,$2,$3,NULL,$4)', [workspace,item.id,project.id,item]);
      await setup.query('COMMIT');
    } catch (error) {
      await setup.query('ROLLBACK');
      throw error;
    } finally { setup.release(); }
    const signIn = async (login: string) => {
      const response = await fetch(base + '/api/auth/login', {
        method:'POST', headers:{ 'Content-Type':'application/json',Origin:base }, body:JSON.stringify({ login,password }),
      });
      assert.equal(response.status,200);
      const cookie = /chunmo_session=([a-f0-9]{64})/.exec(response.headers.get('set-cookie') ?? '')![1];
      const session = (await request('/auth/session','GET',undefined,cookie)).body;
      assert.equal(session.user.owner,login===ids[0]);
      return cookie;
    };
    const [director,designer] = await Promise.all(ids.slice(0,2).map(signIn));
    const [engineer,other] = await Promise.all(ids.slice(2).map(signIn));
    const itemPath = `/owner-purchases/${project.id}/${item.id}`;
    const permissions = (id: string) => `/accounts/${id}/purchase-permission`;
    const index = (cookie: string) => request('/owner-purchases','GET',undefined,cookie);
    const latest = (cookie: string) => request('/workspace','GET',undefined,cookie);
    assert.equal((await index(designer)).body.projects[0].id,project.id);
    assert.equal((await index(engineer)).body.projects[0].id,project.id);
    assert.deepEqual((await index(other)).body.projects,[]);
    assert.equal((await request('/owner-purchases/secret/unknown','GET',undefined,engineer)).status,403);
    assert.equal((await request('/owner-accounts','GET',undefined,engineer)).status,403);
    assert.equal((await request('/materials/operators/'+ids[2],'PUT',{ allowed:true },engineer)).status,403);
    assert.equal((await request(permissions(ids[3]),'PUT',{ granted:true },engineer)).status,403);
    const postStatus = async (cookie: string, action: string, extras: object = {}) => {
      const value = (await request(itemPath,'GET',undefined,director)).body.item;
      return request(itemPath,'POST',{ action,version:value.version,requestId:randomUUID(),...extras },cookie);
    };
    const csrfHeaders = { 'Content-Type':'application/json', Referer:'https://servicewechat.com/wx1111111111111111/0/page-frame.html' };
    const gateway = base + '/api/mini-photo-candidate/';
    const proof = (await (await fetch(gateway+'bootstrap',{ method:'POST',headers:csrfHeaders,
      body:JSON.stringify({ code:'staff-purchase-workbench' }) })).json()).proof;
    function changeBody(snapshot: any, status: string) {
      const before = snapshot.data.purchases.find((row: {id:string}) => row.id===item.id);
      return { protocol:3,revision:snapshot.revision,requestId:randomUUID(),changes:[{
        collection:'purchases',kind:'record',id:item.id,before,after:{ ...before,status },
        proof:snapshot.resourceProofs[JSON.stringify(['purchases','record',item.id])],
      }] };
    }
    const miniStatus = async (cookie: string, status: string) => {
      const headers = { ...csrfHeaders,'X-Chunmo-Mini-Proof':proof,Cookie:'chunmo_session='+cookie,
        'X-CSRF-Token':hash('csrf:'+cookie) };
      const url = gateway + 'workbench/workspace';
      const snapshot = await (await fetch(url,{ headers })).json();
      return fetch(url,{ method:'PUT',headers,body:JSON.stringify(changeBody(snapshot,status)) });
    };
    const dbStatus = async (status: string) => assert.equal((await admin.query(
      "SELECT payload->>'status' AS status FROM public.purchase WHERE workspace_id=$1 AND id=$2",[workspace,item.id],
    )).rows[0].status,status);
    assert.equal((await miniStatus(other,'已下单')).status,403); // Internal purchase, with an otherwise valid proof.
    assert.equal((await postStatus(engineer,'order',{ feedback:{brand:'联调品牌',model:'01',note:''} })).status,200);
    await dbStatus('已下单');
    assert.equal((await miniStatus(engineer,'已到货')).status,200);
    await dbStatus('已到货');
    const evidence = process.env.CHUNMO_V21_SCREENSHOTS;
    if (evidence) {
      const { chromium, expect } = await import('@playwright/test');
      const browser = await chromium.launch({ executablePath:'/usr/bin/chromium', args:['--no-sandbox'] });
      try {
        const page = await browser.newPage({ viewport:{ width:1280,height:820 } });
        await page.context().addCookies([{ name:'chunmo_session',value:engineer,url:base+'/api' }]);
        await page.addInitScript(() => sessionStorage.setItem('chunmo-space','cloud'));
        await page.goto(base);
        await page.getByRole('button',{ name:'采购管理', exact:true }).click();
        await page.getByRole('button',{ name:'编辑采购权限联调采购' }).click();
        const editor = page.getByRole('dialog',{ name:'编辑采购事项' });
        const reopen = editor.getByRole('button',{ name:'重新开启采购' });
        await expect(reopen).toBeEnabled();
        await reopen.scrollIntoViewIfNeeded();
        await editor.screenshot({ path:join(evidence,'工程部普通员工-内部采购操作.png') });
      } finally { await browser.close(); }
    }
    assert.equal((await miniStatus(designer,'待采购')).status,200);
    await dbStatus('已下单');
    assert.equal((await postStatus(designer,'reset')).status,200);
    await dbStatus('待采购');
    const version = (await latest(director)).body;
    const newSite = { ...newProject(),id:'policy-future-site',name:'新增采购工地' };
    const futureItem = { ...item, id:'policy-future-purchase', projectId:newSite.id, name:'新增工地采购' };
    assert.equal((await request('/workspace','PUT',{ revision:version.revision,
      data:{ ...version.data,projects:[...version.data.projects,newSite],
        purchases:[...version.data.purchases,futureItem] } },director)).status,200);
    assert.deepEqual(new Set((await index(engineer)).body.projects.map(({id}:{id:string}) => id)),new Set([project.id,newSite.id]));
    assert.deepEqual(new Set((await index(designer)).body.projects.map(({id}:{id:string}) => id)),new Set([project.id,newSite.id]));
    const futurePath = `/owner-purchases/${newSite.id}/${futureItem.id}`;
    const future = await request(futurePath,'GET',undefined,engineer);
    assert.equal(future.status,200);
    assert.equal((await request(futurePath,'POST',{ action:'order',version:future.body.item.version,
      requestId:randomUUID(),feedback:{ brand:'新工地品牌',model:'02',note:'' } },engineer)).status,200);
    const current = (await latest(engineer)).body;
    assert.equal((await request('/workspace','PUT',{ revision:current.revision,data:{ ...current.data,
      projects:current.data.projects.filter(({id}:{id:string})=>id!==newSite.id),
      purchases:current.data.purchases.filter(({projectId}:{projectId:string})=>projectId!==newSite.id) } },engineer)).status,403);
    assert.equal((await request(permissions(ids[2]),'PUT',{granted:false},director)).status,200);
    assert.equal((await miniStatus(engineer,'已下单')).status,403);
    assert.equal((await postStatus(engineer,'order',{feedback:{brand:'联调品牌',model:'01',note:''}})).status,403);
    assert.equal((await request(permissions(ids[3]),'PUT',{granted:true},director)).status,200);
    assert.equal((await index(other)).body.projects.length,2);
    const suspend = (await request(`/accounts/${ids[1]}/lifecycle`,'GET',undefined,director)).body;
    assert.equal((await request(`/accounts/${ids[1]}`,'PATCH',{active:false,stamp:suspend.stamp},director)).status,200);
    assert.equal((await index(designer)).status,401);
    assert.equal((await fetch(gateway+'workbench/workspace', { headers:{ ...csrfHeaders,
      'X-Chunmo-Mini-Proof':proof,Cookie:'chunmo_session='+designer } })).status,401);
    const retire = (await request(`/accounts/${ids[3]}/lifecycle`,'GET',undefined,director)).body;
    assert.equal((await request(`/accounts/${ids[3]}`,'PATCH',{active:false,reason:'departure',stamp:retire.stamp},director)).status,200);
    assert.equal((await index(other)).status,401);
    assert.equal((await admin.query('SELECT purchase_collaboration FROM account WHERE id=$1',[ids[3]])).rows[0].purchase_collaboration,null);
  });

  await t.test('subscription receipts, Shanghai scheduling and durable delivery are isolated by owner and residence', async () => {
    const workspace = 'subscription-test';
    const appId = 'wx1111111111111111';
    const template = purchaseReminderTemplate;
    const [alice, bob, outsider] = [randomUUID(),randomUUID(),randomUUID()];
    const chosen = [alice,bob];
    const day = '2026-12-15';
    const schedule = new Date(day + 'T01:00:00Z');
    const dayBefore = new Date(day + 'T00:59:59Z');
    const modes = { mode: 'mock' as const, template, appId, testMembers: chosen, key: process.env.CHUNMO_OWNER_DATA_KEY! };
    const hmac = (purpose: string, ...rest: string[]) => createHmac('sha256', Buffer.from(modes.key, 'hex'))
      .update(JSON.stringify([purpose,...rest])).digest('hex');
    const household1 = { ...newProject(), id: 'home-test-1', name: '超长住宅项目名称春茉测试项目十二月份装修联调', start: day, end: plus(day, 31) };
    const household2 = { ...newProject(), id: 'home-test-2', name: '隔离住宅乙', start: day, end: plus(day, 31) };
    const purchase = (id: string, projectId: string, offset: number, status = '待采购') =>
      ({ id, projectId, name: id === 'boundary' ? '加长待办采购物品用于验证订阅合并产出实际显示' : id,
        due: plus(day, offset), taskId: '', leadDays: 0, owner: '', notes: '', status });
    const purchases = [
      purchase('boundary', household1.id, 15), purchase('inside', household1.id, 13),
      purchase('outside', household1.id, 16), purchase('overdue', household1.id, -1),
      purchase('hidden', household1.id, 10), purchase('ordered', household1.id, 8, '已下单'),
      purchase('arrived', household1.id, 8, '已到货'), purchase('cancelled', household1.id, 8),
      purchase('legacy-cancelled', household1.id, 8, '已取消'),
      purchase('second-home', household2.id, 15),
    ];
    const adminToken = 'e7'.repeat(32), aliceToken = 'a7'.repeat(32), bobToken = 'b7'.repeat(32), outsiderToken = 'c7'.repeat(32);
    const seed = await admin.connect();
    try {
      await seed.query('BEGIN');
      await seed.query('INSERT INTO cloud_workspace VALUES($1,$2,$3)', [workspace,'采购订阅测试','subscribe-admin']);
      await seed.query(`INSERT INTO account(id,workspace_id,login,password_hash,role)
        VALUES('subscribe-admin',$1,'subscribe-admin','unused','owner')`, [workspace]);
      await seed.query(`INSERT INTO workspace_state VALUES($1,0,$2,$3)`, [workspace,
        { ...emptyData(), projects: [household1, household2], purchases: purchases.filter((p) => !p.id.includes('cancelled')) },emptyHistory()]);
      await seed.query("INSERT INTO auth_session(token_hash,account_id,expires_at) VALUES($1,'subscribe-admin',now()+interval '1 day')", [hash(adminToken)]);
      for(const house of [household1,household2]){
        await seed.query('INSERT INTO project VALUES($1,$2,$3)', [workspace,house.id,house]);
        await seed.query('INSERT INTO owner_portal.project_service VALUES($1,$2,true)', [workspace,house.id]);
      }
      for(const [index, member, identity, session] of [
        ['1',alice,'open-alice',aliceToken], ['2',bob,'open-bob',bobToken], ['3',outsider,'open-outsider',outsiderToken],
      ]) {
        await seed.query(`INSERT INTO owner_portal.member(id,workspace_id,label,phone_digest,phone_suffix,phone_sealed,identity_digest,app_id,bound_at)
          VALUES($1,$2,$3,$4,$5,'{}',$6,$7,clock_timestamp())`, [member,workspace,identity,hmac('phone-test',index),'000'+index,hmac('wechat',appId,identity),appId]);
        await seed.query("INSERT INTO owner_portal.session VALUES($1,$2,now()+interval '1 day')",[hmac('session',session),member]);
      }
      for(const [member, house] of [[alice,household1.id],[alice,household2.id],[bob,household1.id],[outsider,household1.id]])
        await seed.query('INSERT INTO owner_portal.project_grant(workspace_id,project_id,member_id) VALUES($1,$2,$3)',[workspace,house,member]);
      for(const p of purchases) {
        if(p.id !== 'cancelled') await seed.query('INSERT INTO purchase VALUES($1,$2,$3,NULL,$4)',[workspace,p.id,p.projectId,p]);
        await seed.query(`INSERT INTO owner_portal.purchase_collaboration(workspace_id,project_id,purchase_id,
          responsibility,published,title,description,specification,quantity,reference)
          VALUES($1,$2,$3,'owner',$4,$5,'','','','')`, [workspace,p.projectId,p.id,p.id !== 'hidden',p.name]);
      }
      await seed.query('COMMIT');
    } catch(error) {
      await seed.query('ROLLBACK');
      throw error;
    } finally { seed.release(); }
    await assert.rejects(() => runtime.query('SELECT recipient FROM owner_portal.reminder_grant'), (e: any) => e.code === '42501');
    await assert.rejects(() => runtime.query('SELECT * FROM owner_portal.reminder_item'), (e: any) => e.code === '42501');
    await assert.rejects(() => runtime.query("UPDATE owner_portal.reminder_attempt SET state='sent'"), (e: any) => e.code === '42501');

    process.env.CHUNMO_OWNER_REMINDER_MODE='mock';
    process.env.CHUNMO_OWNER_REMINDER_TEST_MEMBERS=chosen.join(',');
    const releaseApp = createApp({ unifiedLogin: false, ownerPortal: { db: runtime, key: modes.key, wechat: {
      appId,
      async openId(value) { return value.startsWith('bob') ? 'open-bob' : 'open-alice'; },
      async verify() { throw Error('unused'); },
    } } });
    if (process.env.CHUNMO_V21_SCREENSHOTS) releaseApp.use(express.static('dist'));
    const releaseServer = releaseApp.listen(0,'127.0.0.1');
    await once(releaseServer,'listening');
    const here = 'http://127.0.0.1:' + (releaseServer.address() as {port: number}).port;
    const saved = config.APP_ORIGIN;
    config.APP_ORIGIN = here;
    try {
      const ownerApi = async (path: string, token: string, body?: object, referer = true, origin = here) => {
        const response = await fetch(origin + '/api/mini-owner/v1' + path, {
          method: body ? 'POST' : 'GET',
          headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json',
            ...(referer && { Referer: 'https://servicewechat.com/' + appId + '/0/page-frame.html' })},
          ...(body && { body: JSON.stringify(body) }),
        });
        return { status: response.status, body: await response.json() };
      };
      const scope = '/purchase-reminders';
      assert.equal((await ownerApi(scope,'no')).status,401);
      assert.equal((await ownerApi(scope,aliceToken,undefined,false)).status,403);
      assert.deepEqual((await ownerApi(scope,outsiderToken)).body,{ enabled:false });
      assert.equal((await ownerApi('/projects/'+household2.id+'/purchases',bobToken)).status,404);
      const consent = (token: string, code: string, templateId = template) =>
        ownerApi(scope + '/consent',token,{ code,templateId });
      assert.equal((await consent(aliceToken,'alice-1','wrong-template')).status,400);
      assert.equal((await consent(aliceToken,'bob-wrong-identity')).status,409);
      const sent: { openid: string; message: ReminderMessage }[] = [];
      const worker = { ...modes, sender: async (openid: string, _template: string, message: ReminderMessage) => {
        sent.push({ openid,message });
        return { state:'sent',reason:'' } as const;
      } };
      assert.equal((await runPurchaseReminders(pool,worker,dayBefore)).unauthorized,0);
      const initial = await runPurchaseReminders(pool,worker,schedule,true);
      assert.equal(initial.unauthorized,3);
      assert.equal(sent.length,0);
      assert.deepEqual((await admin.query("SELECT DISTINCT reason FROM owner_portal.reminder_item")).rows,[{reason:'not_authorized'}]);
      assert.equal((await consent(aliceToken,'alice-1')).body.quota,1);
      assert.equal((await consent(aliceToken,'alice-1')).body.quota,1);
      assert.equal((await consent(outsiderToken,'outsider-1')).status,404);
      const envelope = (await admin.query("SELECT recipient FROM owner_portal.reminder_grant WHERE member_id=$1",[alice])).rows[0].recipient;
      assert.ok(envelope.iv && envelope.tag && !JSON.stringify(envelope).includes('open-alice'));

      let release: () => void;
      const paused = new Promise<void>((resolve) => { release = resolve; });
      let dispatch: () => void;
      const dispatching = new Promise<void>((resolve) => { dispatch = resolve; });
      const first = runPurchaseReminders(pool,{
        ...worker,sender: async (...args) => {
          dispatch();
          await paused;
          return worker.sender(...args);
        },
      },schedule);
      await Promise.race([dispatching, first.then(() => { throw Error('first run never reached provider'); })]);
      try {
        assert.equal((await runPurchaseReminders(pool,worker,schedule)).blocked,1);
        assert.equal((await admin.query("SELECT state FROM owner_portal.reminder_attempt")).rows[0].state,'sending');
      } finally { release!(); }
      assert.equal((await first).sent,1);
      assert.equal(sent.length,1);
      const one = sent[0];
      assert.equal(one.openid,'open-alice');
      assert.match(one.message.page,/reminderProject=home-test-1$/);
      assert.equal(one.message.data.time10.value,'2026年12月28日 23:59');
      assert.match(one.message.data.thing2.value,/等2项$/);
      assert.equal(one.message.data.phrase12.value,'待采购');
      assert.match(one.message.data.thing5.value,/共2项/);
      assert.ok(['thing4','thing2','thing5'].every((name) => one.message.data[name as 'thing4'].value.length<=20));
      assert.deepEqual((await admin.query(`SELECT purchase_id FROM owner_portal.reminder_item
        WHERE attempt_id IS NOT NULL ORDER BY purchase_id`)).rows,[{purchase_id:'boundary'},{purchase_id:'inside'}]);
      assert.equal((await ownerApi(scope,aliceToken)).body.quota,0);
      assert.equal((await runPurchaseReminders(pool,worker,schedule)).sent,0);

      // Browser acceptance renders the reminder state on the existing procurement form.
      const screenshots = process.env.CHUNMO_V21_SCREENSHOTS;
      if (screenshots) {
        const { chromium, expect } = await import('@playwright/test');
        const browser = await chromium.launch({ executablePath:'/usr/bin/chromium', args:['--no-sandbox'] });
        try {
          for (const width of [1440, 900]) {
            const page = await browser.newPage({ viewport:{width,height:850}, reducedMotion: width===900?'reduce':'no-preference' });
            await page.context().addCookies([{ name:'chunmo_session',value:adminToken,url:here+'/api' }]);
            await page.addInitScript(() => sessionStorage.setItem('chunmo-space','cloud'));
            await page.goto(here);
            await page.getByRole('button',{ name:'采购管理',exact:true }).click();
            await page.locator('[data-purchase-id="boundary"]').getByRole('button',{ name:'编辑采购' }).click();
            const status = page.locator('.owner-purchase-reminder-status');
            await expect(status).toContainText('已发送 1 人');
            await expect(status).toContainText('未授权 1 人');
            const box = (await status.boundingBox())!;
            assert.ok(box.x >= 0 && box.x+box.width<=width);
            await page.getByRole('dialog').filter({has:status}).screenshot({path:join(screenshots,`采购订阅提醒状态-${width}.png`)});
            await page.close();
          }
        } finally { await browser.close(); }
      }

      await admin.query('UPDATE owner_portal.project_grant SET revoked_at=now() WHERE workspace_id=$1 AND member_id=$2 AND project_id=$3',[workspace,alice,household2.id]);
      assert.equal((await ownerApi('/projects/'+household2.id+'/purchases',aliceToken)).status,404);
      await admin.query("UPDATE purchase SET payload=jsonb_set(payload,'{status}','\"已下单\"') WHERE workspace_id=$1 AND id='outside'",[workspace]);
      const later = purchase('late-added',household1.id,9);
      await admin.query('INSERT INTO purchase VALUES($1,$2,$3,NULL,$4)',[workspace,later.id,later.projectId,later]);
      await admin.query(`INSERT INTO owner_portal.purchase_collaboration(workspace_id,project_id,purchase_id,
        responsibility,published,title,description,specification,quantity,reference) VALUES($1,$2,$3,'owner',true,'新采购','','','','')`,
        [workspace,later.projectId,later.id]);
      assert.equal((await consent(aliceToken,'alice-2')).body.quota,1);
      assert.equal((await consent(bobToken,'bob-2')).body.quota,1);
      assert.equal((await runPurchaseReminders(pool,worker,schedule)).sent,0);
      const nextDay = new Date(schedule.getTime()+86400_000);
      const failure = await runPurchaseReminders(pool,{
        ...worker, sender: async (openid) => {
          if (openid === 'open-alice') throw Error('temporary network failure');
          return {state:'failed',reason:'wx_rejected'};
        },
      },nextDay);
      assert.equal(failure.failed,1);
      assert.equal(failure.unknown,1);
      assert.equal((await admin.query("SELECT * FROM owner_portal.reminder_attempt WHERE project_id=$1",[household2.id])).rowCount,0);
      assert.equal((await admin.query("SELECT * FROM owner_portal.reminder_item WHERE purchase_id='outside'")).rowCount,0);
      await admin.query("UPDATE owner_portal.reminder_attempt SET state='sending',reason='' WHERE state='unknown'");
      assert.equal((await runPurchaseReminders(pool,worker,nextDay,true)).sent,0);
      assert.equal((await admin.query("SELECT reason FROM owner_portal.reminder_attempt WHERE state='unknown'")).rows[0].reason,'restart_unknown');
      assert.equal(sent.length,1);
      // Grant scopes include the binding epoch, so explicit same-WeChat rebind cannot revive leftover grants.
      assert.equal((await consent(aliceToken,'alice-3')).body.quota,1);
      await admin.query("UPDATE owner_portal.member SET bound_at=bound_at+interval '1 day' WHERE id=$1",[alice]);
      assert.equal((await ownerApi(scope,aliceToken)).body.quota,0);

      const today = shanghaiReminderTime(new Date()).day;
      const instant = { ...purchase('instant-check', household1.id, 0), due: today };
      await admin.query('INSERT INTO purchase VALUES($1,$2,$3,NULL,$4)', [workspace,instant.id,instant.projectId,instant]);
      await admin.query(`INSERT INTO owner_portal.purchase_collaboration(workspace_id,project_id,purchase_id,
        responsibility,published,title,description,specification,quantity,reference) VALUES($1,$2,$3,'owner',true,'立即测试','','','','')`,
        [workspace,instant.projectId,instant.id]);
      const checkNow = (token: string, body: object = {}, referer = true) =>
        ownerApi(scope + '/test-run', token, body, referer);
      assert.equal((await ownerApi(scope,aliceToken)).body.testable,true);
      assert.equal((await checkNow(outsiderToken)).status,404);
      assert.equal((await checkNow(aliceToken, {}, false)).status,403);
      assert.equal((await checkNow(aliceToken, { memberId: bob })).status,400);
      assert.equal((await checkNow(aliceToken)).body.result.unauthorized,1);
      assert.equal((await consent(aliceToken,'alice-instant')).body.quota,1);
      assert.equal((await consent(bobToken,'bob-instant')).body.quota,1);
      const immediate = await checkNow(aliceToken);
      assert.equal(immediate.body.result.sent,1);
      assert.equal(immediate.body.quota,0);
      assert.equal((await ownerApi(scope,bobToken)).body.quota,1);
      assert.deepEqual((await admin.query('SELECT member_id FROM owner_portal.reminder_item WHERE purchase_id=$1 AND attempt_id IS NOT NULL', [instant.id])).rows,[{member_id:alice}]);
      const repeated = await checkNow(aliceToken);
      assert.equal(repeated.body.result.sent,0);
      assert.ok(repeated.body.result.alreadyAttempted >= 1);

      process.env.CHUNMO_OWNER_REMINDER_MODE='trial';
      let calls = 0;
      const trialServer = createApp({ unifiedLogin:false, ownerPortal:{ db:runtime, key:modes.key, wechat:{
        appId,
        async openId() { return 'open-alice'; },
        async verify() { throw Error('unused'); },
        async sendReminder(id, selectedTemplate, notice, trial) {
          assert.equal(id,'open-alice');
          assert.equal(selectedTemplate,template);
          assert.equal(trial,true);
          assert.match(notice.data.time10.value,/ 23:59$/);
          calls++;
          return { state:'failed', reason:'wx_no_authorization', wechatCode:43101 };
        },
      } } }).listen(0,'127.0.0.1');
      await once(trialServer,'listening');
      const trialOrigin = 'http://127.0.0.1:' + (trialServer.address() as {port: number}).port;
      try {
        assert.equal((await ownerApi(scope,aliceToken,undefined,true,trialOrigin)).body.mode,'trial');
        assert.equal((await ownerApi(scope+'/consent',aliceToken,{code:'trial-consent',templateId:template},true,trialOrigin)).body.quota,1);
        const refused = await ownerApi(scope+'/test-run',aliceToken,{},true,trialOrigin);
        assert.deepEqual(refused.body.result.wechatCodes,[43101]);
        assert.equal(refused.body.quota,0);
        await ownerApi(scope+'/test-run',aliceToken,{},true,trialOrigin);
        assert.equal(calls,1);
        await admin.query('UPDATE owner_portal.project_grant SET revoked_at=now() WHERE workspace_id=$1 AND member_id=$2',[workspace,alice]);
        assert.equal((await ownerApi(scope+'/test-run',aliceToken,{},true,trialOrigin)).status,403);
      } finally {
        await new Promise<void>((resolve) => trialServer.close(() => resolve()));
      }
    } finally {
      config.APP_ORIGIN=saved;
      delete process.env.CHUNMO_OWNER_REMINDER_MODE;
      delete process.env.CHUNMO_OWNER_REMINDER_TEST_MEMBERS;
      await new Promise<void>((resolve) => releaseServer.close(() => resolve()));
    }
  });

});
