# 0.5.1 候选修订2：Windows Open-with 转发兼容（2026-12-24）

基于首次内部候选提交 `565c316ac1ffe6b12de3789e51a43a56d1bd3ebd`。首次候选的实际 Windows 隔离复验已确认 0.4/0.5 旧版与新启动冲突会出现明确原生提示，旧窗口和合成草稿不丢失；同版普通重复启动无弹窗。唯一新增实测缺口：同版显式文件打开时，已有主实例收到 Electron 实际转发的 `[exe, '--open-with', '--allow-file-access-from-files', absoluteMarkdownPath]`。原 parser 假设文件路径直接紧跟 Open-with，误拒文件、未应答并触发保守冲突提示。

本次只改主进程已有打开事件的参数适配和 ACK 的明确请求识别。仅从真实 `second-instance` 传入 `forwarded:true` 时允许剔除正好位于 Open-with 与文件之间的一个、完全相同的固定框架 token，再走原有严格 parser。该文本可能由框架或发送者提供，**不授权任何其他文件，也不启用/追加 Chromium 开关**；无论来源，原有单一绝对 Markdown 路径、扩展/设备路径/ADS/相对路径约束、可选数字启动时间标记和 8 项去重队列均不变。原始命令行入口不接受新增 token；错位、重复、未知、多个文件和不合规路径仍拒。对存在明确 Open-with 却拒绝/未入队的请求不误发正常重复启动 ACK。

其余 0.5.1 版本冲突保护、nonce 安全、原生标题、草稿、编辑、预览、导出和安全配置均未改动；实际 app.js/app.css 与0.5.0及首次0.5.1完全相同，launch-ack.cjs 与首次候选完全相同。版本号保持 0.5.1，此修订替代未向用户交付的首次内部候选。

## 云端实证

**聚焦 20/20 通过；完整真实 Chromium 云端 16/16 套件通过、Node 80/80（0 fail、0 skip/TODO）**。真实 Chromium 161.0.8219.4、Node 24.24.0、合成文档和隔离配置目录，开发未使用用户电脑。新增测试覆盖实际捕获的 argv、原合法格式、可选数字启动时间标记、Windows限定、raw入口拒绝、15类错位/重复/伪装/未知/多个路径或不安全输入、去重，且通过实际生产 main.cjs 的模拟 Electron 转发事件测试同版普通启动与明确文件入队/无弹窗、队列满的拒绝，以及错位/重复 Open-with 不误 ACK。旧版 0.4/0.5 exact 历史主进程经同一受控 host 测试、未知/陈旧/超时、草稿原文保真及全部0.5.x UI/渲染回归仍通过。

## 冻结物料（修订2）

使用完全相同的官方 Electron 45.8.2 Windows x64 ZIP，SHA-256 `995589212d0daceb6e37e828dcc565765c343aba9bf2b7acbc4f912c8b1be3b3`。生产 staged及**实际最终 ASAR** 真实原生依赖处理、资源迁移、跨目录 Save As 门禁均通过（7个生产包）；ASAR 与源码/渲染构建逐字核对，便携 ZIP 的73运行文件+使用说明与许可证（75项）CRC及原运行文件的逐项SHA核对通过。

| 物料 | SHA-256 |
| --- | --- |
| dist/app.js（未改变） | `426806f40cfbf07b67ef8eb58bd6a84e3bbb33c3eeaad5afd4dd437b0a3daf34` |
| dist/app.css（未改变） | `7236493836a0ee01c5b08158522e32cab1eb871fed89ca317486dd071724cc75` |
| src/main/launch-ack.cjs（未改变） | `53a90f6c7282946b517472bbf979d3f217d0dfd991d33def43f25133bfdd3582` |
| app.asar | `6b3850fd77269640bb8d00fc21cc88ae5243e702a3f0be2e8e1bfdd87b371df4` |
| MarkdownStudio.exe | `df5d4b2a91286c75846df7095eda727632ca4b67a6b2d770b6c10a75f03be2a4` |
| Windows x64 0.5.1 Candidate-2 ZIP（180,253,748 bytes） | `f1043b396e1a7999e8e3ca3aec183af4c5ea82dd92b70b3afcfc1ef60dc28f02` |

**待修订2确切二进制的实际 Windows 独立验收**：在合成资料/独立 profile 上复测同版转发真实选定绝对 .md 文档并在已有窗口打开、第二实例正常退出无误提示；复核同版普通启动、跨旧版冲突提示和草稿保留，以及关键真实文件/导出既有能力。上述模拟主进程测试不等同 Windows 原生窗口实际验收。首次候选的已通过/已知失败结果与修订2分开记录，不提前宣称新增修复已通过 Windows 真机。
