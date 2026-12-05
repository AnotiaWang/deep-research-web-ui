# DeepFolio

**DeepFolio**（原 _Deep Research Web UI_）— **开源深度研究工作台**。从一个问题出发，边查证据边调整方向，最后得到一份可溯源、可修订的报告。

[English](README.md) · **中文**

在线演示：<a href="https://deep-research.ataw.top" target="_blank">https://deep-research.ataw.top</a> · [自行部署](#部署)

![DeepFolio 工作台](docs/screenshots/workspace-zh.png)

---

**赞助商**

<a href="https://mangoproxy.com/?utm_source=anotiawang&utm_medium=partner&utm_campaign=anotiawang_github" target="_blank">MangoProxy</a> 提供覆盖 200+ 地区的住宅、ISP、移动与数据中心代理，适用于网页抓取、自动化、SEO 及多账号管理。优惠码：`GITHUBISP` —— 静态 ISP 代理 8% 折扣。

<a href="https://mangoproxy.com/?utm_source=anotiawang&utm_medium=partner&utm_campaign=anotiawang_github" target="_blank">
<img width="300" alt="MangoProxy" src="https://github.com/user-attachments/assets/bef14f25-e95b-472a-985c-56ae7b116a10" />
</a>

---

## V2 新特性

- **按问题调整深度的自主研究智能体。** 简单事实先单路检索，证据充分就直接回答；复杂课题可以拆成多个方向并行检索，服务商支持时再按需精读关键网页。遇到影响研究方向的歧义，智能体会暂停并提问（`ask_user`）。智能体会判断搜索结果是否相关，并按服务商能力应用时间与来源条件；证据不足时，每项搜索任务可在本轮研究预算内改写重查一次。保存的引文会逐字对照检索内容，明确区分搜索摘要与网页正文。回复和报告可跟随提问语言，无法明确判断时沿用界面语言；检索语言可以单独设置。
- **研究中调整方向，研究后修订报告。** 可以随时添加、编辑或删除排队指令，等智能体在下一次规划节点采纳，也可立即打断当前步骤，保留已核验的证据。研究结束后，在同一线程继续追问补证，或只修订报告中指定的内容。报告从 `v1` 修订到 `v2` 后会高亮有改动的内容块，本轮结束后仍可切回历史版本。报告可下载为 Markdown，也可通过浏览器打印对话框存为 PDF。
- **聊天和报告都支持生成式界面。** 由 Vercel 的 [`json-render`](https://github.com/vercel-labs/json-render)（`@json-render/core` 和 `@json-render/vue`）驱动，流式呈现 KPI 指标卡、可排序对比表、纯 SVG 柱状图、折线图和展示构成占比的堆叠柱状图，以及时间线、优缺点分析卡和实体概览。点击 `[n]` 引用角标即可打开证据抽屉。导出 Markdown 时，图表数据与对比数据会自动转为标准 GFM 表格，其余卡片转换为可读的 Markdown，并保留引用。
- **实时研究图谱与 Editorial 工作台。** 在节点图上追踪检索、精读和已核验结论，选中节点即可在检查器中查看详情。界面可切换暖纸浅色或炭黑深色，支持 English、中文、한국어、Nederlands。两种运行模式都通过 IndexedDB v2 在本地保存研究线程，支持 JSON 备份与导入，并自动迁移可读取的 V1 历史；缺少原文摘录的历史结论会明确标注。
- **两种部署方式，同一套研究流程。** 客户端模式可纯静态部署，密钥保存在浏览器，浏览器直接调用服务商。服务端模式仍由浏览器管理线程、协调研究；无状态的 Nuxt/Nitro 服务通过 SSE 逐步执行，每个请求只负责一次模型回合或一次工具调用。密钥由环境变量托管，服务端会对待读取的 URL 做 SSRF 校验，进程并发超限时返回 HTTP `429`，并可设置访问密码。
- **原生工具优先，不兼容时自动切换 JSON。** 自动模式优先使用受支持模型的流式原生工具调用，已知不兼容的模型直接使用基于提示词的 JSON 模式。如果服务商在输出回复或工具调用前拒绝原生工具，智能体可以自动切换到 JSON 重试。

## 在一个线程中完成研究

1. 提出研究问题，例如「比较这两个项目最新的申请条件和费用」。如果范围有歧义，直接在当前线程回答智能体的澄清问题。
2. 查看实时更新的研究计划和图谱。需要缩小范围或优先查某个来源时，用**排队指令**调整正在进行的研究。
3. 点击聊天或报告里的引用，查看来源、检索时间和对应摘录，再结合上下文判断证据对结论的支撑程度。
4. 在同一线程追问或指定修改，例如「核对最新费用，只更新费用对比」。可在报告面板切换版本查看改动；新一轮研究被停止或失败时，仍可打开上一次保存的报告。

## 部署

使用静态托管且由用户自备密钥时，选择**客户端模式**。可运行 Nuxt/Nitro 且希望统一配置密钥时，选择**服务端模式**。两种模式均将对话历史保存在访问者自己的浏览器中。

### 一键部署

[EdgeOne Pages](https://edgeone.ai/products/pages) 托管客户端模式的静态产物：

[![Deploy with EdgeOne Pages](https://cdnstatic.tencentcs.com/edgeone/pages/deploy.svg)](https://edgeone.ai/pages/new?from=github&template=https://github.com/AnotiaWang/deepfolio&from=github)

[Railway](https://railway.com) 使用 `anotia/deepfolio:latest` 启动单个无状态服务，自带 HTTPS 域名和健康检查，默认使用客户端模式。要切换到服务端模式，在服务中添加相应的[环境变量](#环境变量配置)。

[![Deploy on Railway](https://railway.com/button.svg)](https://railway.com/deploy/deepfolio)

### 使用 Docker 部署服务端模式

将示例中的密钥和模型替换为你的服务商配置：

```bash
docker run -p 3000:3000 \
  -e NUXT_PUBLIC_SERVER_MODE=true \
  -e NUXT_AI_API_KEY=你的AI-API密钥 \
  -e NUXT_WEB_SEARCH_API_KEY=你的搜索API密钥 \
  -e NUXT_PUBLIC_AI_PROVIDER=openai-compatible \
  -e NUXT_PUBLIC_AI_MODEL=gpt-6-luna \
  -e NUXT_PUBLIC_WEB_SEARCH_PROVIDER=tavily \
  anotia/deepfolio:latest
```

也可以复制[配置模板](.env.example)，将 `NUXT_PUBLIC_SERVER_MODE` 设为 `true`，再填入服务商配置：

```bash
cp .env.example .env
# 启动容器前先编辑 .env。
docker run -p 3000:3000 --env-file .env anotia/deepfolio:latest
```

启动后访问 <http://localhost:3000>。服务端模式部署到公网时，请设置 `NUXT_ACCESS_PASSWORD`，只允许持有访问密码的用户使用你配置的服务商密钥。

### 使用 Docker 或静态托管部署客户端模式

启动已发布的镜像，打开 <http://localhost:3000>，然后在应用中填写服务商配置：

```bash
docker run -p 3000:3000 --name deepfolio -d anotia/deepfolio:latest
```

也可以从源码构建镜像：

```bash
git clone https://github.com/AnotiaWang/deepfolio
cd deepfolio
docker build -t deepfolio .
docker run -p 3000:3000 --name deepfolio -d deepfolio
```

如果不运行后端，执行 `pnpm generate` 并发布 `.output/public` 即可。服务商端点需要允许浏览器直连。服务端模式依赖 Nuxt/Nitro 运行时，无法在纯静态托管环境中使用。

## 支持的服务商

| 类型 | 支持的服务商 |
| --- | --- |
| AI | OpenAI 兼容端点（`openai-compatible`，包括通过自定义 API 地址接入的 [ApiSmart](https://www.apismart.ai)）、SiliconFlow（`siliconflow`）、302.AI（`302-ai`）、DeepSeek（`deepseek`）、OpenRouter（`openrouter`）、Requesty（`requesty`）、Ollama（`ollama`）、LiteLLM（`litellm`）。 |
| 联网搜索 | Tavily（`tavily`，每月 1,000 免费积分）、[Firecrawl](https://firecrawl.dev)（`firecrawl`，云服务或自托管）、fastCRW（`crw`，云服务或自托管）、Google PSE（`google-pse`）、You.com（`youcom`，免密钥可用）、[Serply](https://serply.io)（`serply`）、Parallel（`parallel`，免费免密钥，仅服务端模式）、[Keenable](https://keenable.ai)（`keenable`，可免密钥使用）、[Exa](https://exa.ai)（`exa`，仅服务端模式）、[WebRouter](https://github.com/Nimbleway/webrouter)（`webrouter`，可免密钥使用，仅服务端模式）。 |

### 服务配置与限制

- Tavily、Google PSE、You.com、Serply、Keenable 和 Exa 支持在 `NUXT_WEB_SEARCH_API_KEY` 中填写逗号分隔的多个密钥，以轮换使用，例如 `key1,key2,key3`。
- Google PSE 需要同时配置 `NUXT_WEB_SEARCH_API_KEY` 和 `NUXT_PUBLIC_GOOGLE_PSE_ID`。
- 使用自托管的 Firecrawl 时，通过 `NUXT_WEB_SEARCH_API_BASE` 指定接口地址。
- fastCRW（`crw`）是兼容 Firecrawl 的网页抓取工具，以单个二进制文件分发。默认云端地址为 `https://fastcrw.com/api`。将 fastCRW 密钥（`CRW_API_KEY`）填入 `NUXT_WEB_SEARCH_API_KEY`；自托管时通过 `NUXT_WEB_SEARCH_API_BASE` 指定服务地址。
- You.com（`youcom`）从 `NUXT_WEB_SEARCH_API_KEY` 读取密钥（可选，支持逗号分隔多密钥轮询）。未设置密钥时使用免密钥端点（每日配额有限）；可在 https://you.com/platform/api-keys 获取密钥。
- Serply（`serply`）通过 [Serply API](https://serply.io/docs) 返回 Google 网页和新闻结果，密钥从 `NUXT_WEB_SEARCH_API_KEY` 读取（支持逗号分隔多密钥轮询）。时间范围、新闻意图、语言和域名过滤会原生生效；明确的发布日期区间不会。
- Keenable（`keenable`）从 `NUXT_WEB_SEARCH_API_KEY` 读取密钥（可选，支持逗号分隔多密钥轮询）。未设置密钥时使用公共端点，每个 IP 每小时 1,000 次、每秒 10 次请求（[速率限制](https://docs.keenable.ai/rate-limits)）；在 https://docs.keenable.ai/api-keys 获取密钥可取消每小时上限。搜索会发送查询内容，页面读取会发送来源 URL；免密钥请求会记录查询或 URL、IP 地址和 User-Agent（[说明](https://docs.keenable.ai/authentication#try-it-without-a-key)）。时间范围、明确日期和单个域名会原生生效；新闻意图、多个域名和语言会作为限制提示。客户端模式和服务端模式均可使用，也可替代 Google PSE：Google 已表示现有 Custom Search JSON API 用户需在 2027 年 1 月 1 日前迁移（[说明](https://developers.google.com/custom-search/v1/overview)）。
- Exa（`exa`）仅支持服务端模式：官方 API 不为公网来源的 POST 响应返回 CORS 标头，浏览器无法读取响应。将 `NUXT_WEB_SEARCH_API_KEY` 设为一个 [API 密钥](https://dashboard.exa.ai/api-keys)，或填入多个以逗号分隔的密钥用于轮询。固定使用 `https://api.exa.ai`：`/search` 返回摘要片段，`/contents` 按需获取页面主要正文供精读。支持新闻、发布日期和多域名筛选；语言筛选会提示不支持。
- Ollama 默认 API Base 为 `http://localhost:11434/v1`。如果应用运行在 Docker 容器内，`localhost` 指向容器自身；若 Ollama 运行在宿主机或其他容器中，请将 `NUXT_AI_API_BASE` 设置为容器可访问的宿主机地址或 Docker 网络地址。
- 如果 Ollama 因上下文窗口较小（如 4K）而截断输入，请在 Ollama 服务端调大 `OLLAMA_CONTEXT_LENGTH`，或在模型的 Modelfile 中设置 `PARAMETER num_ctx`。DeepFolio 的「上下文长度」也应与实际窗口匹配。
- LiteLLM 默认 API Base 为 `http://localhost:4000/v1`。当代理未启用认证时，API 密钥可以留空；如果代理无法通过默认本地地址访问，请设置 `NUXT_AI_API_BASE`。
- Requesty 默认 API Base 为 `https://router.requesty.ai/v1`，模型 ID 使用 `provider/model` 格式，例如 `openai/gpt-6-luna`。

### AI API 协议

客户端模式可在设置中选择「API 协议」，服务端模式通过 `NUXT_PUBLIC_AI_PROTOCOL` 配置。支持以下取值：

- `auto`（默认）：使用 `openai-compatible` 连接 OpenAI 官方端点时，已识别的 GPT-5、GPT-6、`o3-pro` 和 Codex 模型 ID 会采用 Responses。其他配置沿用服务商的聊天接口。客户端设置会显示最终选择。
- `chat-completions`：沿用服务商的聊天接口。
- `responses`：使用 `/responses` 端点的 [Responses API](https://developers.openai.com/api/docs/guides/migrate-to-responses)。DeepFolio 在 `openai-compatible`、`litellm`、`302-ai`、`requesty` 和 `openrouter` 下提供此选项，实际端点和模型须支持 Responses。SiliconFlow、DeepSeek 和 Ollama 沿用各自现有接口。

如果浏览器因 CORS 限制而无法直连 OpenAI 官方 Responses API，请使用服务端模式，或改用明确允许浏览器请求的网关。

客户端模式下，DeepFolio 从 SiliconFlow 的 `/models` 仅获取聊天模型，向 302.AI 获取含自定义模型的 LLM 列表，也可手填模型 ID。选择 OpenRouter 模型后，设置会在有数据时显示服务商返回的上下文窗口、输出上限和推理支持信息。

### 模型推理强度与采样

新建客户端配置时，默认模型为 `gpt-6-luna`。服务端未指定模型时也使用此默认值。已保存的模型选择和服务端显式配置优先。使用其他服务商时，请填写对应的模型 ID。

推理强度可在客户端设置或服务端环境变量中配置。应用只在所选服务商和模型提供相应选项时发送显式强度。网关别名所支持的强度取决于实际部署的路由和上游模型。

采样温度为可选项。将客户端的「采样温度」留空，或在服务端不设置或留空 `NUXT_PUBLIC_AI_TEMPERATURE`，应用就会省略 `temperature`，使用服务商的默认值。如果模型支持，可明确填入 `0` 来沿用旧版 SDK 的默认行为。显式设置的值能否生效取决于服务商和模型。应用将 `top_p` 交由服务商决定。

Responses API 在支持时使用 `reasoning.effort` 和 `max_output_tokens`。下表中的各服务商请求字段适用于现有聊天接口。

在原生 DeepSeek API 中，`deepseek-flash` 对应 DeepSeek V4.1 Flash。Flash 和 V4 Pro 在思考模式下均忽略 `temperature`。Flash 的 `top_p` 仅在开启思考时生效，V4 Pro 的 `top_p` 仅在关闭思考时生效。 [DeepSeek 模型](https://api-docs.deepseek.com/zh-cn/quick_start/pricing/) · [DeepSeek 思考模式](https://api-docs.deepseek.com/zh-cn/guides/thinking_mode/)

| AI 服务商 | 推理强度与输出上限 |
| --- | --- |
| OpenAI compatible | 使用 `reasoning_effort`，已识别的 GPT-6 模型使用 `max_completion_tokens`。Luna 支持 `none`、`low`、`medium`、`high`、`xhigh`、`max`。GPT-6 Astra、GPT-6.2 Astra、GPT-6.1 Sol 和 GPT-6.2 Sol 要求启用推理。自定义端点和别名以其实际接口为准。 [OpenAI 模型指南](https://developers.openai.com/api/docs/guides/reasoning) |
| OpenRouter | 具备推理能力的模型使用 `reasoning.effort`，输出上限使用 `max_tokens`。可用强度取决于模型和路由。 [OpenRouter 推理文档](https://openrouter.ai/docs/guides/best-practices/reasoning-tokens) |
| Requesty | 使用 `reasoning_effort`，输出上限沿用 SDK 的格式。Requesty 转发模型支持的强度，例如 `openai/gpt-6-luna` 的 `max`，并可能将其他值映射为接近的强度。 [Requesty 推理文档](https://docs.requesty.ai/features/reasoning) |
| 302.AI | `gpt-6-luna` 提供 `low`、`medium`，o3、o3-mini 和 o4-mini 提供 `low`、`medium`、`high`。网关 Chat Completions 文档列出的输出上限字段为 `max_tokens`。 [Luna](https://302.ai/product/detail/openai-gpt-6-luna) · [Chat 接口](https://302ai-en.apifox.cn/api-207705102) · [o4 示例](https://302ai.apifox.cn/285584960e0) |
| DeepSeek | DeepSeek Flash 和 V4 Pro 使用 `thinking` 和 `reasoning_effort`，支持 `low`、`high`、`max`。选择 `none` 会通过 `thinking` 关闭推理。 [DeepSeek 思考模式](https://api-docs.deepseek.com/zh-cn/guides/thinking_mode/) |
| SiliconFlow | `Pro/deepseek-ai/DeepSeek-V4`、`deepseek-ai/DeepSeek-V4-Flash`、`Pro/zai-org/GLM-5.2` 提供 `high`、`max`。`max_tokens` 只计算可见输出。 [SiliconFlow Chat 接口](https://docs.siliconflow.cn/docs/api/chat-completions-post) |
| Ollama | 兼容的 `/v1` 版本使用 `reasoning_effort` 和 `max_tokens`。GPT-OSS 提供 `low`、`medium`、`high`。其他模型可能将强度解析为开关，也可能使用模型默认值。 [Ollama 兼容接口](https://docs.ollama.com/api/openai-compatibility) |
| LiteLLM | 使用 `reasoning_effort`，已识别的 GPT-6 模型使用 `max_completion_tokens`。LiteLLM 从 v1.101.0 起支持 Luna。自定义别名以网关部署和上游模型为准。 [LiteLLM GPT-6 文档](https://docs.litellm.ai/blog/gpt_6_sol_luna) |

### Parallel Search MCP（仅服务端模式）

在服务端部署中设置：

```bash
NUXT_PUBLIC_SERVER_MODE=true
NUXT_PUBLIC_WEB_SEARCH_PROVIDER=parallel
```

AI 服务商仍需按原有方式配置。Parallel 搜索无需 Parallel 账户或 API 密钥，不使用 `NUXT_WEB_SEARCH_API_KEY` 与 `NUXT_WEB_SEARCH_API_BASE`。未选择搜索服务商时仍默认使用 Tavily。

此服务商通过 `https://search.parallel.ai/mcp` 使用免费、受速率限制的 [Parallel Search MCP](https://docs.parallel.ai/integrations/mcp/search-mcp)。搜索会向 Parallel 发送查询与搜索目标；按需读取页面会发送来源 URL。同一次研究的调用共用一个随机会话 ID。请求使用 `deepfolio/<应用版本>` 作为 User-Agent，便于 Parallel 统计项目的总体使用量。请参阅 Parallel 的[客户条款](https://parallel.ai/customer-terms)与[隐私政策](https://parallel.ai/privacy-policy)。

公开的服务端部署共用一个出口 IP，因此所有用户共享匿名免费服务的速率限制。遇到限流时请降低并发数。

搜索摘录保留 URL、标题和发布日期。摘录不足时，应用可按需读取完整来源页面。新闻、时间、域名和语言过滤不受支持，应用会通过现有提示显示这些限制；结果数量在本地限制。服务错误会直接显示，不会自动切换服务商。

Parallel 仅支持服务端模式，包括后续研究。由于浏览器无法可靠设置项目的 User-Agent，静态部署和客户端服务商选择器不提供此选项。服务端请求遵循[出站代理设置](#出站代理仅服务端模式)。

### WebRouter（仅服务端模式）

[WebRouter](https://github.com/Nimbleway/webrouter) 是一个开源 Python 库，会把搜索和页面读取路由到它持有密钥的后端；没有任何密钥时也能通过免密钥后端工作。DeepFolio 通过 Streamable HTTP 连接你自行运行的 WebRouter MCP 服务器。在 DeepFolio 旁启动一个（需要 [uv](https://docs.astral.sh/uv/)）：

```bash
uvx --from "webrouter[mcp]" web-router-mcp --transport http
```

然后在服务端部署中设置：

```bash
NUXT_PUBLIC_SERVER_MODE=true
NUXT_PUBLIC_WEB_SEARCH_PROVIDER=webrouter
# 可选；以下为默认值
NUXT_WEB_SEARCH_API_BASE=http://127.0.0.1:8000/mcp
```

该服务器默认监听 `127.0.0.1:8000`。若需从其他主机或容器访问，请使用 `--host 0.0.0.0` 启动，并在 `WEB_ROUTER_MCP_TOKEN` 中设置令牌（未设置令牌时它拒绝监听回环地址以外的地址），然后把 `NUXT_WEB_SEARCH_API_BASE` 设为其地址、`NUXT_WEB_SEARCH_API_KEY` 设为同一令牌。

密钥只保存在 WebRouter 服务器上：没有密钥时，搜索和页面读取使用其免密钥后端；若该服务器环境中有服务商密钥（例如 `TAVILY_API_KEY` 或 `EXA_API_KEY`），则改用对应服务商并由其计费。搜索会把查询发送给实际处理的后端，页面读取会发送来源 URL。服务器选项请参阅 [WebRouter 文档](https://docs.webrouter.net/mcp-server)。

搜索结果保留 URL、标题和摘要，应用可按需读取完整来源页面。新闻、时间、域名和语言过滤不受支持，应用会通过现有提示显示这些限制；结果数量在本地限制。服务端请求遵循[出站代理设置](#出站代理仅服务端模式)；默认的 `NUXT_NO_PROXY` 会让回环地址上的 WebRouter 服务器直连。

## 环境变量配置

可从 [`.env.example`](.env.example) 开始配置。下表列的是未设置变量时应用采用的默认值；模板中的密钥、OpenAI API 地址及 Google PSE ID 为示例，请按部署需要替换或清空。

### 运行模式与超时

| 变量名 | 用途 | 默认值 |
| --- | --- | --- |
| `NUXT_PUBLIC_SERVER_MODE` | 在服务端执行模型回合与工具调用。 | `false` |
| `NUXT_ACCESS_PASSWORD` | 服务端受保护 API 的可选访问密码。 | 未设置 |
| `NUXT_AGENT_MAX_CONCURRENT_REQUESTS` | 单个服务端进程允许的智能体回合与工具请求并发总数。超限时在 SSE 开始前返回 HTTP `429`。 | `8` |
| `NUXT_PUBLIC_AGENT_TURN_TIMEOUT_MS` | 智能体回合超时（毫秒），两种模式均适用。 | `120000` |
| `NUXT_PUBLIC_AGENT_TOOL_TIMEOUT_MS` | 智能体工具请求超时（毫秒），两种模式均适用。 | `300000` |

### AI 服务商（服务端模式）

| 变量名 | 用途 | 默认值 |
| --- | --- | --- |
| `NUXT_PUBLIC_AI_PROVIDER` | [AI 服务商标识](#支持的服务商)。 | `openai-compatible` |
| `NUXT_PUBLIC_AI_PROTOCOL` | [AI API 协议](#ai-api-协议)：`auto`、`chat-completions` 或 `responses`。 | `auto` |
| `NUXT_PUBLIC_AI_MODEL` | 所选服务商的模型 ID。 | `gpt-6-luna` |
| `NUXT_PUBLIC_AI_REASONING_EFFORT` | 模型支持时可设置推理强度。 | 服务商默认值 |
| `NUXT_PUBLIC_AI_TEMPERATURE` | 可选的采样温度，须为非负有限数值，可以填 `0`。 | 服务商默认值 |
| `NUXT_PUBLIC_AI_CONTEXT_SIZE` | 模型上下文长度，以 token 计。 | `256000` |
| `NUXT_PUBLIC_AI_MAX_OUTPUT_TOKENS` | 单次输出 token 数上限，可选。是否计入推理 token 由服务商决定。 | 服务商默认值 |
| `NUXT_AI_API_KEY` | 仅服务端使用的 AI 服务商 API 密钥。 | 未设置 |
| `NUXT_AI_API_BASE` | 仅服务端使用，用于覆盖 AI 服务商的 API 基础地址。 | 服务商默认值 |

### 联网搜索服务商（服务端模式）

| 变量名 | 用途 | 默认值 |
| --- | --- | --- |
| `NUXT_PUBLIC_WEB_SEARCH_PROVIDER` | [联网搜索服务商标识](#支持的服务商)。 | `tavily` |
| `NUXT_PUBLIC_WEB_SEARCH_CONCURRENCY_LIMIT` | 调用服务商进行检索和读取来源的最大并发数，建议设为 `1` 至 `5`。 | `2` |
| `NUXT_PUBLIC_WEB_SEARCH_SEARCH_LANGUAGE` | 可选搜索语言：`en`、`zh`、`nl`、`ko` 或 `ja`。留空时由智能体选用合适的检索语言。 | 未设置 |
| `NUXT_PUBLIC_TAVILY_ADVANCED_SEARCH` | 启用 Tavily 高级搜索。 | `false` |
| `NUXT_PUBLIC_TAVILY_SEARCH_TOPIC` | Tavily 搜索主题：`general`、`news` 或 `finance`。 | `general` |
| `NUXT_PUBLIC_GOOGLE_PSE_ID` | Google 可编程搜索引擎 ID，使用 Google PSE 时必填。 | 未设置 |
| `NUXT_WEB_SEARCH_API_KEY` | 仅服务端使用的搜索 API 密钥。免密钥服务是否可填见上方说明。 | 未设置 |
| `NUXT_WEB_SEARCH_API_BASE` | 仅服务端使用，用于指定自托管 Firecrawl 或 fastCRW 的 API 基础地址。 | 服务商默认值 |

### 代理变量（服务端模式）

| 变量名           | 用途                                         | 默认值                    |
| ---------------- | -------------------------------------------- | ------------------------- |
| `NUXT_PROXY_URL` | 可选的出站 HTTP 或 SOCKS 代理地址。          | 未设置                    |
| `NUXT_NO_PROXY`  | 配置代理时需要直连的主机或域名，以逗号分隔。 | `localhost,127.0.0.1,::1` |

### API 访问控制

- Agent API 只在 `NUXT_PUBLIC_SERVER_MODE=true` 时可用。即使配置了 AI 密钥，未启用服务端模式时也会返回 `401`。访问状态探测与 Nuxt 静态图标可公开访问。
- 设置访问密码后，访问者须先输入密码。即使密码正确，服务端仍会拒绝 `Sec-Fetch-Site` 或 `Origin` 标记为跨来源的请求。如果反向代理改写 `Host`，请用 `X-Forwarded-Host` 转发原始主机名。
- 流式错误会在发送到浏览器前脱敏。对于 AI 服务商的 API 错误，客户端只会收到通用提示或 HTTP 状态，不会收到上游响应正文。

### 出站代理（仅服务端模式）

设置 `NUXT_PROXY_URL`，让服务端请求走代理：

```bash
NUXT_PROXY_URL=socks5h://user:pass@gate.example.com:7777
NUXT_NO_PROXY=localhost,127.0.0.1,::1
```

- 支持 `http`、`https`、`socks5`、`socks5h`、`socks`。
- `http(s)` 代理全覆盖：AI 服务商、Google PSE、You.com、Serply、Parallel、Keenable、Exa，以及 Tavily、Firecrawl 和 CRW。
- `socks*` 代理覆盖 AI 服务商、Google PSE、You.com、Serply、Parallel、Keenable 和 Exa。Tavily、Firecrawl 和 CRW 通过 Axios 直连。多数代理商同一网关的 `http://` 地址可用相同凭证，要全覆盖请用 `http://`。
- `NUXT_NO_PROXY` 支持 `*`、精确主机和父域名（`example.com` 同时匹配 `api.example.com`）。默认覆盖回环地址；若本地网关或自托管抓取服务使用其他主机名，可将其加入直连列表。
- 未设置 `NUXT_PROXY_URL` 时，兼容标准的 `HTTP_PROXY` / `HTTPS_PROXY` / `NO_PROXY` 环境变量。
- 日志中的代理密码会自动脱敏。
- 客户端模式不使用此配置。浏览器发出的请求可通过系统或浏览器代理转发。
- 凭证中的特殊字符需 URL 编码（`%` 写成 `%25`、`@` 写成 `%40`、`:` 写成 `%3A`）。
- `NUXT_PROXY_URL` 无效时服务端拒绝启动（fail-fast），不会静默直连。

### 代理配置示例：Helodata

如果服务器需要按地区出口或轮换出口 IP，可以把部署放在标准 HTTP/SOCKS5 代理后面。以 Helodata 为例：

```bash
# HTTP 代理覆盖全部服务商。
NUXT_PROXY_URL="http://YOUR_HELODATA_USERNAME:YOUR_HELODATA_PASSWORD@gate.helodata.io:7777"
# 如需 SOCKS5，将上面的 http:// 换为 socks5h://。
docker run -p 3000:3000 \
  -e NUXT_PUBLIC_SERVER_MODE=true \
  -e NUXT_AI_API_KEY=你的AI-API密钥 \
  -e NUXT_WEB_SEARCH_API_KEY=你的搜索API密钥 \
  -e NUXT_PROXY_URL="$NUXT_PROXY_URL" \
  anotia/deepfolio:latest
```

凭证请到 [Helodata](https://helodata.com?ref=deepresearchwebui2) 控制台获取。地区、城市和粘性会话的用户名格式见 [Helodata 文档](https://docs.helodata.com/)。代理行为细节见 [出站代理（仅服务端模式）](#出站代理仅服务端模式)。

## 本地开发

工作台基于 Nuxt 4、Vue 3、Nuxt UI 和 TypeScript。使用 pnpm 9 和 [`package.json`](package.json) 支持的 Node.js 版本：`^22.23.4`、`^24.22.1` 或 `>=26.12.1`。

```bash
pnpm install
pnpm dev
```

打开 <http://localhost:3000>。如需在本地以服务端模式运行，先将 `.env.example` 复制为 `.env`，填好配置后再启动 `pnpm dev`。

```bash
# 构建 Nuxt/Nitro 服务端产物：
pnpm build
# 或生成静态托管产物：
pnpm generate
# 在本地预览上一次生产构建：
pnpm preview
```

更多部署方式见 [Nuxt 部署指南](https://nuxt.com/docs/getting-started/deployment)。

## 许可协议

MIT 协议

## Star History

如果 DeepFolio 对你有帮助，欢迎[在 GitHub 点个 Star](https://github.com/AnotiaWang/deepfolio)。

[![Star History Chart](https://star-history.dera.page/svg?repos=AnotiaWang/deepfolio&type=Date)](https://star-history.dera.page/#AnotiaWang/deepfolio&Date)

## 鸣谢

本项目同时在 [AtomGit](https://atomgit.com/AnotiaWang/deep-research-web-ui) 托管（国内访问更稳定），感谢 AtomGit 提供托管服务。
