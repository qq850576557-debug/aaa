export type NoticeOutcome =
  | { state: 'sent'; reason: '' }
  | {
      state: 'failed';
      reason: 'wx_no_authorization' | 'wx_rejected' | 'token_unavailable' | 'invalid_recipient';
      wechatCode?: number;
    }
  | { state: 'unknown'; reason: 'transport_unknown' };

export type ReminderMessage = {
  page: string;
  data: Record<'thing4' | 'thing2' | 'time10' | 'phrase12' | 'thing5', { value: string }>;
};

export function shanghaiReminderTime(now: Date) {
  const time = new Date(now.getTime() + 8 * 3600_000).toISOString();
  return { day: time.slice(0, 10), due: time.slice(11, 16) >= '09:00' };
}

function thing(value: string, max = 20) {
  const safe = value
    .normalize('NFC')
    .replace(/[^\p{Script=Han}a-z0-9（）()、：:，,\.·\- ]/giu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  let text = '';
  for (const character of safe) {
    if (text.length + character.length > max) break;
    text += character;
  }
  return text.trim();
}

export function reminderMessage(
  project: string,
  projectTitle: string,
  items: { due: string; title: string }[],
  day: string,
): ReminderMessage {
  const [nearest] = items;
  const days = Math.round((Date.parse(nearest.due) - Date.parse(day)) / 86400_000);
  const count = items.length;
  const suffix = count > 1 ? `等${count}项` : '';
  const [y, m, d] = nearest.due.split('-');
  return {
    page: 'owner-login/pages/purchases/index?reminderProject=' + encodeURIComponent(project),
    data: {
      thing4: { value: thing(projectTitle) || '住宅项目' },
      thing2: { value: (thing(nearest.title, 20 - suffix.length) || '采购事项') + suffix },
      time10: { value: `${y}年${m}月${d}日 23:59` },
      phrase12: { value: '待采购' },
      thing5: { value: thing(`共${count}项，最早${days === 0 ? '今天到期' : days + '天后到期'}`) },
    },
  };
}
