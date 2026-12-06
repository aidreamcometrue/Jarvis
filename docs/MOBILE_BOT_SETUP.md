# 手机端聊天软件接入指南（Telegram Bot / 独立飞书 Bot · 2 分钟搞定）

不想在手机上多开网页？把 Jarvis 直接装进 **Telegram** 或 **独立个人飞书 Bot** 里，像给朋友发消息一样随手发文字/语音，同时接收带「有帮助 / 少推此类 / 静音该类」按钮的主动轻触达卡片。

---

## 方案 1：Telegram Bot（最省事，零公网 IP、零域名、5G 随时直连！）

采用 **Outbound Long Polling（主动长轮询）**：不需要买服务器、不需要备案域名、不需要内网穿透，只要 Mac（或任意云主机）开着 `npm start`，你在外面用 iPhone 5G 随时发消息秒回。

### 3 步开启（耗时约 90 秒）
1. 在 Telegram 搜索 **`@BotFather`**，发送 `/newbot`，按提示起名拿到一串 `TELEGRAM_BOT_TOKEN`。
2. 在 `/Users/bytedance/Jarvis/.env` 填入：
   ```env
   TELEGRAM_BOT_TOKEN=你的_bot_token
   ```
3. 重启 `npm start`，在 Telegram 里找到你的 Bot 发一句 `/start`：
   - Bot 会自动回复你的 `chat_id`；
   - 把这串数字填回 `.env` 的 `TELEGRAM_ALLOWED_CHAT_IDS=<你的chat_id>` 与 `TELEGRAM_DEFAULT_CHAT_ID=<你的chat_id>` 后重启，即完成**仅本人可用的 Fail-Closed 白名单锁定**。

---

## 方案 2：独立个人飞书 Bot（隔离工作群，仅私聊响应）

> **安全边界**：适配器强制开启 `chat_type === "p2p"` 隔离——即使误拉进任何群聊也绝不回复，且仅放行 `FEISHU_ALLOWED_OPEN_IDS` 白名单内的本人私聊；主动提醒严格经过防打扰门控，绝不定时轰炸。

### 3 步开启
1. 在飞书开放平台创建一个**仅自己可见的个人测试自建应用**，开启机器人能力与 `im.message.receive_v1` 事件订阅。
2. 在 `.env` 填入：
   ```env
   FEISHU_APP_ID=cli_xxx
   FEISHU_APP_SECRET=xxx
   FEISHU_VERIFICATION_TOKEN=xxx
   FEISHU_ALLOWED_OPEN_IDS=ou_你的个人open_id
   FEISHU_DEFAULT_OPEN_ID=ou_你的个人open_id
   ```
3. 将事件订阅与交互卡片回调地址指向 `https://<你的公网域名>/api/webhooks/feishu`（支持通过 `url_verification` 自动校验）。

---

## 手机聊天内可用的全部快捷指令（Telegram & 飞书通用）

- `/mode idle|focus|workout|driving|dating|sleep` — 1 秒切换设备防打扰场景
- `/status` — 查看当前模式、今日打扰预算占用与各类别负反馈惩罚分
- `/diary` — 立即生成并阅读今日 Persona 日记
- `/profile` — 查看按指数衰减排序的用户画像
- `/bench` — 手机上实跑 24 场景 Silence Benchmark 看 FPIR 误打扰率
- `/test_push` — 触发一次真实防打扰评估（若放行，立刻下发带 **有帮助 / 少推此类 / 静音该类** 按钮的交互卡片，点完即时更新权重）
- 直接发自然语言（如「我去健身了」「记住：别推新闻」「帮我直接支付订单」）— 自动经由 Single Front-Door Persona 后台静默路由。
