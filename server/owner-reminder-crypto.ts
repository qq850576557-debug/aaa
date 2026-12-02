import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto';

type Sealed = { iv: string; tag: string; body: string };
const keyFor = (key: string) =>
  createHmac('sha256', Buffer.from(key, 'hex'))
    .update('owner-purchase-reminder-sealing-v1')
    .digest();
const scope = (app: string, template: string, mode: string, member: string, claim: string) =>
  Buffer.from(JSON.stringify([app, template, mode, member, claim]));

export function sealReminderRecipient(
  key: string,
  app: string,
  template: string,
  mode: string,
  member: string,
  claim: string,
  openId: string,
): Sealed {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', keyFor(key), iv);
  cipher.setAAD(scope(app, template, mode, member, claim));
  return {
    iv: iv.toString('hex'),
    body: Buffer.concat([cipher.update(openId, 'utf8'), cipher.final()]).toString('hex'),
    tag: cipher.getAuthTag().toString('hex'),
  };
}

export function openReminderRecipient(
  key: string,
  app: string,
  template: string,
  mode: string,
  member: string,
  claim: string,
  value: Sealed,
) {
  const cipher = createDecipheriv('aes-256-gcm', keyFor(key), Buffer.from(value.iv, 'hex'));
  cipher.setAAD(scope(app, template, mode, member, claim));
  cipher.setAuthTag(Buffer.from(value.tag, 'hex'));
  const openId = Buffer.concat([
    cipher.update(Buffer.from(value.body, 'hex')),
    cipher.final(),
  ]).toString();
  if (!/^[\w-]{1,128}$/.test(openId)) throw Error('无效微信身份');
  return openId;
}
