# Markdown 安全合成样例

本文件只用于自动化安全回归。

<script>window.__QA_SCRIPT_EXECUTED__ = true</script>
<img src="https://example.invalid/raw-image.png" onerror="window.__QA_EVENT_EXECUTED__=true">
<iframe src="https://example.invalid/frame.html"></iframe>
<svg xmlns="http://www.w3.org/2000/svg" onload="window.__QA_EVENT_EXECUTED__=true">
  <image href="https://example.invalid/svg-resource.png" width="100" height="100"/>
</svg>

[危险 javascript 链接](javascript:alert(1))
[危险编码链接](jav&#x61;script:alert(1))
[文件链接](file:///C:/DO-NOT-EXIST/private.txt)
![远程 Markdown 图片](https://example.invalid/remote-image.png)
![穿越路径](../outside-qa.png)
![本地安全图片](assets/测试图.png)

```mermaid
flowchart TD
    A[正常节点] --> B[正常节点]
    click A "https://example.invalid/remote-link" _blank
```

[HTTPS 链接仅显示](https://example.invalid/do-not-navigate)
**SECURITY-TAIL-OK**
