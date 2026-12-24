# 合成 QA 样例

- `技术文档-合成样例.md`：中英文、表格、列表、代码、公式、合法宽 Mermaid、故意错误 Mermaid、重复标题、本地 PNG、字面安全测试。
- `security.md`：HTML、SVG、危险 URI、远图和目录穿越的独立安全对照。
- `assets/测试图.png`：程序化生成的 96×64 彩条测试图，唯一用于验证离线图片加载和复制。无真实项目素材或外部授权内容。
- CRLF+BOM、LF、超长文件均由 `tests/fixture-helpers.cjs` 在测试独立临时目录生成，不把用户真实文档放入仓库。
