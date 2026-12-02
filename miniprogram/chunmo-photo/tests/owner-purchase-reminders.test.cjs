const assert = require('node:assert/strict');
const test = require('node:test');
const session = require('../owner-login/owner-session');
const store = require('../owner-login/fixture-store');

function capture(file) {
  const previous = global.Page;
  let definition;
  global.Page = (value) => {
    definition = value;
  };
  try {
    require(file);
  } finally {
    global.Page = previous;
  }
  return definition;
}
const reminder = capture('../owner-login/pages/home/reminders/index');
const purchases = capture('../owner-login/pages/purchases/index');
function page(definition, data = {}) {
  return {
    ...definition,
    data: { ...definition.data, ...data },
    setData(values) {
      Object.assign(this.data, values);
    },
  };
}

test('one gesture starts the native subscription and only acceptance registers one receipt', async (t) => {
  const oldWx = global.wx;
  t.after(() => {
    global.wx = oldWx;
  });
  const view = page(reminder, { templateId: 'real-template' });
  let result = 'reject';
  let failure;
  let opened = 0;
  let records = 0;
  t.mock.method(store, 'ownerIdentity', () => ({ id: 'alice' }));
  t.mock.method(session, 'recordReminder', async (code, template) => {
    assert.equal(code, 'new-wx-code');
    assert.equal(template, 'real-template');
    records++;
    return { quota: records };
  });
  global.wx = {
    requestSubscribeMessage(options) {
      assert.deepEqual(options.tmplIds, ['real-template']);
      opened++;
      if (failure) options.fail(failure);
      else options.success({ 'real-template': result });
    },
    login: async () => ({ code: 'new-wx-code' }),
  };
  const reject = view.subscribe();
  assert.equal(opened, 1);
  await reject;
  assert.match(view.data.feedback, /拒绝/);
  assert.equal(records, 0);
  failure = { errMsg: 'requestSubscribeMessage:fail cancel' };
  await view.subscribe();
  assert.match(view.data.feedback, /取消/);
  failure = { errMsg: 'requestSubscribeMessage:fail api unavailable' };
  await view.subscribe();
  assert.match(view.data.feedback, /失败/);
  assert.equal(records, 0);
  failure = null;
  result = 'accept';
  await view.subscribe();
  assert.equal(view.data.quota, 1);
  assert.equal(records, 1);
  view.data.mock = true;
  await view.subscribe();
  assert.equal(opened, 4);
  await view.simulate();
  assert.equal(records, 2);
});

test('a notification uses a fresh authenticated residence list before loading the requested home', async (t) => {
  const oldWx = global.wx;
  t.after(() => {
    global.wx = oldWx;
  });
  let targetRead;
  let redirected;
  let allowed = false;
  global.wx = {
    reLaunch({ url }) {
      redirected = url;
    },
  };
  t.mock.method(session, 'session', async () => ({
    owner: { id: 'alice' },
    purchasesEnabled: true,
    projects: [{ id: allowed ? 'target' : 'another-project' }],
  }));
  t.mock.method(store, 'beginVerified', () => {});
  t.mock.method(store, 'choose', (target) => {
    targetRead = target;
  });
  t.mock.method(store, 'refreshPurchases', async () => {});
  const view = page(purchases, { ready: true, reminderProject: 'target', rows: ['old-contents'] });
  view.renderSnapshot = () => {};
  await view.onShow();
  assert.deepEqual(view.data.rows, []);
  assert.match(view.data.error, /暂不可访问/);
  assert.equal(targetRead, undefined);
  allowed = true;
  await view.onShow();
  assert.equal(targetRead, 'target');
  assert.equal(redirected, undefined);
});
