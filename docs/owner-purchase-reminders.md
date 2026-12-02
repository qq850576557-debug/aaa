# 业主采购订阅消息验收

隔离站使用现有 `owner-test.chmsj.cn`、独立测试数据库和同一台阿里云服务器。应用默认关闭订阅推送。正式环境只有经批准配置 `CHUNMO_OWNER_REMINDER_MODE=live` 且应用 024 后才启用。本阶段仅在隔离站应用 024，保持正式环境原状。

## 隔离验证

- 先使用发布命令的 `--reminders` 模式。只把自愿联调、已获测试住宅授权的测试业主 UUID 填入名单。测试包可在 `https://owner-test.chmsj.cn/chunmo-owner-test.zip` 下载。用隔离站实际 AppID 导入，保持域名校验。
- 可在 Workbench root 终端执行 `python3 -B deploy/owner-test/smoke.py --remember-reminders UUID` 保存测试业主和负责人密码。该命令验证隔离站登录后写入 `/etc/chunmo-owner-test/reminder-login.json`，文件权限为 `0600`。密码通过终端隐藏输入。后续调用 `upgrade-purchases.sh --reminders 完整GitSHA` 会自动读取并在构建前校验凭证。测试名单或密码有变更时，重新执行同一配置命令。
- 在测试住宅发布两个最迟采购日期距今天 0–15 天的待采购事项。以测试业主打开「个人中心 → 采购提醒」，点击「模拟一次授权」。同一住宅的符合条件事项应只消耗一次额度，不调用微信发送接口。
- 测试负责人在已登录测试网页的浏览器控制台运行以下命令立即扫描。页面域名、角色和测试名单都要满足。重复执行仍遵守已有去重记录。

```js
const s = await fetch('/api/auth/session').then((r) => r.json());
const r = await fetch('/api/owner-purchase-reminders/test-run', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': s.csrf },
  body: '{}',
});
console.log(r.status, await r.json());
```

- 检查电脑端「采购管理 → 编辑采购」的提醒状态。待发送、未授权、已发送、失败按业主计数。失败包含发送结果需核对的情况。无授权时微信不收到消息，小程序仍可查看原采购列表。逾期事项继续走小程序内的提醒。
- 隔离站在北京时间 09:00 起检查当天计划。当天重启可补跑，跨日会按当日窗口判断。开始外部发送前写入去重记录，服务重启或结果不明确时保留记录供复核。去重粒度为业主、住宅和采购事项。
- 如要回退隔离网页和 API，使用提取的 `upgrade-purchases.sh --rollback`。024 为增量迁移，回退保留测试库和备份。

## 微信真机

1. 模拟验收通过后，在同一个 Workbench 更新命令中把 `--reminders` 改为 `--reminders-trial`，只填获准接收真实消息的测试业主 UUID。检查测试 AppID 已配置给定模板，体验版包含采购列表路由，手机微信账号位于体验名单。
2. 导入测试包，生成体验版并扫码。测试业主分别操作取消、拒绝和同意。前两种的额度不增加。同意一次只增加一次。若微信设置为记住选择，再主动点一次仍由微信返回结果。
3. 准备一个新的待采购事项，按上面的隔离命令触发。查看真实微信服务通知中的住宅、数量和最近截止日期，点击后应打开对应住宅采购列表。
4. 在相同事项上再次扫描，应只有首次通知。以第二个未授权业主测试，或撤销对应住宅授权后点击原通知，应看不到该住宅采购。把新事项设为已下单、已到货、隐藏或取消后再扫描，应无对应通知。
5. 完成后用 `--reminders` 切回模拟模式。正式应用和生产数据独立。
