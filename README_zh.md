# Deep Research Web

Deep Research Web 能把一个研究问题变成一份带引用的报告：自动规划搜索、浏览网页、核验证据来源，并支持查看与定向补查每一条引用——可以完全在浏览器中运行，也可以自托管部署并使用你自己的 API 密钥。

特色：

- 🚀 **隐私安全**：在客户端模式下，配置和 API 请求均在浏览器端完成
- 🕙 **实时反馈**：流式传输 AI 响应并在界面实时展示
- 🌳 **搜索可视化**：使用树状结构展示研究过程，支持使用多种语言搜索
- 📄 **支持导出 PDF**：将最终研究报告导出为 Markdown 和 PDF 格式
- 🤖 **多模型支持**：底层使用纯提示词而非结构化输出等新特性，兼容更多大模型供应商
- 🐳 **Docker 支持**：使用一行命令部署到你的环境中
- 🔧 **服务端模式**：通过环境变量部署，用户无需配置 API 密钥
- 🔎 **证据核验与定向补查**：点击报告引用查看来源摘录，针对结论补查并更新相关段落，原报告保留在历史记录中
- 🎯 **聚焦搜索**：将查询词与时间、来源条件分开，检查结果相关性，证据不足时最多改写重查一次
- 📖 **按需精读全文**：当摘要不足以验证结论时，自动抓取来源网页全文提取原文证据，整个研究流程共享统一的请求与篇幅预算

当前支持的供应商：

- AI 服务：OpenAI compatible, SiliconFlow, DeepSeek, OpenRouter, Requesty, Ollama, LiteLLM 等
- 联网搜索服务：Tavily (每月 1000 次免费搜索), Firecrawl（支持自部署）, fastCRW（支持自部署）, Google PSE, You.com（免密钥可用）, Serply, Parallel（免密钥，仅服务端模式）, Keenable（免密钥可用）

喜欢本项目请点 ⭐ 收藏！

**赞助商**

<a href="https://mangoproxy.com/?utm_source=anotiawang&utm_medium=partner&utm_campaign=anotiawang_github" target="_blank">MangoProxy</a> 提供覆盖 200+ 地区的住宅、ISP、移动与数据中心代理，适用于网页抓取、自动化、SEO 及多账号管理。优惠码：`GITHUBISP` —— 静态 ISP 代理 8% 折扣。

<a href="https://mangoproxy.com/?utm_source=anotiawang&utm_medium=partner&utm_campaign=anotiawang_github" target="_blank">
<img width="300" alt="MangoProxy" src="https://github.com/user-attachments/assets/bef14f25-e95b-472a-985c-56ae7b116a10" />
</a>

---

<video width="500" src="https://github.com/user-attachments/assets/8f9baa43-a74e-4613-aebb-1bcc29a686f0" controls></video>

## 使用指南

### 查看证据并补查

1. 完成研究后，点击报告中的 `[1]` 等引用，或点击「查看证据与补查」。
2. 在证据面板中查看结论、来源、检索时间和摘录。新摘录只有与检索内容匹配成功才会保存；搜索摘要与网页正文会分别标记。摘录匹配不代表结论已经获得充分证明，仍需结合上下文判断。
3. 输入需要核查的问题，例如「查找官方最新价格，并核对适用条件」，点击「补查并更新报告」。补查最多生成两个搜索方向、执行一轮搜索，只更新引用该结论的 Markdown 块；表格和列表按整块处理。
4. 补查成功后，新证据和更新后的报告另存为一条历史记录，原记录保持不变。失败、取消或未找到可匹配摘录时，保留原报告。

客户端模式与服务端模式均支持此流程。旧历史记录仍可加载；没有保存摘录的结论会明确提示。历史记录仍保存在浏览器中，建议导出重要研究。

在线演示：<a href="https://deep-research.ataw.top" target="_blank">https://deep-research.ataw.top</a>

### 部署模式

