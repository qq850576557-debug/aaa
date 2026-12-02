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
    if (result[templateId] === 'accept') return true;
    if (result[templateId] === 'reject') return false;
    throw Error('请检查微信的订阅设置');
  }, (error) => {
    if (/cancel/i.test(error?.errMsg ?? '')) return false;
    throw Error('授权失败，请稍后重试');
  });
}

async function subscribe(owner, { templateId, mock, testable }) {
  const current = () => owner && owner === store.ownerIdentity()?.id;
  if (!mock && !(await requestConsent(templateId))) return null;
  if (!current()) throw Error('业主身份已变化，请重新进入');
  const { code } = await wx.login();
  if (!current()) throw Error('业主身份已变化，请重新进入');
  const grant = await ownerSession.recordReminder(code, templateId);
  if (testable && current()) {
    try {
      const { quota, result } = await ownerSession.testReminder();
      return { quota, delivered: !mock && result.sent > 0 };
    } catch {
      // The one-time consent was saved even when the isolated check could not finish.
    }
  }
  return { quota: grant.quota, delivered: false };
}

function announce(grant) {
  if (grant?.delivered || grant?.quota > 0)
    wx.showToast({ title: grant.delivered ? '提醒已发送' : '已订阅', icon: 'none' });
}

module.exports = { guideSeen, markGuideSeen, subscribe, announce };
