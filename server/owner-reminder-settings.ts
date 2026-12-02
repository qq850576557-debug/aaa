export const purchaseReminderTemplate = '6IFNFQ3sl4wRDzjKdxbVMaeURsK_GnJAhO_9nTTI-aQ';
export type ReminderMode = 'mock' | 'trial' | 'live';
export type ReminderSettings = {
  mode: ReminderMode;
  template: string;
  testMembers: string[] | null;
};

export function reminderSettings(env = process.env): ReminderSettings | undefined {
  if (env.CHUNMO_OWNER_PORTAL_ENABLED !== '1' || env.CHUNMO_OWNER_PURCHASE_ENABLED !== '1') return;
  const mode = env.CHUNMO_OWNER_REMINDER_MODE;
  if (env.APP_ENV === 'production' && mode === 'live')
    return { mode, template: purchaseReminderTemplate, testMembers: null };
  if (env.APP_ENV !== 'test' || (mode !== 'mock' && mode !== 'trial')) return;
  const ids = [
    ...new Set((env.CHUNMO_OWNER_REMINDER_TEST_MEMBERS ?? '').split(',').filter(Boolean)),
  ];
  if (!ids.length || ids.some((id) => !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id)))
    return;
  return { mode, template: purchaseReminderTemplate, testMembers: ids };
}
