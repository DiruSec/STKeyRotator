# ST Key Rotator

SillyTavern API Key 自动轮转、HTTP 状态码分级重试、模型独立/合并 Quota 与跨用户共享计数扩展。

## 功能特性

1. **自动 Rotate 并跟随 Connection Profile 保存**
   - 每个 SillyTavern Connection Profile 独立保存启用状态、API Key 列表、轮转策略、重试状态码与 Quota 配置。
   - 切换、创建或更新 Profile 时自动同步对应的 Key，并通过 `/api/secrets/read` + `/api/secrets/rotate` 复用已有密钥条目，避免重复写入 SillyTavern 密钥库。
2. **列表管理 API Key**
   - 支持单条或批量（逗号/分号/换行分隔）添加 Key，支持显示/隐藏掩码、手动选用与删除。
3. **HTTP 状态码分级重试与提示**
   - **4xx 轮转重试**（默认 `429, 401, 403`）：自动切换 Key 并重发请求。Gemini 429 按 Google 的结构化配额字段提示 TPM、RPM 或 RPD，通用 429 仍提示用量达到上限。
   - **5xx 原 Key 重试**（默认 `500, 502, 503, 504`）：不切换 API Key，仅按间隔用当前 Key 原地重试（`503` 提示「API 服务负载高」）。
4. **HTTP 2xx 计数、独立/合并 Quota（每日 16:00 GMT+8 重置）**
   - 仅收到 **HTTP 2xx** 响应时计入次数。
   - 支持 **JSON 或 YAML** 配置各 Key、各 Model 的独立 Quota，并支持 `merge_models` 将多个模型合并到同一共享计数池。
   - 达到 Quota 上限的 Key 会在请求前自动跳过并轮转为可用 Key。
5. **跨用户用量共享与并发防冲突**
   - 每次请求选 Key 前都会重新读取最新用量数据，防止多用户并发超额。
   - 内置服务端插件（`server/index.js`）支持跨设备/全用户持久化；未安装服务端插件时自动降级为同浏览器 `localStorage` 跨用户共享。
6. **Gemini 滑动 TPM / RPM**
   - 直连 Gemini Developer API 时，按模型配置上限，每把 Key 在 SillyTavern 服务端独立维护 60 秒窗口，跨用户和浏览器共享。开启 TPM 时，先用 Gemini `countTokens` 对最终输入计数。窗口用量随事件过期，SillyTavern 重启会重新开始统计。

## BackgroundGen 兼容性

与 BackgroundGen 1.2.0 一起使用时，同一次逻辑生成的各次重试保留主回复身份，两个扩展可以按任一顺序加载。若部署的 SillyTavern 通过 `X-ST-Upstream-Status` 暴露上游错误状态，轮转器会使用该状态判断换 Key 或重试。HTTP 200 的流已开始发送后，流内错误沿用 SillyTavern 的错误处理，轮转器仍按 HTTP 2xx 计数。

## 仓库结构

```text
STKeyRotator/
├── manifest.json          # 客户端扩展清单 -> 指向 client/index.js & client/style.css
├── package.json           # 服务端插件清单 -> 指向 server/index.js
├── client/
│   ├── index.js           # 客户端入口（fetch 拦截、Profile 同步、密钥库查重复用）
│   ├── core.js            # 核心轮转、重试、Quota 解析与 16:00 GMT+8 周期逻辑
│   ├── ui.js              # 扩展设置面板 UI
│   └── style.css          # 面板样式
├── server/
│   └── index.js           # 服务端插件（导出 info, init, exit）
├── core.test.mjs          # Node.js 单元测试
└── README.md
```

## 安装方法（同一 Repo，安装两次）

### 1. 安装客户端扩展
在 SillyTavern 页面中打开 **Extensions → Install extension**，填入本仓库的 GitHub URL，选择为所有用户安装（或当前用户安装）并刷新页面即可。

### 2. 安装服务端插件（可选，推荐多用户/多设备共享用量时启用）
1. 在 SillyTavern 根目录执行：
   ```bash
   node plugins.js install <repo-url>
   ```
