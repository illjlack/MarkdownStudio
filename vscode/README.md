# Markdown Studio · VS Code 即时编辑

Markdown Studio 在 VS Code 里直接编辑 Markdown 原文。即时、源码和阅读视图跟随编辑器背景，支持浅色、深色和高对比度主题。切换主题会保留光标和单元格草稿。导出的 HTML 保留适合打印的浅色版式。

## 安装与打开

1. VS Code 的扩展面板按 `…` → **从 VSIX 安装…**，选择本文件。
2. 打开 Markdown 文件。右键编辑器标签 → **重新打开编辑器方式…（Reopen Editor With…）** → **Markdown Studio — 即时编辑**。也可从文件资源管理器右键选择 **Markdown Studio: 打开即时编辑器**。
3. 要保留原始源码栏并在旁边即时编辑，可用命令面板 **Markdown Studio: 在侧边打开即时编辑器**，或默认快捷键 Ctrl+Alt+M（macOS Cmd+Alt+M）。

插件默认不改 VS Code 的文件关联、不关闭内置 Markdown 功能。若确定喜欢这个体验，可使用 **Reopen Editor With… → Configure default editor for '*.md'** 自己选择 Markdown Studio；要切回随时选 **Text Editor**。底部也提供即时 / 源码 / 阅读切换。

## 远程工作区

扩展在文件所在系统运行。使用 Remote SSH 或 WSL 时，将 VSIX 安装到相应的远程扩展宿主。图片、附件和导出按该端文件系统的路径处理。建议直接打开真实目录，经过符号链接的资源路径可能不显示。

如需仅为当前远程主机默认打开 .md 文件，使用“首选项：打开远程设置(JSON)”并在现有设置中合并以下关联。

```json
"workbench.editorAssociations": {
  "*.md": "mds.editor"
}
```

如需恢复原设置，只移除这条关联。临时切回源码可使用底部“源码”或右键标签选择“重新打开编辑器方式”中的文本编辑器。

## 即时编辑

| 操作 | 效果 |
| --- | --- |
| 在代码块内按 Enter | 在代码里换行。点击上方语言名可改围栏。 |
| 在代码或 Mermaid 源码里按 Ctrl+Enter（macOS 用 Cmd+Enter） | 继续写下方正文。文末或紧邻另一块代码时自动增加一行。 |
| 点击单元格，按 Tab / Shift+Tab | 确认并向后或向前换格。Enter、↓ 和 ↑ 可纵向移动，Esc 取消当前草稿。按 Esc 离开输入框后可用 Ctrl+Z 撤销已提交的修改，按 F2 或 Enter 重新编辑。 |
| 在表格边界退出 | 有相邻普通段落时移到该段落。需要新段落时，按 Enter 确认“继续正文”或按 Esc 返回。 |
| 点击流程图 | 编辑源码，下方实时预览。语法暂时有误时标记并保留上次成功的图。宽图可以横向滚动，点“继续正文”离开。 |
| 在单元格中按 Ctrl+Z / Ctrl+Y | 撤销或重做格内的输入和粘贴。换格后还没输入时，撤销作用于刚提交的修改。 |
| 在单元格中按 Ctrl+S（macOS 用 Cmd+S）或点击保存 | 保存后继续在同一位置编辑。开始下一次输入前，Ctrl+Z 可直接撤销刚保存的单元格修改。 |

