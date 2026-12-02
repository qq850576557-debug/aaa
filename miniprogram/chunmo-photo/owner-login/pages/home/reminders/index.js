const ownerSession = require('../../../owner-session');
const store = require('../../../fixture-store');
const { back } = require('../../../preview');
const subscription = require('../../../reminder-subscription');

Page({
  data: {
    ready: false,
    statusTop: 24,
    loading: true,
    error: '',
    feedback: '',
    busy: false,
    templateId: '',
    subscribed: false,
    sheetOpen: false,
    mock: false,
    testable: false,
  },
  onLoad() {
    store.open(this);
  },
  onShow() {
    if (!this.data.ready || this.data.busy || this.reading) return;
    return this.reload();
  },
  async reload() {
    this.reading = true;
    this.setData({ loading: true, error: '' });
    const owner = store.ownerIdentity()?.id;
    try {
      const status = await ownerSession.reminderStatus();
      if (owner !== store.ownerIdentity()?.id) return;
      this.setData({
        templateId: status.enabled ? status.templateId : '',
        subscribed: status.enabled && status.quota > 0,
        mock: status.enabled && status.mode === 'mock',
        testable: status.enabled && status.testable === true,
        sheetOpen: this.data.sheetOpen && status.enabled && !(status.quota > 0),
        error: status.enabled ? '' : '采购提醒暂未开放',
      });
    } catch (error) {
      this.setData({ error: error.message, templateId: '', sheetOpen: false });
    } finally {
      this.reading = false;
      this.setData({ loading: false });
    }
  },
  openReminder() {
    if (this.data.templateId && !this.data.subscribed && !this.data.busy)
      this.setData({ sheetOpen: true, feedback: '' });
  },
  declineReminder() {
    if (!this.data.busy) this.setData({ sheetOpen: false });
  },
  holdReminderSheet() {},
  async allowReminder() {
    const { templateId, subscribed, busy, sheetOpen, mock, testable } = this.data;
    const owner = store.ownerIdentity()?.id;
    if (!owner || !sheetOpen || !templateId || subscribed || busy) return;
    this.setData({ busy: true, feedback: '' });
    try {
      const grant = await subscription.subscribe(owner, { templateId, mock, testable });
      if (owner !== store.ownerIdentity()?.id) return;
      this.setData({ sheetOpen: false, subscribed: grant?.quota > 0 });
      subscription.announce(grant);
    } catch (error) {
      if (owner === store.ownerIdentity()?.id)
        this.setData({ feedback: error.message || '授权失败，请稍后重试' });
    } finally {
      this.setData({ busy: false });
    }
  },
  back() {
    back();
  },
});
