const ownerSession = require('../../../owner-session');
const store = require('../../../fixture-store');
const { back } = require('../../../preview');

function testFeedback(result, mock) {
  const lines = [];
  if (result.sent) lines.push(mock
    ? `模拟发送成功 ${result.sent} 条，可在电脑端查看记录。`
    : `微信已受理 ${result.sent} 条，请查看微信「服务通知」。`);
  if (result.unauthorized) lines.push('没有可用授权，请先订阅一次。');
  if (result.unknown) lines.push('发送结果待核对，请先查看微信服务通知。');
  if (result.failed) {
    const reasons = result.reasons || [];
    const codes = result.wechatCodes || [];
    if (reasons.includes('token_unavailable')) lines.push('服务端暂未取得微信凭证。');
    if (reasons.includes('invalid_recipient')) lines.push('无法验证已保存的微信接收身份。');
    if (codes.includes(43101)) lines.push('微信未认可本次授权，请检查小程序的订阅设置。');
    if (codes.includes(40037)) lines.push('请核对体验版 AppID 的订阅模板。');
    if (codes.includes(41030)) lines.push('请核对体验版中的采购列表路径。');
    if (codes.includes(47003)) lines.push('微信拒绝了模板字段内容。');
    lines.push(codes.length ? `发送失败，微信错误码 ${codes.join('、')}。` : '发送失败。');
  }
  if (result.blocked) lines.push('系统正在扫描，可稍后点「立即检查」。');
  if (result.alreadyAttempted) lines.push('符合条件的事项已有发送记录，请另建一条测试。');
  return lines.join(' ') || '没有符合条件的事项。请确认业主可见、状态为待采购，且截止日期在今天到未来 15 天内。';
}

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
    if (this.data.testable) await this.checkNow(owner);
  },
  async checkNow(owner) {
    if (!owner || owner !== store.ownerIdentity()?.id) return;
    this.setData({ feedback: '正在检查采购事项…' });
    try {
      const { quota, result } = await ownerSession.testReminder();
      if (owner === store.ownerIdentity()?.id)
        this.setData({ quota, feedback: testFeedback(result, this.data.mock) });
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