- 底栏显示“单元格未保存”时，当前输入仍是草稿。按 Enter 确认，按 Esc 放弃，或直接保存。点击纯文本格可以定位到字间，含 Markdown 标记的格子会显示原文供编辑。
- 远程保存较慢时可继续输入。再次保存只会写入按键当时的内容。若新输入到达时仍有撤销或重做等命令排队，底栏会提示取消尚未发出的命令，保留新输入。
- 长文切换视图时，按当前可见内容定位。阅读视图可直接按 PageUp 和 PageDown 翻页。双栏连续输入时，阅读视图会合并短时间内的更新。
- 保留 MDS 简洁排版：标题、列表、引用、任务项、粗体、行内代码等可以直接编辑；只揭示正在编辑的 Markdown 语法，不用整行灰底。
- 代码块显示语言标签、原生代码正文及语法高亮；点击语言标签可直接修改完整的原始围栏（如三个反引号与语言名），未闭合或特殊嵌套结构保守显示原文。
- 表格单元格可直接编辑，Enter 确认；原始表格格式保持。Mermaid 图和公式可进入源码区域即时编辑；阅读模式提供完整图形、适应宽度、原始尺寸、放大、复制 SVG；支持系统 Webview 剪贴板时可复制 PNG，也始终提供保存 PNG。
- 复用 Markdown-it、KaTeX、Mermaid、Highlight.js。相对本地图片、MDS 管理的 `*.assets/文件名-UUID` 视频和附件可预览，阅读模式可导出自包含离线 HTML。
- 编辑原始 Markdown，VS Code 管理文档未保存状态、保存、撤销/重做和外部修改。源编辑器与 MDS 都使用同一 TextDocument，不生成第二份文档、不自行覆盖 Markdown 文件。

## 注意事项

- 保存用 VS Code 的 Ctrl+S（macOS Cmd+S）或底部保存按钮。表格草稿或输入法候选需要先确认/结束再关闭窗口或切换编辑器；正在同步时状态栏会提示，不要强制结束 VS Code。
- 若另一编辑位置修改文档时本地仍有待确认输入，插件不会直接覆盖其中任何一方，而是提示冲突，可保留本地 Markdown 为 VS Code 的未命名副本，再重新同步，或复制本地原文。
- 图片仅加载所打开文档目录内实际引用、合规大小/格式的普通文件；不加载网络图像、不允许穿越父目录、符号链接或 UNC。SVG 原始文件不作为本地图片执行。MDS 视频/附件依赖原有相邻资源目录命名；当前版本没有单独的资源批量导入/管理功能。
- 适用于 VS Code 1.95 及以上桌面版，包括 Remote SSH 和 WSL 的普通文件。暂不支持虚拟文件系统、Web 版或 PDF 导出。插件没有遥测、后台服务或 Marketplace 自动更新。
- VS Code 负责源文件编码和行结束符；插件的内部编辑坐标按规范化 LF/UTF-16 转换为真实 VS Code Position。原文件若混用 LF 和 CRLF，VS Code 保存时会统一为当前文档的行尾格式。文档支持上限 24 MiB；媒体最多 32 MiB/件、图片 16 MiB/件，渲染及 HTML 有独立累计预算，超限明确提示。
- 已在 Windows 桌面版 VS Code 用微软拼音验证表格、代码块和 Mermaid 源码的选词、删改、粘贴与保存。其他输入法和平台的候选窗口行为仍需单独确认。

## 源码与构建

本扩展与桌面版共用仓库根目录下的 shared/renderer 和编辑器兼容补丁。VS Code 版独立处理主题、文档同步和打包。

保留整个仓库结构，在 vscode 子目录内使用 Node.js 24 或 26 运行以下命令。

```sh
npm ci
npm run build
npm test
QA_CHROMIUM_EXE=/path/to/chrome-headless-shell npm run test:browser
npm run benchmark
npm run package
```

真实 Extension Host 测试可用 `MDS_VSCODE_EXE` 指定独立本机 VS Code 测试二进制，再运行 `npm run test:host`。测试使用独立临时用户数据与扩展目录、合成 Markdown。也可用官方 @vscode/test-electron 获取固定测试版本。不要拿真实工作文件作测试。

第三方依赖许可见 THIRD_PARTY_LICENSES.txt；原 CodeMirror 兼容性补丁见 docs/third-party-patches.md。无新增网络服务或专有 VS Code 内部 API。
