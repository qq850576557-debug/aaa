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
    quota: 0,
    mock: false,
    testable: false,
  },
  onLoad() {
    if (!store.open(this)) return;
    return this.reload();
  },
  async reload() {
    this.setData({ loading: true, error: '' });
    try {
      const status = await ownerSession.reminderStatus();
      this.setData({
        templateId: status.enabled ? status.templateId : '',
        quota: status.quota ?? 0,
        mock: status.enabled && status.mode === 'mock',
        testable: status.enabled && status.testable === true,
        error: status.enabled ? '' : '采购订阅提醒暂未开放',
      });
    } catch (error) {
      this.setData({ error: error.message, templateId: '', testable: false });
    } finally {
      this.setData({ loading: false });
    }
  },
  async subscribe() {
    const templateId = this.data.templateId;
    if (!templateId || this.data.busy || this.data.mock) return;
    const owner = store.ownerIdentity()?.id;
    this.setData({ busy: true, feedback: '' });
    try {
      await subscription.requestConsent(templateId);
      await this.record(owner, templateId);
    } catch (error) {
      this.setData({ feedback: error.message || '授权请求失败，请稍后重试' });
    } finally {
      this.setData({ busy: false });
    }
  },
  async simulate() {
    if (!this.data.mock || !this.data.templateId || this.data.busy) return;
    this.setData({ busy: true, feedback: '' });
    try {
      await this.record(store.ownerIdentity()?.id, this.data.templateId);
    } catch (error) {
      this.setData({ feedback: error.message || '模拟授权失败' });
    } finally {
      this.setData({ busy: false });
    }
  },
  async record(owner, templateId) {
    const result = await subscription.record(owner, templateId);
    this.setData({
      quota: result.quota,
      feedback: this.data.mock ? '已登记一次模拟提醒' : '已登记一次采购提醒',
    });
    if (this.data.testable) await this.checkNow(owner);
  },
  async checkNow(owner) {
    if (!owner || owner !== store.ownerIdentity()?.id) return;
    this.setData({ feedback: '正在检查采购事项…' });
    try {
      const { quota, result } = await ownerSession.testReminder();
      if (owner === store.ownerIdentity()?.id)
        this.setData({ quota, feedback: subscription.testFeedback(result, this.data.mock) });
    } catch (error) {
      if (owner === store.ownerIdentity()?.id)
        this.setData({ feedback: `测试检查未完成。${error.message || '请稍后再试。'}` });
    }
  },
  async testReminder() {
    if (!this.data.testable || this.data.busy) return;
    this.setData({ busy: true });
    try {
      await this.checkNow(store.ownerIdentity()?.id);
    } finally {
      this.setData({ busy: false });
    }
  },
  back() {
    back();
  },
});
