# iPhone 3 分钟接入指南（PWA + iOS 快捷指令自动同步专注模式）

无需 App Store 审核、无需越狱，今天就能把 Jarvis 装到 iPhone 主屏幕，并让 iPhone 的「专注模式 / 驾驶 / 健身 / 睡眠」自动驱动 Jarvis 的防打扰门控。

## 第一步：将 Jarvis 安装为 iPhone 独立 App（PWA）

1. 在 Mac 或 VPS 上启动服务：`npm start`（默认监听 `8787` 端口）。
2. 确保 iPhone 与主机处于同一局域网（若需在户外 5G 使用，推荐使用 **Tailscale** 或 **Cloudflare Tunnel** 映射 HTTPS 域名，并在 `.env` 设置 `JARVIS_API_TOKEN`）。
3. 用 iPhone **Safari** 打开终端打印的 `http://<LAN_IP>:8787`（或你的 HTTPS 域名）。
4. 点击底部 **分享按钮 → 添加到主屏幕**，桌面即出现全屏沉浸式 **Jarvis** 图标。

## 第二步：配置 iOS 快捷指令自动化（自动上报设备状态）

打开 iPhone 自带的 **「快捷指令（Shortcuts）」→ 自动化 → 新建个人自动化**：

- **场景 A（开启驾驶 / 健身 / 睡眠 / 工作专注模式时）**：
  - 触发条件：例如 `开启「驾驶」专注模式` 或 `开始体能训练`
  - 动作：**获取 URL 内容（Get Contents of URL）**
    - URL：`http://<你的主机地址>:8787/api/context`
    - 方法：`POST`
    - 请求头：`Content-Type: application/json`（如配了密码加 `Authorization: Bearer <TOKEN>`）
    - 请求体（JSON）：
      ```json
      {
        "mode": "driving",
        "isFocusModeOn": true,
        "source": "ios_shortcut"
      }
      ```
  - 可用 `mode` 值：`idle` / `deep_focus` / `workout` / `driving` / `dating` / `meeting` / `commuting` / `sleeping`。
- **场景 B（关闭专注模式时）**：发送 `"mode": "idle", "isFocusModeOn": false`，Jarvis 会自动解除拦截并展示此前延后的高价值汇总。
- **场景 C（起床 / 完成体能训练时自动同步生活体征 → 过劳保护）**：
  - 触发条件：`唤醒闹钟停止` 或 `结束体能训练`
  - 动作：先从 Apple Health 读取昨晚「睡眠分析」时长，再调用 `POST http://<你的主机地址>:8787/api/telemetry`：
    ```json
    {
      "sleepHours": 5.5,
      "workoutDone": true,
      "presenceMinutes": 45
    }
    ```
  - 当睡眠低于 `6.0` 小时或当日工作负荷过高时，Jarvis 会自动激活 **过劳保护熔断（Burnout Brake）**，冻结非 P0 工作催促并优先保护休息节奏。

## 第三步：原生 Swift 扩展（给后续独立 iOS App 使用）

本目录同时提供可直接编译的 Swift 6 Package（`JarvisBridge`），可在 Xcode 项目中直接引入 `JarvisContextClient`（含 `syncContext`、`syncLifeTelemetry` 与 `fetchHealthStatus`），结合 iOS `AppIntents` / `FocusFilter` / `HealthKit` 实现系统级无感同步。
