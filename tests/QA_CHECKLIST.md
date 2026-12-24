# P0 质量验收（真实测试，非开发自报）

## 自动化入口

安装项目锁定依赖，再执行：

```powershell
node --test tests/fixtures.test.cjs tests/file-layer.test.cjs
npm run build
node tests/smoke.cjs
# Electron 未就绪时，使用本机 Chrome/Edge 检查实际渲染器（仅 Stub 桥，不是 EXE 验收）
node tests/renderer-smoke.cjs
# 快速迭代可跳过 155K 字符长文
node tests/smoke.cjs --skip-long
# 打包完成后复用同一组验收（无需工作目录内安装的 Electron）
node tests/smoke.cjs --packed "release/MarkdownStudio-win32-x64/MarkdownStudio.exe"
```

需要 `playwright-core`；使用应用自带 Electron，不下载第二份 Chromium。所有测试文档、日志和截图均放在系统临时目录 `markdown-studio-qa-...`，不读写真实用户文档，使用 `MARKDOWN_STUDIO_USER_DATA` 独立测试配置，不修改系统剪贴板（测试进程仅记录待复制内容）。控制台输出临时目录和各步骤耗时，`outputs/qa-report.json` 汇总通过/失败/跳过。请勿将临时报告中本机路径或工作文档提交 GitHub。

## P0 自动化检查范围
- **语义正确**：中文、表格、代码高亮、数学、图片、宽 Mermaid；错误 Mermaid 后文仍渲染；重复标题 ID 唯一。
- **桌面桥安全**：沙盒/上下文隔离、Node 不注入、非法路径与远程图片不读取、文件原文不被执行。
- **文件保真**：UTF-8 BOM、CRLF/LF 不丢字，混合换行未编辑按原始字节保存；保存时检测外部修改；正常另存；未授权文件不得覆盖。
- **视觉**：实际 1366/920 宽度切换三种模式、文档不横向溢出、图形不越界，生成截图。
- **编辑稳定**：中文文本注入、撤销/重做、保留 Markdown 原文，实时预览更新。
- **导出**：离线 HTML 内嵌 PNG/Mermaid SVG、无原始可执行脚本和外部资源，真实 PDF 文件完整；PDF 排版仍需人工逐页审查。
- **性能**：155k 字符真实文档打开和编辑到预览的实际延迟记录。不要把程序化文本注入等同于中文输入法测试。

## 人工必测（不得预先打勾）
| 场景 | 通过条件 |
| --- | --- |
| Windows 100%、125%、150% DPI 和 780/920/1366/1920 窗口 | 文字无截断，主页面无溢出；表格/代码块仅内部滚动；两栏与阅读模式可调宽；边距与参考侧栏相近 |
| 真正微软拼音/搜狗等 IME | 连续拼音预编辑、候选翻页、回删、选字、首字符提交、撤销重做均正确；候选弹窗与光标不漂移 |
| Markdown 原文 | 含 Unicode、混合换行、BOM、代码内 backticks、嵌套列表、各种表格；反复切换模式、关闭重开无掉字 |
| 目录与搜索 | 点击重复标题不同条目跳到正确位置；目录更新；搜索/替换不破坏 Markdown |
| Mermaid | TD/LR/sequenceDiagram/复杂子图；原图/适宽/弹出缩放，缩回窄宽无横向溢出；错误图不阻塞后文；PNG/SVG 粘贴到本地文档清晰 |
| 断网 | 禁网环境打开本地图、Mermaid、公式与代码；网络资源明确显示禁用，不静默下载 |
| PDF/HTML | 双栏、阅读、HTML/PDF 样式一致；Windows 浏览器断网打开 HTML；逐页检查超宽图、跨页标题、表格、代码及数学；避免裁断 |
| 文件外部修改 | 两工具同开；本软件按 Ctrl+S 不覆盖他方刚写内容；取消覆盖、另存为后重开一致 |
| 未保存退出与另存取消 | 新建/打开/关闭明确提示；取消后文本还在；不误清空 |
| 发布包 | 独立目录复制，双击 EXE，首次打开、保存、编辑、导出；无 Python/Node/npm/网络运行时依赖 |

对于用户真实文档，在本地测试时仅由用户授权选择，不放入仓库。合成样例不足以替代实际文档视觉审查。所有未通过、未运行事项记录到 TASKS，不因已实现就宣称验收。

## P1 独立回归

见 [P1 自动化验收计划](P1_QA_PLAN.md)。`offline-portability.cjs` 检查立即导出和搬迁离线重开；`recovery-renderer-smoke.cjs` 验证真实渲染器和恢复状态层，`session-state.test.cjs` 检查 durable state 和源文件权限。浏览器层验收不宣称真实 Linux/Windows Electron 桌面壳或物理输入法已通过。