- **客户端模式**：用户在浏览器中自行填写 API 密钥。适合 EdgeOne Pages 或 `pnpm generate` 这类静态部署。
- **服务端模式**：API 密钥通过服务端环境变量配置，用户无需在界面中填写密钥。该模式需要 Docker 镜像等 SSR/Nitro 运行环境，不适用于纯静态部署。

### 自托管部署

#### 服务端模式（推荐）
通过环境变量部署，用户无需配置 API 密钥。请在可以运行 Nuxt 服务端的环境中使用该模式：

**使用 Docker 和环境变量：**

```bash
docker run -p 3000:3000 \
  -e NUXT_PUBLIC_SERVER_MODE=true \
  -e NUXT_AI_API_KEY=你的AI-API密钥 \
  -e NUXT_WEB_SEARCH_API_KEY=你的搜索API密钥 \
  -e NUXT_PUBLIC_AI_PROVIDER=openai-compatible \
  -e NUXT_PUBLIC_AI_MODEL=gpt-6-luna \
  -e NUXT_PUBLIC_WEB_SEARCH_PROVIDER=tavily \
  anotia/deep-research-web:latest
```

**使用 Docker 和 .env 文件：**

```bash
# 复制 .env.example 并填入配置
cp .env.example .env
docker run -p 3000:3000 --env-file .env anotia/deep-research-web:latest
```

#### 客户端模式（传统）
用户需要在浏览器中自行配置 API 密钥。静态部署请使用该模式：