2. 编辑 SillyTavern 根目录的 `config.yaml`，开启服务端插件：
   ```yaml
   enableServerPlugins: true
   ```
3. 重启 SillyTavern 服务端，共享用量将持久化保存在 `data/st-key-rotator-usage.json`。

> 客户端与服务端分别以两份 Git Checkout 安装，更新时请同步更新两端版本。

## Quota 配置示例 (YAML / JSON)

```yaml
# 默认每日 Quota（0 表示不限制；每日 16:00 GMT+8 重置）
default_quota: 0

# 按模型或合并组设置每日 Quota
models:
  flash_pool: 20
  gemini-3.5-flash-lite: 500
  gemini-3.1-flash-lite: 500
  gemini-2.5-flash: 20

# 将多个模型合并共用同一个计数池与 Quota
merge_models:
  flash_pool:
    - gemini-3.8-flash
    - gemini-3.6-flash
    - gemini-3-flash
  # 也可以直接映射别名到已有模型
  gemini-2.5-flash-preview: gemini-2.5-flash

# 按单个 API Key 覆盖限额
keys:
  "your-key-1":
    gemini-2.5-flash: 40
  "your-key-2":
    default: 20
```

### Gemini 分钟限额

在 SillyTavern 1.19 的源码或部署覆盖文件中应用 [Gemini 接入补丁](patches/sillytavern-1.19-gemini-quota.patch)，确认扩展的服务端副本位于 SillyTavern 根目录下的 `plugins/STKeyRotator`，再重启 SillyTavern。Docker 部署应将补丁应用到容器使用的 `src/endpoints/backends/chat-completions.js` 覆盖文件。启用分钟限额后，客户端在生成前检查接入是否可用。

在对应 Connection Profile 的 Quota 编辑器里加入以下配置。RPM 和 TPM 的上限及 60 秒用量使用与每日配额相同的 `merge_models` 分组。合并模型在 `minute_limits.models` 下填写组名。同组所有 Key 使用相同上限，各 Key 独立记录用量。未配置的字段继承 `minute_limits.default`，设为 `0` 可关闭该项。示例里的 RPM 请按 Google AI Studio 中该项目和模型的额度填写。

```yaml
minute_limits:
  default:
    rpm: 0
    tpm: 0
  models:
    gemini-4-hydrogen:
      rpm: 5
      tpm: 250000
    3.8-flash:
      rpm: 5
      tpm: 250000
merge_models:
  3.8-flash:
    - gemini-3.8-flash
    - gemini-3.7-flash
```

同一 Key 和模型或组在各 Profile 中共用已记录的用量，建议使用相同限额。Google 按项目计配额，同一项目的多个 Key 共享 Google 的实际额度。窗口只包含经过此接入且启用了分钟限额的请求，TPM 只计启用了 TPM 时取得的输入 token。仅配置 RPM 时不会调用 `countTokens`。

滑动用量按收到 Gemini 响应头的时点入账。流式请求在流开始时计入，无需等待流结束。只有 HTTP 2xx 或「记入 Quota」中配置的状态码（YAML 的 `count_error_status_codes`）计入 RPM 和 TPM。并发中的请求先临时预留配额，响应返回后释放预留。

当前 Key 的 60 秒窗口剩余额度不足时，扩展静默跳过该 Key。若单次输入本身超过模型 TPM 上限，SillyTavern 只调用 `countTokens`，随后立即返回 HTTP 413，并在错误中显示输入 token 数和模型上限。该错误会停止轮转。本地拦截不会消耗生成重试次数或每日计数。收到 Google 的 TPM 或 RPM 429 及重试时间时，所选 Key 和模型进入冷却。RPD 429 按每日配额类型提示。若所有 Key 都已确认达到本地或 Google 的分钟限额，扩展会统一提示 1 分钟后重试。全数超限且涉及每日限额时，提示会说明每日额度限制。调用方仍会收到最后一次错误响应。

## 运行测试

```bash
node --test core.test.mjs gemini-quota.test.mjs
```
