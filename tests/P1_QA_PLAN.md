# P1 自动化验收计划

全部合成数据。测试不访问真实工作文档或实际用户配置目录；同一份 Markdown 始终是唯一真源。

## 执行入口

```sh
npm run build
node --test tests/fixtures.test.cjs tests/file-layer.test.cjs tests/session-state.test.cjs tests/session-recovery.test.cjs
# 选择实际可启动的 Chrome/Chromium/headless-shell，设置 QA_CHROMIUM_EXE。
node tests/offline-portability.cjs
node tests/recovery-renderer-smoke.cjs
node tests/renderer-smoke.cjs
node tests/live-edit-browser.cjs
```

浏览器测试均为真实 Chromium 内验收；live-edit-browser 构建独立编辑模块，其余使用实际构建产物，**不是 Electron IPC/桌面壳验收**。其中 portable/recovery 测试直接调用生产 file-utils / SessionState，显式模拟文件对话框、恢复选择及 IPC；Chrome 采用独立上下文，offline 模式并监听请求，导出复测重新启动浏览器进程。输出为临时目录里的 JSON 报告和截图，不提交实际路径和图像到仓库。支持 Windows/Linux；云端 Chromium 缺失时安装受信任的正式 Chrome for Testing 或指定已安装的浏览器，不尝试关闭主应用安全机制。

## 回归清单

| 项目 | 自动化测试 | 必须检查 |
| --- | --- | --- |
| 导出时序/迁移 | offline-portability | 实际中文文件名、UTF8 BOM/CRLF、相对图；刚编辑最新正文和最后 Mermaid，立即点击导出，预览仍旧；HTML 包含新内容/新图，无旧图；不写回 Markdown，保留 dirty。搬走源目录及资源、移动 HTML 到独立目录，关闭原浏览器并以全新断网浏览器重开，图片像素和 PNG 数据、数学、表格、锚点实际导航与 SVG 完整；无其他磁盘请求、无远端请求/脚本/危险属性。 |
| 草稿保护与恢复 | recovery-renderer-smoke + session-state.test | UI 真实编辑触发持久化草稿，原文逐字节不变；不经过正常关闭的多会话重启，明确 Later 不恢复且不覆盖旧草稿，Restore 匹配源文件显示 dirty；外部改写后 detached，保存走用户选择的另存文件，旧文件不覆盖，成功才清草稿。 |
| 最近文件 | recovery-renderer-smoke + session-state.test | MRU 排序/去重/限额/重开；真实点击最近列表，不误覆盖未保存数据；无法打开时提示；被替换符号链接、未授权文件、损坏状态不得错误读取。 |
| 文件与格式 | file-layer.test + session-state.test | 混合换行未编辑逐字节保存，UTF-16/BOM，外部同大小同 mtime 变更、路径穿越/链接和原子写冲突，草稿/保存格式和版本一致。 |
| 即时编辑（实验） | live-edit-browser + recovery-renderer-smoke 模式切换 | 当前段落显示原文，非活动简单语法视觉装饰；复杂表格/公式/代码/图保持原文，不把实验能力说成完整 Typora。来回切模式不丢语法、不产生文件修改、不清已有 dirty/草稿。 |

## 后续正式桌面验收（待运行，不以浏览器替代）

使用独立测试 userData 和合成文档，在可启动真实 Electron/Windows 环境运行，不覆盖用户日常文件。

1. 正常启动，打开 A、B，再打开 A。检查菜单最近列表、全量权限授权、文件名和 MRU 热重启。
2. 在已保存 A 编辑，等待“恢复草稿已保护”，强制结束这个测试应用独立进程，再启动；恢复弹窗只显示文档名和时间。依次测试 Restore / Discard / Later；取消、关闭弹窗不清原文/草稿。
3. 外部替换 A 后恢复，确认实际 IPC 未重新授权覆盖 A；Ctrl+S 必须走真实另存对话框，取消仍保留草稿，确认新文件后原文与外改内容保留，草稿才清除。
4. 同一档案并发启动的第二实例不能覆盖恢复状态；显示已有窗口或安全退出。第三方未经许可选择的文件无法利用最近打开、草稿或导出访问。
5. 实际未保存退出提示中选择取消/放弃、撤销回到基线、另存成功，都只能清对应版本草稿；在保存对话框/I/O 延迟期间继续编辑，较新草稿不得被旧清理票据删除。恢复状态损坏/被外部更改须显示提示，普通文档仍可使用。
6. 即时实验模式自动化独立验证：Heading、bold、italic、inline code、simple list 的 inactive 装饰及 selection 跨块 reveal；测试 Home/End/箭头/鼠标点击、Ctrl+Z/Y、选择后格式、同一文档切换阅读/源码/双栏不增删字符；复杂 fenced code/table/blockquote/links/image/HTML/数学保持原文；在即时视图里导出实际完整 Markdown（非装饰后的文字）。
7. 物理中文 IME（微软拼音/搜狗）预编辑、候选选择、取消、换行、切模式、撤销、恢复；多 DPI 和真实剪贴板/PDF 逐页审阅仍须单独验收。

## 失败处理

保存原始报告和截图；如存在竞态，记录预期、实际、第一次差异、复现步骤，先判别测试定时或安全转义造成的假失败，再定位功能层。仅成功运行的项目打勾，不把编译通过、模拟输入或模拟 IPC 当作真实桌面端到端成功。