使用 [EdgeOne Pages](https://edgeone.ai/products/pages) 一键部署：

[![Deploy with EdgeOne Pages](https://cdnstatic.tencentcs.com/edgeone/pages/deploy.svg)](https://edgeone.ai/pages/new?from=github&template=https://github.com/AnotiaWang/deep-research-web-ui&from=github)

使用 [Railway](https://railway.com) 一键部署（官方 Docker 镜像，默认客户端模式）：

[![Deploy on Railway](https://railway.com/button.svg)](https://railway.com/deploy/deep-research-web-ui)

该模板以单个无状态服务运行 `anotia/deep-research-web:latest`，自带 HTTPS 域名和健康检查。如需切换到服务端模式，在服务中添加下方的服务端模式环境变量即可。

Docker 部署（使用现成镜像）：

```bash
docker run -p 3000:3000 --name deep-research-web -d anotia/deep-research-web:latest
```

Docker 部署（自行打包镜像）：

```bash
git clone https://github.com/AnotiaWang/deep-research-web-ui
cd deep-research-web-ui
docker build -t deep-research-web .
docker run -p 3000:3000 --name deep-research-web -d deep-research-web
```

### 环境变量配置

#### 服务端模式配置
| 变量名 | 说明 | 默认值 |
|--------|------|--------|
| `NUXT_PUBLIC_SERVER_MODE` | 启用服务端模式 | `false` |
| `NUXT_ACCESS_PASSWORD` | 可选，调用 `/api` 接口所需的访问密码 | - |
| `NUXT_AI_API_KEY` | AI 服务商 API 密钥 | - |
| `NUXT_AI_API_BASE` | AI 服务商基础 URL | - |
| `NUXT_WEB_SEARCH_API_KEY` | 联网搜索 API 密钥 | - |
| `NUXT_WEB_SEARCH_API_BASE` | 联网搜索基础 URL | - |
| `NUXT_PROXY_URL` | 出站代理地址（http/https/socks5/socks5h） | - |
| `NUXT_NO_PROXY` | 不走代理的主机 | `localhost,127.0.0.1,::1` |

#### 公共配置（服务端模式）
| 变量名 | 说明 | 默认值 |
|--------|------|--------|
| `NUXT_PUBLIC_AI_PROVIDER` | AI 服务商类型 | `openai-compatible` |
| `NUXT_PUBLIC_AI_MODEL` | AI 模型名称 | `gpt-6-luna` |
| `NUXT_PUBLIC_AI_REASONING_EFFORT` | 可选的推理强度，留空使用所选模型的默认值 | - |
| `NUXT_PUBLIC_AI_TEMPERATURE` | 可选的采样温度，填写非负有限数值。留空使用服务商默认值 | - |
| `NUXT_PUBLIC_AI_CONTEXT_SIZE` | 上下文大小 | `256000` |
| `NUXT_PUBLIC_AI_MAX_OUTPUT_TOKENS` | 单次最大输出 token 数，是否计算推理 token 由服务商决定。留空使用服务商默认值 | - |
| `NUXT_PUBLIC_WEB_SEARCH_PROVIDER` | 搜索服务商 | `tavily` |
| `NUXT_PUBLIC_WEB_SEARCH_CONCURRENCY_LIMIT` | 最大并发数 | `2` |
| `NUXT_PUBLIC_WEB_SEARCH_SEARCH_LANGUAGE` | 搜索语言 | `en` |
| `NUXT_PUBLIC_TAVILY_ADVANCED_SEARCH` | 使用 Tavily 高级搜索 | `false` |
| `NUXT_PUBLIC_TAVILY_SEARCH_TOPIC` | Tavily 搜索主题 | `general` |
| `NUXT_PUBLIC_GOOGLE_PSE_ID` | Google PSE ID | - |

#### Provider 配置值

| 类型 | 支持的值 |
|------|----------|
| AI 服务商 | `openai-compatible`, `siliconflow`, `302-ai`, `openrouter`, `requesty`, `deepseek`, `ollama`, `litellm` |
| 联网搜索服务商 | `tavily`, `firecrawl`, `crw`, `google-pse`, `youcom`, `serply`, `parallel`（仅服务端模式）, `keenable` |

说明：

- `/api` 接口只在 `NUXT_PUBLIC_SERVER_MODE=true` 时可用。未启用服务端模式时，即使配置了 `NUXT_AI_API_KEY`，这些接口也会返回 `401`，服务器密钥不会通过 API 暴露。
- 设置 `NUXT_ACCESS_PASSWORD` 后，访问者需要先输入密码才能进行研究。公网可访问的服务端模式部署强烈建议设置，否则任何人都能使用服务器配置的 API 密钥。
- 浏览器标记为跨站的请求（`Sec-Fetch-Site` 或 `Origin`）即使携带正确密码也会被拒绝，避免其他网站借助访问者的浏览器消耗你的额度。如果反向代理会改写 `Host`，请通过 `X-Forwarded-Host` 转发原始域名。
- 上游错误文本会完整记录在服务端日志中，但返回浏览器前只保留状态码，因此即使服务商在错误信息里回显密钥也不会泄漏给客户端。
- `NUXT_WEB_SEARCH_API_KEY` 支持为 Tavily、Google PSE、Serply 和 Keenable 配置逗号分隔的多个密钥，例如 `key1,key2,key3`。
- Google PSE 需要同时配置 `NUXT_WEB_SEARCH_API_KEY` 和 `NUXT_PUBLIC_GOOGLE_PSE_ID`。
- Firecrawl 自部署可以通过 `NUXT_WEB_SEARCH_API_BASE` 配置接口地址。
- fastCRW（`crw`）是与 Firecrawl 兼容的网页抓取工具（单一二进制文件；可自托管或使用云服务）。默认使用云端地址 `https://fastcrw.com/api`，密钥从 `NUXT_WEB_SEARCH_API_KEY` 读取（文档中记为 `CRW_API_KEY`）；自部署可以通过 `NUXT_WEB_SEARCH_API_BASE` 配置接口地址。
- You.com（`youcom`）从 `NUXT_WEB_SEARCH_API_KEY` 读取密钥（可选，支持逗号分隔多密钥轮询）。未设置密钥时使用免密钥端点（每日配额有限）；可在 https://you.com/platform/api-keys 获取密钥。
- Serply（`serply`）通过 [Serply API](https://serply.io/docs) 返回 Google 网页和新闻结果，密钥从 `NUXT_WEB_SEARCH_API_KEY` 读取（支持逗号分隔多密钥轮询）。时间范围、新闻意图、语言和域名过滤会原生生效；明确的发布日期区间不会。
- Keenable（`keenable`）从 `NUXT_WEB_SEARCH_API_KEY` 读取密钥（可选，支持逗号分隔多密钥轮询）。未设置密钥时使用公共端点，每个 IP 每小时 1,000 次、每秒 10 次请求（[速率限制](https://docs.keenable.ai/rate-limits)）；在 https://docs.keenable.ai/api-keys 获取密钥可取消每小时上限。搜索会发送查询内容，页面读取会发送来源 URL；免密钥请求会记录查询或 URL、IP 地址和 User-Agent（[说明](https://docs.keenable.ai/authentication#try-it-without-a-key)）。时间范围、明确日期和单个域名会原生生效；新闻意图、多个域名和语言会作为限制提示。客户端模式和服务端模式均可使用，也可替代 Google PSE：Google 已表示现有 Custom Search JSON API 用户需在 2027 年 1 月 1 日前迁移（[说明](https://developers.google.com/custom-search/v1/overview)）。
- Ollama 默认 API Base 为 `http://localhost:11434/v1`。如果应用运行在 Docker 容器内，`localhost` 指向容器自身；若 Ollama 运行在宿主机或其他容器中，请将 `NUXT_AI_API_BASE` 设置为容器可访问的宿主机地址或 Docker 网络地址。
- LiteLLM 默认 API Base 为 `http://localhost:4000/v1`。当代理未启用认证时，API 密钥可以留空；如果代理无法通过默认本地地址访问，请设置 `NUXT_AI_API_BASE`。
- Requesty 默认 API Base 为 `https://router.requesty.ai/v1`，模型 ID 使用 `provider/model` 格式，例如 `openai/gpt-6-luna`。

#### 模型推理强度与采样

新建客户端配置时，默认模型为 `gpt-6-luna`。服务端未指定模型时也使用此默认值。已保存的模型选择和服务端显式配置优先。使用其他服务商时，请填写对应的模型 ID。

推理强度可在客户端设置或服务端环境变量中配置。应用只在所选服务商和模型提供相应选项时发送显式强度。网关别名所支持的强度取决于实际部署的路由和上游模型。

采样温度为可选项。将客户端的「采样温度」留空，或在服务端不设置或留空 `NUXT_PUBLIC_AI_TEMPERATURE`，应用就会省略 `temperature`，使用服务商的默认值。如果模型支持，可明确填入 `0` 来沿用旧版 SDK 的默认行为。显式设置的值能否生效取决于服务商和模型。应用将 `top_p` 交由服务商决定。

在原生 DeepSeek API 中，`deepseek-flash` 对应 DeepSeek V4.1 Flash。Flash 和 V4 Pro 在思考模式下均忽略 `temperature`。Flash 的 `top_p` 仅在开启思考时生效，V4 Pro 的 `top_p` 仅在关闭思考时生效。 [DeepSeek 模型](https://api-docs.deepseek.com/zh-cn/quick_start/pricing/) · [DeepSeek 思考模式](https://api-docs.deepseek.com/zh-cn/guides/thinking_mode/)

| AI 服务商 | 推理强度与输出上限 |
|---|---|
| OpenAI compatible | 使用 `reasoning_effort`，已识别的 GPT-6 模型使用 `max_completion_tokens`。Luna 支持 `none`、`low`、`medium`、`high`、`xhigh`、`max`。GPT-6 Astra、GPT-6.2 Astra、GPT-6.1 Sol 和 GPT-6.2 Sol 要求启用推理。自定义端点和别名以其实际接口为准。 [OpenAI 模型指南](https://developers.openai.com/api/docs/guides/reasoning) |
| OpenRouter | 具备推理能力的模型使用 `reasoning.effort`，输出上限使用 `max_tokens`。可用强度见模型元数据。 [OpenRouter 推理文档](https://openrouter.ai/docs/guides/best-practices/reasoning-tokens) |
| Requesty | 使用 `reasoning_effort`，输出上限沿用 SDK 的格式。Requesty 转发模型支持的强度，例如 `openai/gpt-6-luna` 的 `max`，并可能将其他值映射为接近的强度。 [Requesty 推理文档](https://docs.requesty.ai/features/reasoning) |
| 302.AI | `gpt-6-luna` 提供 `low`、`medium`，o3、o3-mini 和 o4-mini 提供 `low`、`medium`、`high`。网关 Chat Completions 文档列出的输出上限字段为 `max_tokens`。 [Luna](https://302.ai/product/detail/openai-gpt-6-luna) · [Chat 接口](https://302ai-en.apifox.cn/api-207705102) · [o4 示例](https://302ai.apifox.cn/285584960e0) |
| DeepSeek | DeepSeek Flash 和 V4 Pro 使用 `thinking` 和 `reasoning_effort`，支持 `low`、`high`、`max`。选择 `none` 会通过 `thinking` 关闭推理。 [DeepSeek 思考模式](https://api-docs.deepseek.com/zh-cn/guides/thinking_mode/) |
| SiliconFlow | `Pro/deepseek-ai/DeepSeek-V4`、`deepseek-ai/DeepSeek-V4-Flash`、`Pro/zai-org/GLM-5.2` 提供 `high`、`max`。`max_tokens` 只计算可见输出。 [SiliconFlow Chat 接口](https://docs.siliconflow.cn/docs/api/chat-completions-post) |
| Ollama | 兼容的 `/v1` 版本使用 `reasoning_effort` 和 `max_tokens`。GPT-OSS 提供 `low`、`medium`、`high`。其他模型可能将强度解析为开关，也可能使用模型默认值。 [Ollama 兼容接口](https://docs.ollama.com/api/openai-compatibility) |
| LiteLLM | 使用 `reasoning_effort`，已识别的 GPT-6 模型使用 `max_completion_tokens`。LiteLLM 从 v1.101.0 起支持 Luna。自定义别名以网关部署和上游模型为准。 [LiteLLM GPT-6 文档](https://docs.litellm.ai/blog/gpt_6_sol_luna) |

#### Parallel Search MCP（仅服务端模式）

在服务端部署中设置：

```bash
NUXT_PUBLIC_SERVER_MODE=true
NUXT_PUBLIC_WEB_SEARCH_PROVIDER=parallel
```

AI 服务商仍需按原有方式配置。Parallel 搜索无需 Parallel 账户或 API 密钥，不使用 `NUXT_WEB_SEARCH_API_KEY` 与 `NUXT_WEB_SEARCH_API_BASE`。未选择搜索服务商时仍默认使用 Tavily。

此服务商通过 `https://search.parallel.ai/mcp` 使用免费、受速率限制的 [Parallel Search MCP](https://docs.parallel.ai/integrations/mcp/search-mcp)。搜索会向 Parallel 发送查询与搜索目标；按需读取页面会发送来源 URL。同一次研究的调用共用一个随机会话 ID。请求使用 `deep-research-web-ui/<应用版本>` 作为 User-Agent，便于 Parallel 统计项目的总体使用量。请参阅 Parallel 的[客户条款](https://parallel.ai/customer-terms)与[隐私政策](https://parallel.ai/privacy-policy)。

公开的服务端部署共用一个出口 IP，因此所有用户共享匿名免费服务的速率限制。遇到限流时请降低并发数。

搜索摘录保留 URL、标题和发布日期。摘录不足时，应用可按需读取完整来源页面。新闻、时间、域名和语言过滤不受支持，应用会通过现有提示显示这些限制；结果数量在本地限制。服务错误会直接显示，不会自动切换服务商。

Parallel 仅支持服务端模式，包括后续研究。由于浏览器无法可靠设置项目的 User-Agent，静态部署和客户端服务商选择器不提供此选项。服务端请求遵循下方的出站代理设置。

#### 出站代理（仅服务端模式）

设置 `NUXT_PROXY_URL`，让服务端请求走代理：

```bash
NUXT_PROXY_URL=socks5h://user:pass@gate.example.com:7777
NUXT_NO_PROXY=localhost,127.0.0.1,::1
```

- 支持 `http`、`https`、`socks5`、`socks5h`、`socks`。
- `http(s)` 代理全覆盖：AI 服务商、Google PSE、you.com、Serply、Parallel，以及 Tavily、Firecrawl 和 CRW。
- `socks*` 代理覆盖 AI 服务商、Google PSE、you.com、Serply 和 Parallel。Tavily、Firecrawl 和 CRW 通过 Axios 直连。多数代理商同一网关的 `http://` 地址可用相同凭证，要全覆盖请用 `http://`。
- `NUXT_NO_PROXY` 支持 `*`、精确主机和父域名（`example.com` 同时匹配 `api.example.com`）。本地 AI 网关（Ollama、LiteLLM）和自托管抓取服务靠默认值保持直连。
- 未设置 `NUXT_PROXY_URL` 时，兼容标准的 `HTTP_PROXY` / `HTTPS_PROXY` / `NO_PROXY` 环境变量。
- 日志中的代理密码会自动脱敏。
- 客户端模式（浏览器）无法使用：浏览器没有 SOCKS 接口，请配置系统 / 浏览器代理。
- 凭证中的特殊字符需 URL 编码（`%` 写成 `%25`、`@` 写成 `%40`、`:` 写成 `%3A`）。
- `NUXT_PROXY_URL` 无效时服务端拒绝启动（fail-fast），不会静默直连。

#### 自托管部署使用代理（例如 Helodata）

如果服务器需要按地区出口或轮换出口 IP，可以把部署放在标准 HTTP/SOCKS5 代理后面。以 Helodata 为例：

```bash
# 全覆盖：AI + Google PSE + you.com + Tavily/Firecrawl
NUXT_PROXY_URL="http://YOUR_HELODATA_USERNAME:YOUR_HELODATA_PASSWORD@gate.helodata.io:7777"
# 或 SOCKS5：AI + Google PSE + you.com
# （Tavily/Firecrawl 会直连）
NUXT_PROXY_URL="socks5h://YOUR_HELODATA_USERNAME:YOUR_HELODATA_PASSWORD@gate.helodata.io:7777"
docker run -p 3000:3000 \
  -e NUXT_PUBLIC_SERVER_MODE=true \
  -e NUXT_AI_API_KEY=你的AI-API密钥 \
  -e NUXT_WEB_SEARCH_API_KEY=你的搜索API密钥 \
  -e NUXT_PROXY_URL="$NUXT_PROXY_URL" \
  anotia/deep-research-web:latest
```

凭证请到 [Helodata](https://helodata.com?ref=deepresearchwebui2) 控制台获取。地区、城市和粘性会话的用户名格式见 [Helodata 文档](https://docs.helodata.com/)。代理行为细节见 [出站代理（仅服务端模式）](#出站代理仅服务端模式)。

---

## 开发指南

### 环境配置

安装依赖：

```bash
pnpm install
```

### 开发模式

启动本地开发服务器（访问 http://localhost:3000）：

```bash
pnpm dev
```

### 生产构建

SSR 模式：

```bash
pnpm build
```

SSG 模式（静态部署）：

```bash
pnpm generate
```

本地预览生产构建：

```bash
pnpm preview
```

详见 [部署文档](https://nuxt.com/docs/getting-started/deployment)。

## 许可协议

MIT 协议

## Star History

[![Star History Chart](https://star-history.dera.page/svg?repos=AnotiaWang/deep-research-web-ui&type=Date)](https://star-history.dera.page/#AnotiaWang/deep-research-web-ui&Date)

## 鸣谢

本项目同时在 [AtomGit](https://atomgit.com/AnotiaWang/deep-research-web-ui) 托管（国内访问更稳定），感谢 AtomGit 提供托管服务。
