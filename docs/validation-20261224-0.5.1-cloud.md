# 0.5.1 启动版本保护云端验证（2026-12-24，首次候选历史记录）

实际 Windows 复验发现同版 Open-with 的 Electron 事件额外固定参数导致误提示。该首次候选已被 [修订2及其冻结物料](validation-20261224-0.5.1-openwith.md) 替代，以下仅记录当时的云端结果和原冻结物料。

基线为 0.5.0 确切提交 `1f82b8ec0bfc9f3e0133981509dd93386cf747e1`。本修订只改原生启动单例版本确认、原生标题/About 和对应测试，保留同一用户配置、原有文档/草稿状态和全部编辑/预览特性。没有修改用户电脑、原有资料或进程。

**完整云端门禁 16/16 套件通过，Node 78/78，0 失败、0 skip/TODO。** 使用真实 Chromium Chrome for Testing 161.0.8219.4 和 Node 24.24.0、隔离合成文档及配置目录。原0.5.0编辑和渲染测试全部重新通过；新增启动相关9项测试：

| 验证项（合成资料） | 结果 |
| --- | --- |
| 同版本 fresh nonce 是唯一确认条件；旧版、未知、陈旧响应不误认 | PASS |
| 三字段严格契约、随机 nonce、固定有界响应；并发队列上限 | PASS |
| failed lock 只轮询；坏/超限/链接/无目录不改文件 | PASS |
| 慢读取的等待有明确墙钟超时；提示对旧版 Open-with 描述准确 | PASS |
| 当前真实 main.cjs 经受控 Electron host：同版普通启动及有效 Open-with 无弹窗；激活老窗口、拒绝队满误确认；标题/About保留 | PASS |
| 0.4.0 exact 历史 main.cjs 经同一受控 host：新版本有提示，不新建窗口或写草稿；旧退出后新启动成功 | PASS |
| 0.5.0 exact 历史 main.cjs 经同一受控 host：同上；陈旧同版记录不掩盖错误 | PASS |
| 未知 lock 持有者无响应时有提示；原文/草稿不变 | PASS |
| 已识别其他版本请求不得误转交文件；原生早期提示异常仍走可见替代提示 | PASS |

上述真实主进程代码测试使用 Electron host 模拟操作系统实际单例事件和 dialog 接口；不等同于真正启动 Windows GUI。文件、原文及草稿检查使用真实合成文件系统。具体机制及限制见 [启动版本保护](startup-version-guard.md)。

## 冻结物料

使用同一官方 Electron 45.8.2 Windows x64 ZIP（SHA-256 `995589212d0daceb6e37e828dcc565765c343aba9bf2b7acbc4f912c8b1be3b3`），生产阶段与**实际最终 app.asar** 的原生依赖包/隔离资源迁移及跨目录 Save As 门禁均通过（7个生产依赖）。最终 ASAR 中 main.cjs、launch-ack.cjs、preload、已有 view-settings/external-open、4个 renderer 文件均与冻结源/构建逐字一致；其中 renderer app.js 和 app.css 与0.5.0完全相同。便携 ZIP 内73个运行文件、使用说明及第三方许可证（75项），CRC与全部原始运行文件逐项SHA检查成功。

| 物料 | SHA-256 |
| --- | --- |
| dist/app.js（与0.5.0相同） | `426806f40cfbf07b67ef8eb58bd6a84e3bbb33c3eeaad5afd4dd437b0a3daf34` |
| dist/app.css（与0.5.0相同） | `7236493836a0ee01c5b08158522e32cab1eb871fed89ca317486dd071724cc75` |
| app.asar | `fc28313ff3fed03f2e7968edf6e313b584536977af8965a55412788ebb6f8814` |
| MarkdownStudio.exe | `3b593aa998bcf14d072199a5b17d91db85a581b6fd7951407508f737bd4e446f` |
| Windows x64 0.5.1 Candidate ZIP（180,253,470 bytes） | `6df03220f5e04c8580d90f2647af1338990875ea2a4b4e9d8f8d60c4d079cbef` |

**待原生 Windows 独立复验**：实际单例锁、原生提示与关闭顺序、同版 Open-with、实际窗口标题与 About、旧进程/原合成草稿保留、原生文件读写和跨目录另存、物理 IME/DPI/剪贴板/媒体与 PDF 视觉仍需按实际冻结二进制验收。这是候选记录，不提前声称 Windows 正式稳定或认定用户历史窗口必是旧版。
