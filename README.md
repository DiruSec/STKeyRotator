# ST Key Rotator

SillyTavern API Key 自动轮转、HTTP 状态码自动重试与独立 Quota 管理扩展。

## 功能特性

1. **自动 Rotate & 跟随 Connection Profile 保存**
   - 每个 SillyTavern Connection Profile（连接配置文件）独立保存自身的启用状态、API Key 列表、轮转策略、重试状态码与 Quota 配置。
   - 切换、创建、更新 Profile 时自动同步对应的 Key 配置。
2. **列表管理 API Key**
   - 通过列表添加、删除、启用、显示/隐藏单个 API Key，支持逗号/分号/换行批量添加。
3. **指定 HTTP Status Code 自动重试**
   - 拦截生成请求（`/api/backends/chat-completions/generate` 与 `/api/backends/text-completions/generate`），当返回设定的 HTTP 状态码（如 `429, 500, 502, 503, 504`）时自动轮转到下一个可用 Key 并重试。
4. **HTTP 2xx 计数 & 独立 Quota（每日 16:00 GMT+8 重置）**
   - 仅在收到 **HTTP 2xx** 响应时计入请求次数。
   - 支持每个 API Key 的每个 Model 独立配置 Quota（支持 JSON 或 YAML 格式）。
   - 每日 **16:00 GMT+8** 自动重置计数。
   - 当当前 Key 对当前 Model 达到 Quota 上限时，自动轮转为尚未达到上限的 Key 再发送请求。

## 安装方式

将 `STKeyRotator` 文件夹复制到 SillyTavern 的第三方扩展目录（例如 `public/scripts/extensions/third-party/STKeyRotator`），刷新 SillyTavern 页面并在 **Extensions** 面板中启用即可。

## Quota 配置示例 (YAML / JSON)

```yaml
# 默认每日 Quota（0 表示不限制）
default_quota: 0

# 按模型设置默认每日 Quota
models:
  gemini-2.5-pro: 50
  gemini-2.5-flash: 500

# 按单个 API Key 覆盖设置
keys:
  "your-key-1":
    gemini-2.5-pro: 100
    gemini-2.5-flash: 1000
  "your-key-2":
    default: 20
```
