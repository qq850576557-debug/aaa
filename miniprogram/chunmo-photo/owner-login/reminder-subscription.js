const config = require('./owner-live-config');
const ownerSession = require('./owner-session');
const store = require('./fixture-store');

const shownGuides = new Set();
const guideKey = (owner) => `chunmo.owner.reminder-guide.v1.${config.deployment || 'preview'}.${owner}`;

function guideSeen(owner) {
  const key = guideKey(owner);
  if (shownGuides.has(key)) return true;
  try {
    return wx.getStorageSync(key) === true;
  } catch {
    return false;
  }
}

function markGuideSeen(owner) {
  const key = guideKey(owner);
  shownGuides.add(key);
  try {
    wx.setStorageSync(key, true);
  } catch {
    // A storage failure should not block the home page.
  }
}

function requestConsent(templateId) {
  // Start the system dialog in the original tap handler, before any await.
  return new Promise((resolve, reject) => {
    wx.requestSubscribeMessage({ tmplIds: [templateId], success: resolve, fail: reject });
  }).then((result) => {
    if (result[templateId] === 'accept') return;
    throw Error(result[templateId] === 'reject'
      ? '已拒绝本次订阅'
      : '微信暂未开放此模板的授权，请检查订阅设置');
  }, (error) => {
    throw Error(/cancel/i.test(error?.errMsg ?? '')
      ? '已取消本次订阅'
      : '授权请求失败，请稍后重试');
  });
}

async function record(owner, templateId) {
  const { code } = await wx.login();
  if (!owner || owner !== store.ownerIdentity()?.id) throw Error('业主身份已变化，请重新进入');
  return ownerSession.recordReminder(code, templateId);
}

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

module.exports = { guideSeen, markGuideSeen, requestConsent, record, testFeedback };
