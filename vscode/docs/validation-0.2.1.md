# Markdown Studio for VS Code 0.2.1 验收记录

2026-12-27，Windows 桌面。基于 VS Code 插件 0.1.0 的 a525d9f 修改，0.2.0 为本次优化的中间版本。测试使用独立用户目录、独立扩展目录和合成文档。最终 VSIX 共 11 项，2,454,981 字节。

`SHA-256 c3dd03ae25866494d3d0cb3e93e339861778ee68ce2d97579ce7537d7bcde179`

## 编辑和显示

- 打开 Markdown 后按 Ctrl+Alt+M 并排编辑。即时、源码和阅读背景取自当前 VS Code 主题。代码、表头、图表、光标、选区及底栏随主题更新。原始 Markdown 默认打开方式保持不变。
- 代码里 Enter 换行，Ctrl+Enter 继续正文。表格里 Tab 和 Shift+Tab 换格，按 Esc 离开输入框后，Ctrl+Z 和 Ctrl+Y 撤销及重做已提交的编辑。表格末尾需要新增段落时由用户确认。
- 流程图编辑期间语法暂时有错时保留上次有效的图，修正后恢复。宽图可以横向滚动。导出 HTML 前先完成待处理的阅读更新。
- 复测表格输入变长后直接点击其他表格、代码正文及流程图，再核对写入的原文。增加了输入法选词结束后立即换格和光标进入组合字符的用例。

## 实测范围

| 环境 | 结果 | 核对内容 |
| --- | --- | --- |
| VS Code 1.149.0 和 1.151.1 独立桌面实例 | 两版基础测试各 9/9，加入压力场景后各 10/10 | 安装同一 VSIX，实际打开、输入、保存、外部修改、撤销重做、冲突恢复、图片、附件、公式、表格和 Mermaid |
| Light / Dark Modern、Light / Dark 2026、深浅高对比度 | 两版各 18/18 | 6 种主题 × 3 种视图，比较视图实际背景和编辑器主题指定的颜色。0.1.0 在 1.149.0 上为 9/18 |
| 真实窗口内的混合操作 | 每版 48 次快速切换和 6 次模拟中文换格 | 穿插刷新资源，确认原文不变，核对有效图、错误提示、附件、退出阅读时释放媒体，保存后逐字节比对 |
| Chrome、Edge、Chrome | 每轮 23/23 | 使用打包所用的前端和扩展代码，模拟 VS Code 消息传递。覆盖 390 像素窄窗、180 行表格、180 项列表、双栏连续更新和最新版本导出 |
| Node 测试与真实扩展宿主 | Windows 25 通过，1 跳过，WSL 26/26。独立宿主通过 | Windows 无权创建测试符号链接，该项在 WSL 执行。另测 UTF-8 BOM、CRLF 和原生文档历史 |

## 三轮长文对照

Chrome 158 使用 117,393 字符、7,576 行文档交替测试两个版本。每轮分别统计 49 次代码输入和 40 次左右移动的中位数，表中取三轮中位数。计时从浏览器输入事件开始，到位置栏更新结束，未包含物理键盘、最终绘制、VS Code 宿主和磁盘操作。

| 指标 | 0.1.0 | 0.2.1 |
| --- | ---: | ---: |
| 点击 7573 行 11 列 | 3 次都落在 7575 行 1 列 | 3 次均命中 |
| 代码输入 | 6.5 ms | 3.1 ms |
| 左右移动 | 1.9 ms | 0.8 ms |
| 连续滚动的帧间隔 | 17 ms | 17 ms |

另用 VS Code 1.149.0 双栏实测 480 节、108,744 字符的文档。每轮在中段选择不同章节切换 8 次，切换后检查原章节是否还在视口内，最后比较文档版本、内容、脏标记和磁盘摘要。在三个独立实例中统计各轮中位数，计时从点击开始，检查视图就绪后再等一帧。

| 指标 | 0.2.0 | 0.2.1 |
| --- | ---: | ---: |
| 目标章节仍可见 | 0/24 | 24/24 |
| 首次进入阅读 | 204.9 ms | 222.9 ms |
| 文本未改动时再次进入阅读 | 152.7 ms | 50.0 ms |
| 返回即时编辑 | 28.7 ms | 26.5 ms |

首次渲染在本次测试中略慢。未改动的静态阅读内容最多保留 60 秒，超过 1 MiB 文本或 12,000 个顶层元素时跳过缓存。实际时间随文档结构、图片、图表和电脑负载变化。没有用实体输入法验证候选窗口。两版 VS Code 均无法解码本次 VP8 WebM 样本，能正常显示格式错误提示，未验证其他格式的播放能力。

## 关键改动与回归依据

VS Code 插件 0.2.1 的 `src/webview.css` 使用当前编辑器背景，阅读层暂存时同时隐藏背景和内容，避免回到编辑时遮住正文。

```css
--mds-bg:var(--vscode-editor-background,#fff);
```

```css
#mds-reading[data-parked]{visibility:hidden;content-visibility:hidden;pointer-events:none}
```

`src/webview.js` 的 `modeTo` 按当前视口位置定位。长表格采用行对应的源码位置，移动视图不改选区。

```js
const line=mode==='reading'?position.line():editor.viewportLine();
```

参考 [Gutenberg 79277](https://github.com/WordPress/gutenberg/issues/79277) 补测键盘离开末行，参考 [VS Code 344300](https://github.com/microsoft/vscode/issues/344300) 对照即时和阅读中的图表，参考 [Mermaid 415](https://github.com/mermaid-js/mermaid/issues/415) 检查语法暂错时的预览。这些问题用于选择场景，MDS 的结果以本机复测为准。

## 本地复测

在项目根目录安装锁定依赖并构建。浏览器测试可设置 `QA_CHROMIUM_EXE` 指向 Chromium 内核浏览器，宿主测试可设置 `MDS_VSCODE_EXE` 指向独立 VS Code 可执行文件。以下命令包含项目回归和性能测量。桌面多主题、快速切换和章节统计来自本次额外的独立实例测试。

```sh
npm ci
npm run build
npm test
npm run test:browser
npm run benchmark
npm run test:host
npm run package
python scripts/verify-vsix.py
```
