# Clip2MD

[中文](#中文) | [English](#english)

## 中文

### Clip2MD 是什么

[Clip2MD 官网](https://clip2.md)是跨平台内容剪藏与 AI 知识整理工具，可将**微信公众号、小红书、抖音、B站、知乎、YouTube、小宇宙 / Apple 播客、网页正文、划词高亮、图片及 PDF / Word / 音频文档**整理为**纯净 Markdown 原文 + AI 智能笔记**。你可以从浏览器扩展、微信服务号、企业微信剪藏助手、微信小程序、网页或 AI 助手提交内容，再通过本插件将已完成的云端剪藏任务、图片、高亮批注与博主订阅自动或手动同步到当前知识库（支持桌面端与移动端）。

```text
浏览器扩展 / 微信服务号与企微助手 / 网页 / 小程序 / 文件上传
                         ↓
Clip2MD 云端：多平台正文提取、播客/视频转写、生成 AI 智能笔记与标签
                         ↓
Clip2MD 插件（纯云端同步）→ 纯净 Markdown 笔记、本地图片与博主订阅归档
```

### 支持的云端剪藏来源

| 内容类型 | 典型来源 | 说明 |
| --- | --- | --- |
| 公众号与网页文章 | 微信公众号、知乎回答/专栏、豆瓣日记、CSDN、通用网页与 AI 对话分享页 | 提取纯净 Markdown 正文并生成 AI 智能笔记与智能标签 |
| 社交与视频平台 | 小红书图文/视频、抖音、B站、YouTube、微信视频号、微博、今日头条 | 支持正文/口播转写、要点提炼及可选抖音标题 `#话题` 剥离写入 YAML `tags` |
| 长播客与会议音频 | 小宇宙播客、Apple Podcasts 单集、腾讯会议公开录制、MP3 / WAV / M4A / AAC（最长 3 小时） | 生成可检索逐字稿与结构化 AI 笔记 |
| 速记、划词与文件 | 网页划词高亮与批注、灵感速记、图片、PDF / Word / Excel / PPT / TXT | 保留来源链接与 5 色高亮批注，支持多级 `/` 层级标签 |
| 博主订阅 | 已订阅博主的云端新作品与订阅日报 | 自动归档至博主目录并维护关联索引，更新时保护个人批注 |

### 官方入口

| 入口 | 用途 |
| --- | --- |
| [官网](https://clip2.md) | 了解产品、网页剪藏、同步设置及任务管理 |
| [浏览器扩展安装](https://clip2.md/install) | 安装 Chrome / Edge / Firefox / 360 扩展，一键剪藏、划词高亮与搜索召回 |
| [微信服务号与企业微信助手](https://clip2.md/mobile#mobile-guide) | 关注服务号，按欢迎指引添加助手，微信内转发链接/图文/聊天记录即可剪藏 |
| [打开小程序](https://clip2.md/mobile#miniapp-launch) | 在微信内启动或扫码，随时查看任务、账号与同步设置 |
| [用户群](https://clip2.md/mobile#community) | 产品交流与反馈；剪藏内容请直接发送给剪藏助手 |

| 关注 Clip2MD 服务号 | 加入用户群 |
| --- | --- |
| ![Clip2MD 服务号二维码](https://static.clip2md.cn/wechat/service-account-follow.jpg) | ![Clip2MD 用户群二维码](https://static.clip2md.cn/wecom/contact_group_qr.png) |

二维码无法显示或失效时，请打开对应的[官网微信入口](https://clip2.md/mobile)。小程序入口使用官网启动页，不是插件绑定码；GitHub 页面无需执行微信脚本。

### 核心能力（纯云端同步）

- **全平台云端同步**：支持桌面端与移动端（`isDesktopOnly: false`），通过微信扫码或手动输入 API Key 绑定设备，支持手动同步、启动后自动同步和定时同步。
- **纯净 Markdown 与 AI 笔记模板**：支持自定义保存目录、文件名、YAML 属性模板和正文模板，并实时预览生成效果；“完整内容”可选择“智能笔记 → 原文”或“原文 → 智能笔记”展示顺序；原生保留 `/` 多级层级标签，支持 `{{highlights}}` 与 `{{source_content_highlighted}}` 划线批注变量，并支持可选剥离抖音标题 `#话题` 合并写入 YAML `tags`（同时保留 `source_title`）。
- **图片本地化与单库精准过滤**：可将剪藏内容中的图片下载保存到当前知识库并自动改写为本地相对链接；支持在单知识库按“仅同步星标任务”、包含标签或排除标签前缀过滤同步范围（配合云端过滤规则形成两层过滤，被排除任务保留在云端、绝不触发自动删除）。
- **本地编辑保护与冲突对比**：重复同步时智能识别用户在笔记中的本地编辑，提供并排对比、保留本地修改或先备份至 `.clip2md-note-backups` 再应用云端更新的保护机制。
- **博主订阅归档与日报**：支持将已订阅博主的云端作品按目录模板或单博主目录归档，维护关联索引、评论补充与订阅日报，并在更新时保护管理区域外的个人批注。

### 账号、收费和额度

插件免费安装，无独立插件费用。云端同步需要 Clip2MD 账号或有效 API Key 及网络连接。免费账号有每日额度和内容类型限制，完整云端权益需要付费：Lite / Plus / Pro 会员提供相应权益，也可购买永久额度。普通网页、公众号、小红书、抖音、B站、小宇宙及图文链接优先使用每日额度（用完后使用永久额度）；YouTube、微信视频号、腾讯会议录制、头条/微博/知乎视频、Apple Podcast 单集及音频文件固定消耗 1 次永久额度；博主订阅需要有效 Pro 并另扣永久额度。具体价格、权益及扣额规则见[方案与价格](https://clip2.md/pricing)，以当前账号和功能页为准。

### 隐私、网络与文件访问

- **网络通信范围透明**：插件仅与 Clip2MD 官方服务通信——通过 `https://api.clip2md.cn/api/v1` 完成设备扫码/密钥绑定、凭据校验与账号信息读取、获取已完成的剪藏任务与博主订阅数据、提交同步完成回执以及用户主动提交的问题反馈；开启图片本地保存时，从 `https://media.clip2md.cn` 或 `/api/v1/assets/` 下载该任务对应的图片资源到知识库。官网页面链接使用 `https://clip2.md`，公开使用说明来自 `https://static.clip2md.cn`。
- **零客户端遥测与零广告**：插件不包含任何客户端遥测或广告（无后台使用统计、无环境或版本自动回传、无配置开关后台追踪，也不引入任何第三方统计或崩溃上报 SDK）。
- **文件访问严格限于当前知识库**：同步生成的 Markdown 笔记、下载的图片、冲突备份与插件配置均严格保存在当前知识库（Vault）目录内；插件不读写知识库之外的文件，不启动外部命令行程序，也不自行下载、安装或更新插件代码。
- **凭据与配置安全**：云端 API Key 保存在本机 SecretStorage，同步游标、文件映射、忽略列表与待发回执保存在本机存储，按设备隔离；普通可共享偏好保留在 `<configDir>/clip2md/settings/` 与 `.clip2md-config-backup/`，配置备份均自动剔除 API Key。卸载插件不会清除保留的偏好或已同步笔记；仅设置中的显式清除操作会清理保留配置。
- **本地脱敏日志与主动反馈**：脱敏诊断日志仅在本地保留最多 7 天（单文件上限 10 MiB），自动剔除凭据、个人路径与笔记正文，绝不在后台自动上传。「附上诊断报告」开关默认关闭；仅当用户主动点击“反馈问题”并手动开启该开关时，才会随工单上传最近 72 小时可用脱敏日志与基础运行环境（提交前可完整预览 JSON，也可仅导出至本地 `<configDir>/clip2md/reports/`）。配置目录中的文件可能被用户自行配置的知识库同步工具同步。
- 服务端账号、任务内容和反馈数据处理见[隐私政策](https://clip2.md/privacy)。请勿在 Issue、日志或截图中公开 API Key 或私人内容。

### 使用限制与安装

需要 **1.13.1 或更高版本**。若提示 “No appropriate version found.”，请先升级客户端版本后重试。

1. 在社区插件市场搜索并安装启用 **Clip2MD**，进入插件设置页，使用微信扫码绑定或手动输入 API Key（多台设备共享同一知识库时请分别绑定各设备）。
2. 选择保存目录、文件名、正文及属性模板，点击“立即同步”，或按需开启启动同步和定时同步。
3. 可在“博主订阅”设置页或订阅侧边栏配置订阅归档目录、同步范围与日报。
4. “本地删除或改名后不再补回”默认关闭。云端“同步成功后自动删除”仅在所选正文与本地图片完整性校验通过后才发送确认回执；在“仅智能笔记 / 仅原文”或关闭图片保存模式下，丢弃未同步内容或未保存图片前均需用户明确确认。

手动安装时，从同一 GitHub Release 下载 `main.js`、`manifest.json`、`styles.css` 三个文件放入 `<configDir>/plugins/clipmd/` 目录后启用即可。

### 开发、验证与反馈

使用 Node.js 24（最低 20.19），执行 `npm ci && npm run verify`（依次运行类型检查、单元测试、ESLint、生产构建、官方市场合规扫描与启动冒烟测试）。产物为 `main.js`、`manifest.json`、`styles.css`，源码仓库不提交构建产物、凭据或运行数据。Release tag 必须与 `manifest.json` 版本严格一致并上传三个安装文件。

许可证：[MIT](LICENSE)。问题反馈请提交至 [GitHub Issues](https://github.com/clip2md/clip2md-plugin/issues)，或在插件设置中预览并提交反馈。

## English

### What is Clip2MD?

[Clip2MD](https://clip2.md) is a cross-platform web clipper and AI knowledge organizer that turns **WeChat Official Accounts, Xiaohongshu, Douyin, Bilibili, Zhihu, YouTube, Xiaoyuzhou / Apple Podcasts, web pages, highlighted snippets, images, PDFs & audio** into **clean Markdown + AI notes**. Capture via the browser extension, WeChat service account / WeCom assistant, mini program, web app or AI assistants, and use this plugin to sync completed cloud tasks, localized images, highlights and creator subscriptions directly into your vault on desktop and mobile.

### Supported Cloud Clipping Sources

| Content Type | Typical Sources | Highlights |
| --- | --- | --- |
| Articles & Web Pages | WeChat Official Accounts, Zhihu, Douban, CSDN, general web pages & shared AI chats | Clean Markdown extraction with structured AI notes & smart tags |
| Social & Video | Xiaohongshu, Douyin, Bilibili, YouTube, WeChat Channels, Weibo, Toutiao | Content extraction & transcripts; optional Douyin `#hashtag` cleanup into YAML `tags` |
| Podcasts & Audio | Xiaoyuzhou, Apple Podcasts episodes, Tencent Meeting recordings, MP3 / WAV / M4A / AAC (up to 3h) | Searchable full transcripts and structured AI summaries |
| Snippets & Documents | Traceable web highlights & annotations, quick memos, images, PDF / Word / Excel / PPT / TXT | Preserves source URLs, 5-color highlights & hierarchical `/` tags |
| Creator Subscriptions | Subscribed creators' cloud updates & daily digests | Auto-archived into creator folders with index & annotation protection |

### Official Entry Points

| Entry | Purpose |
| --- | --- |
| [Website](https://clip2.md) | Product overview, web clipping, sync settings and task management |
| [Browser Extensions](https://clip2.md/install) | Chrome / Edge / Firefox / 360 extension for one-click clipping, highlights & search recall |
| [WeChat service account / WeCom assistant](https://clip2.md/mobile#mobile-guide) | Follow the service account, add the assistant using its welcome instructions, and forward links/shares |
| [Open the mini program](https://clip2.md/mobile#miniapp-launch) | Launch inside WeChat or scan the code to manage tasks, your account and settings |
| [User community](https://clip2.md/mobile#community) | Discussion and feedback; send clipping content to the assistant instead |

| Follow the service account | Join the community |
| --- | --- |
| ![Clip2MD service account QR code](https://static.clip2md.cn/wechat/service-account-follow.jpg) | ![Clip2MD community QR code](https://static.clip2md.cn/wecom/contact_group_qr.png) |

If an image is unavailable or expires, use the [official WeChat guide](https://clip2.md/mobile). The mini-program link opens the official launch page, not a plugin binding code; GitHub does not need to execute WeChat scripts.

### Key Features (Pure Cloud Sync)

- **Cross-platform cloud sync**: Works on both desktop and mobile (`isDesktopOnly: false`). Bind each device via WeChat QR authorization or an API Key, and run manual, startup, or scheduled synchronization.
- **Clean Markdown & AI note templates**: Customize destination folders, filenames, YAML frontmatter properties, and Markdown body templates with live preview; choose `AI note → Source` or `Source → AI note` order for full content; preserve hierarchical `/` tags, render accepted highlights via `{{highlights}}` and `{{source_content_highlighted}}`, and optionally move Douyin `#hashtags` from note titles into YAML `tags` while keeping `source_title`.
- **Local image localization & per-vault filtering**: Download task images into your vault with rewritten local relative links, and filter synced tasks per vault by starred state or included/excluded hierarchical tag prefixes (pairing with cloud filter rules for two-layer filtering; excluded tasks stay in the cloud and never trigger auto-delete).
- **Local edit protection**: Detects user edits on re-sync with side-by-side comparison, letting you keep local edits or back up the current file to `.clip2md-note-backups` before applying cloud updates.
- **Creator subscription archives**: Organize subscribed creators into configurable folders, maintain creator indexes, comment supplements and daily reports, and protect user annotations outside managed regions.

### Account, Payment and Quotas

The plugin is free to install with no separate plugin fee. Cloud sync requires a Clip2MD account or valid API Key and an internet connection. Free accounts include daily quotas and content-type limits; paid entitlements (Lite / Plus / Pro plans or permanent credit packs) unlock higher quotas and media types, and creator subscriptions require active Pro plus permanent credits. See [plans and pricing](https://clip2.md/pricing) for current details.

### Privacy, Networking and File Access

- **Transparent network usage**: The plugin communicates exclusively with official Clip2MD endpoints—`https://api.clip2md.cn/api/v1` for device QR/key binding, credential verification, fetching completed clipping tasks and creator subscriptions, sending sync completion acknowledgements, and submitting user-initiated feedback; and `https://media.clip2md.cn` (or `/api/v1/assets/`) to download task images when local image saving is enabled. Website links use `https://clip2.md` and public documentation assets use `https://static.clip2md.cn`.
- **No client-side telemetry or advertisements**: The plugin includes zero client-side telemetry or advertisements—no background usage analytics, no automatic version or environment pings, no configuration tracking, and no third-party analytics or crash-reporting SDKs.
- **Vault-only file access**: Synced Markdown notes, localized images, conflict backups and plugin configuration stay strictly inside the current vault. The plugin never accesses files outside the vault, never spawns external binaries, and never self-updates or installs code.
- **Credential & configuration isolation**: API Keys are stored in device-local SecretStorage, and sync cursors, file mappings and pending acknowledgements stay in device-local storage. Shareable preferences are retained in `<configDir>/clip2md/settings/` and `.clip2md-config-backup/` with API Keys stripped by sanitizer. Uninstalling retains preferences and synced notes; only the explicit clear-retained-settings action removes saved configuration.
- **Local-only redacted logs & user-initiated feedback**: Redacted diagnostic logs retain up to 7 days / 10 MiB locally and exclude credentials, private paths and note content; logs are never uploaded in the background. The diagnostic report attachment toggle is **unchecked by default** (strictly opt-in): only when you explicitly open Feedback and manually turn on the attachment toggle are the latest 72 hours of redacted logs and basic runtime environment attached (with full JSON preview before sending, and standalone local export to `<configDir>/clip2md/reports/`). Files under the vault configuration directory may be copied by your vault-sync service.
- See the [privacy policy](https://clip2.md/privacy) for server-side handling of account, task and feedback data. Never post API Keys or private content in issues, logs or screenshots.

### Requirements and Installation

Requires version **1.13.1 or later**.

1. Install and enable **Clip2MD** from Community plugins, then bind each device via WeChat QR authorization or an API Key in plugin settings.
2. Choose destination folders, filename rules, and YAML/body templates, then click Sync now or enable startup/scheduled sync.
3. Configure creator subscription scope, archive folders and daily reports from the subscription settings page or sidebar view.
4. Preventing locally deleted/renamed notes from reappearing is off by default. Cloud auto-delete after sync executes only after selected text and localized images pass integrity verification; subset or text-only deletion requires explicit user confirmation.

For manual installation, download `main.js`, `manifest.json` and `styles.css` from a single GitHub Release into `<configDir>/plugins/clipmd/` and enable the plugin.

### Development, Verification and Support

Use Node.js 24 (minimum 20.19) and run `npm ci && npm run verify` (typecheck, unit tests, ESLint, production build, market compliance verification and bundle startup smoke test). Build outputs are `main.js`, `manifest.json` and `styles.css`; never commit build artifacts, credentials or runtime data. Release tags must exactly match `manifest.json` version and attach all three installation files.

License: [MIT](LICENSE). Report issues via [GitHub Issues](https://github.com/clip2md/clip2md-plugin/issues) or submit feedback from plugin settings.
