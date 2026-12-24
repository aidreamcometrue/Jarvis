# Jarvis · Mobile-First Low-Disturbance Personal Agent

[![Jarvis CI](https://github.com/aidreamcometrue/Jarvis/actions/workflows/ci.yml/badge.svg)](https://github.com/aidreamcometrue/Jarvis/actions/workflows/ci.yml)

> **Single Front-Door Persona · Gemini 4 Interactions/Decisions API · Dual-Domain Life×Work Balance · AdTech-Inspired Anti-Disturbance · Daily Persona Diary · iPhone PWA + Telegram/Feishu Bot**

Jarvis 是一个面向手机端日常使用的个人智能体框架。它不追求堆砌花哨的多角色群聊或无休止的推送提醒，而是聚焦 2026–2027 年 Personal Agent 最难的三个生产问题：**减少用户打扰（Anti-Disturbance）**、**可审计的记忆衰减与日记反思（Persona Diary）**，以及**单一前台人格隐藏后台多 Worker 复杂度（Single Front-Door Persona）**。

---

## 一、调研 2026 主流开源 PA 后的架构取舍（取其精华，去其糟粕）

| 2026 代表开源项目 | 我们吸收的精华 | 我们果断舍弃的糟粕 |
| :--- | :--- | :--- |
| **OpenClaw** | 多通道统一入站模型（PWA / iOS Shortcuts / Webhook） | 臃肿的单体代码库与过宽默认宿主机执行权限 |
| **NanoClaw** | 极简可审计内核、SQLite 单向事件邮箱、Fail-Closed 门禁 | 每次只读查询都起重量级容器的高延迟开销 |
| **Hermes Agent** | 人类可读的 Markdown 记忆镜像（`user.md`、`diary/*.md`） | 缺乏移动端交互体感与主动触达误打扰评测 |
| **Zep/Graphiti + Scallopbot** | 双时间轴非破坏性事实版本化（`valid_until`）+ 睡眠期日记压缩 | 重型图数据库运维门槛与高昂后台写入 Token 成本 |
| **ProAgentBench / PROEVENT** | 「沉默即基准」两阶段架构：Stage 1 决策何时打扰解耦于 Stage 2 生成内容 | 只测回复流畅度、不测误打扰率（FPIR）的片面评测 |

---

## 二、四大核心差异化能力

1. **Single Front-Door Persona（单一主对话人格 + 隐形后台 Worker）**
   - 真实使用多 Agent 几天后，用户很快会产生管理疲劳，只想和一个安静可靠的数字人对话。
   - Jarvis 对外保持单一对话入口，后台按意图静默路由给 `FocusGuard`、`MemoryCurator`、`BriefingSynth`、`TaskPlanner`（涉及支付/发信/删除等外部写操作强制触发 Fail-Closed 人工审批）。
2. **商业化效用模型改造的防打扰引擎 + 50 场景 Silence Benchmark**
   - 将商业化广告中的**预期价值 × 负反馈折损**建模迁移至个人主动触达：
     ```text
     NetUtility = P(helpful) * (0.55 * Value + 0.45 * Urgency)
                - ContextLoad(iOS Focus / Driving / Workout / Dating / Sleeping)
                - Fatigue(SentToday / DailyBudget, RecentDismissals24h)
                - CategoryPenalty(Online Negative Feedback)
                - QuietHourPenalty
     ```
   - 手机端对每条主动卡片点 **「有帮助 / 少推此类 / 静音该类」**，实时写回 SQLite Trace 并动态提高该类惩罚权重。
   - 内置 `npm run bench` 50 场景离线对抗评测（驾驶/健身/约会/深夜/预算耗尽/永久静音锁回归/连续拒收退避/紧急航班穿透等），量化 **误打扰率（FPIR）**、**沉默准确率**、**高价值命中率** 与 **P95 延迟**。
3. **Persona 每日日记 + 双时间轴指数衰减画像**
   - 一键（或每晚）把当日互动、替你拦下的打扰和负反馈压缩成一篇可读、可审阅的 **Persona 日记**（`data/memory/diary/YYYY-MM-DD.md`）。
   - 用户画像事实采用 `valid_from / valid_until` 非破坏性版本记录 + 指数半衰期衰减，并实时镜像到 `data/memory/user.md`，100% 透明可删改。
4. **今日即可在手机端使用（iPhone PWA + Telegram/飞书 Bot + Swift 6 Bridge）**
   - **最简手机聊天入口（V0.2 新增）**：内置 **Telegram Long-Polling Bot**（无需公网 IP/域名，手机 5G 随时聊）与 **独立个人飞书 Bot Webhook**（强制 P2P 私聊隔离），支持 `/mode`、`/diary`、`/bench`、`/test_push` 快捷指令及主动卡片内联反馈按钮，配置见 [docs/MOBILE_BOT_SETUP.md](./docs/MOBILE_BOT_SETUP.md)。
   - **Mobile-First PWA**：零外部 npm 依赖，基于 Node 22 原生 TypeScript + `node:sqlite`，Safari「添加到主屏幕」即类原生暗调体验，支持语音输入。
   - **Swift 6 iOS Bridge**：`ios/JarvisBridge/` 提供可编译的 Swift 6 Package 与 3 分钟 iPhone 快捷指令自动化同步指南。

---

## 三、3 分钟快速启动与手机端体验

> 环境要求：Node.js `>= 22.12.0`（零 `npm install` 依赖，开箱即跑）。

```bash
# 1. 启动服务（不配任何 API Key 也可在离线模式完整体验全部防打扰、日记与评测功能）
npm start

# 2. 运行 50 场景防打扰 Silence Benchmark 与阈值 Pareto 灵敏度扫描
npm run bench
npm run sweep

# 3. 运行 38 项 Runtime Conformance 铁律、一键环境体检与全量测试
npm run audit
npm run doctor
npm run conformance
npm test

# 4. 一键导出 V2.1 系统健康报告、历史基线回归对比与脱敏 SHA-256 备份 / 恢复
npm run report
npm run diff
npm run backup
npm run restore -- data/backups/jarvis-backup-YYYY-MM-DD.json
```

启动后终端会打印本机局域网地址（如 `http://192.168.x.x:8787`），用 **iPhone Safari** 打开 → 点击分享 → **「添加到主屏幕」** 即可使用。若需接入云端大模型，复制 `.env.example` 为 `.env` 填入 `OPENAI_API_KEY`（兼容 DeepSeek / OpenRouter / Ollama）或 `ANTHROPIC_API_KEY`。

iPhone 专注模式自动上报配置详见：[ios/JarvisBridge/SHORTCUTS_SETUP.md](./ios/JarvisBridge/SHORTCUTS_SETUP.md)。

---

## 四、目录结构与每日开发日志

- `src/memory/subtractionCurator.ts` — 减法整理器（V0.8 独家特性：扫描过期记忆、僵尸待办与高频静音规则，强保护红线边界，一键可逆归档防臃肿）
- `src/herder/` — **V2.0–V2.1 个人主管看板（Herder）、三权分立审批管道与安全只读执行器**（融合 AgentHerd 信任阶梯 `observe → assist → auto`、硬护栏永不绕过、一键 Undo、全双工实时插话、`execFile` 零 Shell 注入白名单执行器、0 Token Watchdog 巡检与密钥脱敏 `«redacted»`）
- `src/runtime/doctor.ts` — 一键 6 项环境与运行态自检（V1.7：`npm run doctor` / `GET /api/doctor` / `/doctor`，核验 Node 22、SQLite、目录、模型兜底、安全姿态与零误打扰门禁）
- `src/eval/diffReport.ts` — 评测基线快照回归对比器（V1.6：`npm run diff` / `GET /api/report/diff` / `/diff`，自动检出 FPIR 上升、铁律退化与显著延迟劣化，屏蔽亚毫秒抖动误报）
- `src/proactive/thresholdCalibrator.ts` — 线上线下联合阈值标定器（V1.5：结合手机真实负反馈与 50 场景离线安全窗提出可解释调参建议，严守 0% FPIR 底线）
- `src/runtime/securityPosture.ts` — 运行态安全姿态自检（V1.5：`GET /api/security/posture` / `/security`，一键核验鉴权口令、聊天白名单、无状态隐私、备份新鲜度与 FinOps 护栏，零密钥泄露）
- `src/storage/importer.ts` — 防篡改跨机恢复引擎（V1.3：`npm run restore` / `POST /api/import/bundle`，常量时间 SHA-256 验签 + 路径穿越拦截 + 目标机 Markdown 路径重锚定 + 幂等合并）
- `src/storage/exporter.ts` — 个人记忆可移植备份导出器（V1.2：`npm run backup` / `GET /api/export/bundle` / `jarvis_export_portable_bundle`，零密钥泄漏 + SHA-256 校验 + `work_outbound` 公私隔离）
- `src/runtime/quietScheduler.ts` — 内置静默晚间调度器（V1.1：按晚间空闲窗自动整合日终简报与 Persona 日记，SQLite 当日幂等防重跑，空日彻底静默零打扰）
- `.github/workflows/ci.yml` / `scripts/audit.mjs` — GitHub Actions 全自动 CI 门禁（Node 22 零依赖审计 + 50 场景 Benchmark + 24 项 Conformance + Linux Swift 6 容器类型检查）
- `src/eval/healthReport.ts` — 端到端系统健康与评测报告导出器（`npm run report` / `GET /api/report` / `jarvis_export_health_report`，聚合 50 场景 Benchmark、20 项 Conformance、FinOps、减法体检与 Skill 复利）
- `src/skills/matcher.ts` — 同域已验收 Skill 检索与复用回注器（V0.9：零依赖中英双语分词打分、公私域隔离、磁盘完整性核验与自动累计 `reuseCount`）
- `src/skills/crystallizer.ts` — 验收入库 Skill 沉淀器（Fail-Closed 防污染门控：仅 `completed_verified` 重任务可幂等沉淀为 `data/skills/*.md`）
- `src/jobs/backgroundRunner.ts` — Super Agent 异步重任务状态机（SQLite 步进 Checkpointing 断点续传 + 非阻塞手机审批挂起 + 独立 `Actor-Verifier` 强证据防假交付）
- `src/llm/finopsRouter.ts` — FinOps 三级模型级联路由（L0 确定性 / L1 轻量快模型 / L2 旗舰模型）+ 80%/100% 预算自动降级 + 死循环与连续报错熔断器
- `src/balance/weeklyReview.ts` — 近 7 日生活×工作平衡、防打扰战绩与 FinOps 账单周度复盘
- `Dockerfile` / `render.yaml` — 零依赖 Node 22 一键 24×7 云端托管模板
- `src/mcp/registry.ts` — 零依赖 MCP JSON-RPC 2.0 工具网关（只读暴露防打扰/平衡/简报工具 + 污点追踪防间接注入 + 公私分域隔离）
- `src/proactive/digest.ts` — 晚间日终简报聚合器（去重合并白天延后项、过滤纯噪音并输出结构化视图卡）
- `src/balance/lifeWorkEngine.ts` — 双域（工作×生活）隐私防火墙、过劳保护熔断、24h 反催命冷却与单点聚焦推进引擎
- `src/llm/provider.ts` — 官方 Gemini 4 Interactions API v1 (`gemini-4-hydrogen` / `gemini-4-neon`) + Decisions API v1beta (`gemini-decision-1`) + OpenAI/Anthropic/离线多模型适配层
- `src/channels/` — 统一移动端聊天渠道网关（Telegram 长轮询 + 独立飞书 Bot + 通用快捷指令）
- `src/proactive/antiDisturbance.ts` — 防打扰效用评分门控与硬保护规则
- `src/memory/diaryMemory.ts` — 双时间轴指数衰减画像与 Persona 日记引擎
- `src/core/orchestrator.ts` — Single Front-Door Persona 编排与隐形 Worker 路由
- `src/eval/` — 50 场景黄金评测集、离线回放 Benchmark 与 `npm run sweep` 效用阈值 Pareto 灵敏度扫描
- `public/` — Mobile-First 离线优先 iPhone PWA（`sw.js` 版本化只读状态缓存 + 弱网离线横幅 + 四 Tab 交互）
- `ios/JarvisBridge/` — Swift 6 iOS 设备上下文桥接包与快捷指令配置指南
- `docs/ARCHITECTURE.md` — 架构决策记录（ADR）
- `docs/devlogs/` — 每日迭代开发日志（含真实踩坑点与解决办法）
