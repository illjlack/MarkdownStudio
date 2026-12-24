# Markdown Studio

一个 Windows 优先、完全离线的 Markdown 编辑器。目标是像 Typora 一样方便编辑，但采用我们独立实现的简洁阅读侧栏风格：黑白正文、细线表格、浅灰圆角流程图、正交连线，适应窄窗口。

## 目标
- 将 Markdown 原文作为唯一数据源，打开、修改、保存不破坏文本、Mermaid、数学公式和表格。
- 源码、双栏、沉浸式阅读共享同一渲染引擎；另有实验性即时编辑视图。
- 支持本地图像、Mermaid、代码高亮、公式、目录、搜索、复制图形和离线 HTML/PDF 导出。
- Windows 可直接启动；不依赖外部服务、没有文档上传或默认远程资源加载。
- 所见即所得单栏编辑作为第二阶段，通过编辑器装饰实现，而非把 Markdown 往返转换为富文本。

## 开发
任务与验收见 [TASKS.md](TASKS.md)，模块接口见 [docs/contracts.md](docs/contracts.md)。

本项目使用公开 npm 依赖及独立渲染样式，不包含任何专有 ChatGPT/Codex 客户端代码、用户实际工作文档或凭据。

## 运行（开发环境）
```powershell
npm ci
npm start
```

打包目标：`npm run package` 生成 Windows 便携应用目录。

## 0.2.0 云端候选版
新增最近打开、本地草稿恢复（恢复、放弃、以后处理）、外部文件变更保护及实验性即时编辑（Ctrl+4）。实验模式尚不等同 Typora：表格、Mermaid、公式与复杂块仍保留原文，可切换双栏查看。

云端开发与浏览器集成测试不等同 Windows 原生实测；详见 [云端验证](docs/validation-20261224-cloud.md)。
