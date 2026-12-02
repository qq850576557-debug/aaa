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
const home = capture('../owner-login/pages/home/index');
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

test('isolated consent immediately checks and reports the result without registering a second grant', async (t) => {
  const oldWx = global.wx;
  t.after(() => { global.wx = oldWx; });
  global.wx = { login: async () => ({ code: 'test-code' }) };
  t.mock.method(store, 'ownerIdentity', () => ({ id: 'alice' }));
  const record = t.mock.method(session, 'recordReminder', async () => ({ quota: 1 }));
  let result = { sent: 1 };
  const scan = t.mock.method(session, 'testReminder', async () => ({ quota: 0, result }));
  const view = page(reminder, { templateId: 'test-template', testable: true, mock: true });
  await view.simulate();
  assert.match(view.data.feedback, /模拟发送成功 1 条/);
  assert.equal(view.data.quota, 0);
  assert.equal(record.mock.callCount(), 1);
  assert.equal(scan.mock.callCount(), 1);
  view.data.mock = false;
  result = { failed: 1, wechatCodes: [43101] };
  await view.testReminder();
  assert.match(view.data.feedback, /未认可本次授权.*43101/);
  result = { alreadyAttempted: 2 };
  await view.testReminder();
  assert.match(view.data.feedback, /已有发送记录/);
  result = {};
  await view.testReminder();
  assert.match(view.data.feedback, /没有符合条件/);
  result = { sent: 1 };
  await view.testReminder();
  assert.match(view.data.feedback, /微信已受理/);
  assert.equal(record.mock.callCount(), 1);
});

test('verified home offers the guide once per account and leaves authorization to the owner', async (t) => {
  const oldWx = global.wx;
  t.after(() => { global.wx = oldWx; });
  const storage = new Map();
  let owner = 'guide-skip';
  let enabled = true;
  let quota = 0;
  let reads = 0;
  global.wx = {
    getStorageSync: (key) => storage.get(key),
    setStorageSync: (key, value) => storage.set(key, value),
    requestSubscribeMessage: () => assert.fail('opening or dismissing a guide must not start WeChat consent'),
  };
  t.mock.method(store, 'ownerIdentity', () => ({ id: owner }));
  t.mock.method(store, 'remindersEnabled', () => enabled);
  t.mock.method(session, 'reminderStatus', async () => {
    reads++;
    return { enabled, quota, templateId: 'test-template', mode: 'trial' };
  });
  const open = () => Object.assign(page(home, { ready: true }), { refresh() {} });
  const first = open();
  await first.onShow();
  assert.equal(first.data.reminderGuide.templateId, 'test-template');
  assert.ok([...storage.keys()].some((key) => key.endsWith('.guide-skip')));
  first.dismissReminderGuide();
  assert.equal(first.data.reminderGuide, null);
  await first.onShow();
  const repeat = open();
  await repeat.onShow();
  assert.equal(repeat.data.reminderGuide, null);
  assert.equal(reads, 1);
  owner = 'guide-other-owner';
  await repeat.onShow();
  assert.equal(repeat.data.reminderGuide.templateId, 'test-template');

  owner = 'guide-with-quota';
  quota = 1;
  const subscribed = open();
  await subscribed.onShow();
  assert.equal(subscribed.data.reminderGuide, null);
  quota = 0;
  await subscribed.onShow();
  assert.equal(subscribed.data.reminderGuide, null);

  owner = 'guide-disabled';
  enabled = false;
  await open().onShow();
  assert.equal(reads, 3);
});

test('home confirmation invokes WeChat in the tap stack and registers only acceptance', async (t) => {
  const oldWx = global.wx;
  t.after(() => { global.wx = oldWx; });
  let owner = 'guide-tap';
  let opened = 0;
  let callbacks;
  t.mock.method(store, 'ownerIdentity', () => ({ id: owner }));
  t.mock.method(store, 'remindersEnabled', () => true);
  const record = t.mock.method(session, 'recordReminder', async (code, template) => {
    assert.equal(code, 'fresh-code');
    assert.equal(template, 'test-template');
    return { quota: 1 };
  });
  const scan = t.mock.method(session, 'testReminder', async () => ({ quota: 0, result: { sent: 1 } }));
  global.wx = {
    requestSubscribeMessage(options) {
      opened++;
      callbacks = options;
    },
    login: async () => ({ code: 'fresh-code' }),
  };
  const view = page(home, { reminderGuide: { templateId: 'test-template', testable: true } });
  view.reminderGuideOwner = owner;
  const declined = view.enableReminderGuide();
  assert.equal(opened, 1);
  await view.enableReminderGuide();
  assert.equal(opened, 1);
  callbacks.success({ 'test-template': 'reject' });
  await declined;
  assert.match(view.data.reminderGuideFeedback, /已拒绝/);
  assert.equal(record.mock.callCount(), 0);
  const accepted = view.enableReminderGuide();
  assert.equal(opened, 2);
  callbacks.success({ 'test-template': 'accept' });
  await accepted;
  assert.equal(record.mock.callCount(), 1);
  assert.equal(scan.mock.callCount(), 1);
  assert.equal(view.data.reminderGuideDone, true);
  assert.match(view.data.reminderGuideFeedback, /微信已受理/);
  view.dismissReminderGuide();
  assert.equal(view.data.reminderGuide, null);

  view.data.reminderGuide = { templateId: 'test-template' };
  view.data.reminderGuideDone = false;
  const pending = view.enableReminderGuide();
  owner = 'different-owner';
  callbacks.success({ 'test-template': 'accept' });
  await pending;
  assert.equal(record.mock.callCount(), 1);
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
