# Markdown Studio · VS Code 即时编辑

把 Markdown Studio（MDS 0.5.4）的真实即时编辑器搬进 VS Code。它不是内置 Markdown 预览的换肤，而是可编辑的独立 Markdown 文档视图。

## 安装与打开

1. VS Code 的扩展面板按 `…` → **从 VSIX 安装…**，选择本文件。
2. 打开一个本地 Markdown 文件。右键编辑器标签 → **重新打开编辑器方式…（Reopen Editor With…）** → **Markdown Studio — 即时编辑**。也可从文件资源管理器右键选择 **Markdown Studio: 打开即时编辑器**。
3. 要保留原始源码栏并在旁边即时编辑，可用命令面板 **Markdown Studio: 在侧边打开即时编辑器**，或默认快捷键 Ctrl+Alt+M（macOS Cmd+Alt+M）。

插件默认不改 VS Code 的文件关联、不关闭内置 Markdown 功能。若确定喜欢这个体验，可使用 **Reopen Editor With… → Configure default editor for '*.md'** 自己选择 Markdown Studio；要切回随时选 **Text Editor**。底部也提供即时 / 源码 / 阅读切换。

## 即时编辑

- 保留 MDS 简洁排版：标题、列表、引用、任务项、粗体、行内代码等可以直接编辑；只揭示正在编辑的 Markdown 语法，不用整行灰底。
- 代码块显示语言标签、原生代码正文及语法高亮；点击语言标签可直接修改完整的原始围栏（如三个反引号与语言名），未闭合或特殊嵌套结构保守显示原文。
- 表格单元格可直接编辑，Enter 确认；原始表格格式保持。Mermaid 图和公式可进入源码区域即时编辑；阅读模式提供完整图形、适应宽度、原始尺寸、放大、复制 SVG；支持系统 Webview 剪贴板时可复制 PNG，也始终提供保存 PNG。
- 复用 Markdown-it、KaTeX、Mermaid、Highlight.js。相对本地图片、MDS 管理的 `*.assets/文件名-UUID` 视频和附件可预览，阅读模式可导出自包含离线 HTML。
- 编辑原始 Markdown，VS Code 管理文档未保存状态、保存、撤销/重做和外部修改。源编辑器与 MDS 都使用同一 TextDocument，不生成第二份文档、不自行覆盖 Markdown 文件。

## 注意事项

- 保存用 VS Code 的 Ctrl+S（macOS Cmd+S）或底部保存按钮。表格草稿或输入法候选需要先确认/结束再关闭窗口或切换编辑器；正在同步时状态栏会提示，不要强制结束 VS Code。
- 若另一编辑位置修改文档时本地仍有待确认输入，插件不会直接覆盖其中任何一方，而是提示冲突，可保留本地 Markdown 为 VS Code 的未命名副本，再重新同步，或复制本地原文。
- 图片仅加载所打开文档目录内实际引用、合规大小/格式的普通文件；不加载网络图像、不允许穿越父目录、符号链接或 UNC。SVG 原始文件不作为本地图片执行。MDS 视频/附件依赖原有相邻资源目录命名；当前版本没有单独的资源批量导入/管理功能。
- 仅本机 VS Code 桌面版，要求 VS Code 1.95 或以上。本阶段没有远程工作区、Web 版、PDF 导出或自动更新；没有遥测、后台服务或 Marketplace 发布。
- VS Code 负责源文件编码和行结束符；插件的内部编辑坐标按规范化 LF/UTF-16 转换为真实 VS Code Position。文档支持上限 24 MiB；媒体最多 32 MiB/件、图片 16 MiB/件，渲染及 HTML 有独立累计预算，超限明确提示。
- 真实操作系统输入法组合、原生菜单保存/退出和实际 VS Code 扩展宿主需独立原生验收。Chromium 中合成真实 Webview 回归与 VS Code-shaped provider mock 不等同于原生宿主测试。

## 源码与构建

引擎来源：Markdown Studio 0.5.4，原仓库 commit `6538abb3dd2d1497344280da26babf4b911f621c`，已保留原始核心源码及确切依赖锁。仅增加 VS Code 生命周期/同步、宿主历史适配、资源能力、界面与打包，独立仓库不修改 MDS 桌面版。

使用 Node.js 24：

```sh
npm ci
npm run build
npm test
QA_CHROMIUM_EXE=/path/to/chrome-headless-shell npm run test:browser
npm run package
```

真实 Extension Host 测试可用 `MDS_VSCODE_EXE` 指定独立本机 VS Code 测试二进制，再运行 `npm run test:host`。测试使用独立临时用户数据与扩展目录、合成 Markdown。也可用官方 @vscode/test-electron 获取固定测试版本。不要拿真实工作文件作测试。

第三方依赖许可见 THIRD_PARTY_LICENSES.txt；原 CodeMirror 兼容性补丁见 docs/third-party-patches.md。无新增网络服务或专有 VS Code 内部 API。
