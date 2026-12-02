const ownerSession = require('../../../owner-session');
const store = require('../../../fixture-store');
const { back } = require('../../../preview');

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
        error: status.enabled ? '' : '采购订阅提醒暂未开放',
      });
    } catch (error) {
      this.setData({ error: error.message, templateId: '' });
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
      // Invoke the native dialog in the tap call stack, before any request or await.
      const result = await new Promise((resolve, reject) =>
        wx.requestSubscribeMessage({
          tmplIds: [templateId],
          success: resolve,
          fail: reject,
        }),
      );
      if (result[templateId] === 'accept') await this.record(owner, templateId);
      else
        this.setData({
          feedback:
            result[templateId] === 'reject'
              ? '已拒绝本次订阅'
              : '微信暂未开放此模板的授权，请检查订阅设置',
        });
    } catch (error) {
      this.setData({
        feedback: /cancel/i.test(error.errMsg ?? '')
          ? '已取消本次订阅'
          : error.message || '授权请求失败，请稍后重试',
      });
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
    const { code } = await wx.login();
    if (!owner || owner !== store.ownerIdentity()?.id) throw Error('业主身份已变化，请重新进入');
    const result = await ownerSession.recordReminder(code, templateId);
    this.setData({
      quota: result.quota,
      feedback: this.data.mock ? '已登记一次模拟提醒' : '已登记一次采购提醒',
    });
  },
  back() {
    back();
  },
});
