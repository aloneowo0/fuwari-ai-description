# fuwari-AI

为 [Fuwari](https://github.com/saicaca/fuwari) 博客模板设计的构建时 AI 摘要插件。

通过 Cloudflare Workers AI 在 `astro build` 阶段自动为每篇文章生成中文摘要，写入 `frontmatter.aiSummary` 供前端渲染。支持图片多模态输入、MD5 缓存复用、自动域名发现，无需手动配置部署域名。

## 工作原理

```mermaid
flowchart TD
    A[Build 进行中] --> B[调用摘要插件]

    subgraph Plugin[摘要插件流程]
        B --> C[通过 API 获取 domain]
        C --> D[读取旧 markdown.json]
        D --> E["解析旧索引数据<br/>MD5 / description"]

        E --> F[遍历当前存在的文章]
        F --> G[读取当前文章并计算 MD5]
        G --> H[在旧 markdown.json 中查找相同 MD5]
        H --> I{是否找到匹配项}

        I -- 是 --> J["复用匹配项的 description<br/>写入新的 markdown.json"]
        I -- 否 --> K[跳过当前文章]

        J --> L{是否还有下一篇现有文章}
        K --> L

        L -- 是 --> F
        L -- 否 --> M[检查尚未写入的新文章]

        M --> N{是否存在新文章}
        N -- 是 --> O["读取新文章正文和图片<br/>加载摘要 Skills"]
        O --> P[调用 Gemma 4]
        P --> Q[生成 description]
        Q --> R["将文章信息、MD5 和 description<br/>写入新的 markdown.json"]
        R --> M

        N -- 否 --> S[保存新的 markdown.json]
    end

    S --> T[摘要插件结束]
    T --> U[继续 Build]
```

- **构建前**：`fetch-ai-cache.mjs` 通过 `wrangler whoami` + Cloudflare API 自动发现 workers.dev 域名，从已部署站点拉取上次构建的 `markdown.json` 缓存
- **构建中**：`remark-ai-summary.mjs` 对每篇文章计算 MD5，命中缓存直接复用 `description`，未命中则调用 Gemma 4 生成摘要
- **构建后**：`write-ai-cache.mjs` 将更新后的 `markdown.json` 复制到 `dist/`，随站点一起部署，供下次构建拉取

## 文件结构

```
fuwari-AI/
├── src/plugins/
│   └── remark-ai-summary.mjs    # 核心 remark 插件：MD5 匹配 + Gemma 4 调用
├── scripts/
│   ├── fetch-ai-cache.mjs       # 构建前：自动发现域名并拉取旧缓存
│   └── write-ai-cache.mjs       # 构建后：写回 dist/ 供下次构建使用
└── prompt.md                    # Gemma 4 系统提示词（摘要格式与字数约束）
```

## 快速开始

### 1. 复制文件到你的 Fuwari 项目

```sh
cp -r fuwari-AI/src/plugins/remark-ai-summary.mjs  your-blog/src/plugins/
cp -r fuwari-AI/scripts/                          your-blog/scripts/
cp fuwari-AI/prompt.md                             your-blog/
```

### 2. 注册插件

在 `astro.config.mjs` 中导入并注册：

```js
import { remarkAiSummary } from "./src/plugins/remark-ai-summary.mjs";

// 添加到 markdown.remarkPlugins 数组
remarkPlugins: [
    remarkMath,
    remarkReadingTime,
    remarkExcerpt,
    remarkAiSummary,           // ← 添加在这里
    remarkGithubAdmonitionsToDirectives,
    // ...
],
```

### 3. 修改构建脚本

在 `package.json` 的 `build` 脚本中接入缓存生命周期：

```json
{
  "scripts": {
    "build": "node scripts/fetch-ai-cache.mjs && astro build && pagefind --site dist && node scripts/write-ai-cache.mjs"
  }
}
```

### 4. 渲染摘要

在文章详情页（如 `src/pages/posts/[...slug].astro`）中读取并渲染：

```astro
---
const { remarkPluginFrontmatter } = await entry.render();
---
---
{remarkPluginFrontmatter.aiSummary && (
    <div class="card-base rounded-xl p-4 md:p-5 mb-6">
        <div class="flex items-center gap-1.5 mb-2 text-sm font-medium">
            <Icon name="material-symbols:auto-awesome-rounded" class="text-base text-[var(--primary)]" />
            <span>AI 摘要</span>
        </div>
        <div class="text-sm leading-relaxed">{remarkPluginFrontmatter.aiSummary}</div>
    </div>
)}
---
```

### 5. 配置环境变量

在 Workers Builds 的环境变量中配置：

| 变量名 | 说明 | 所需权限 |
|---|---|---|
| `CF_AI` | Cloudflare API Token，用于调用 Workers AI | `Workers AI:Edit` |
| `CLOUDFLARE_ACCOUNT_ID` | （可选）Cloudflare 账户 ID，不设则自动通过 `wrangler whoami` 获取 | — |

> [!IMPORTANT]
> 不要使用 `CLOUDFLARE_API_TOKEN` 作为变量名——它是 Wrangler 的保留环境变量，用于部署认证。AI 推理 token 必须使用独立的变量名 `CF_AI`，否则两者会冲突。

### 6. 更新 .gitignore

将缓存文件加入忽略：

```gitignore
# generated AI summary cache
markdown.json
```

## 配置参考

### markdown.json 格式

```json
{
  "prompt": {
    "name": "prompt.md",
    "md5": "d41d8cd98f00b204e9800998ecf8427e"
  },
  "articles": [
    {
      "name": "posts/your-article.md",
      "md5": "e10adc3949ba59abbe56e057f20f883e",
      "description": "文章讲述了……（50-120 字中文摘要）"
    }
  ]
}
```

- `prompt.name`：提示词文件名
- `prompt.md5`：提示词内容的 MD5 哈希，可用于判断提示词是否变更
- `articles[].name`：文章相对路径（相对于 `src/content/`）
- `articles[].md5`：原始 Markdown 文件内容 + `PROMPT_VERSION` 的 MD5 哈希
- `articles[].description`：AI 生成的摘要文本

### 插件参数

在 `remark-ai-summary.mjs` 顶部可调整：

| 参数 | 默认值 | 说明 |
|---|---|---|
| `AI_MODEL` | `@cf/google/gemma-4-26b-a4b-it` | Workers AI 模型 ID |
| `PROMPT_VERSION` | `gemma4-v1` | 递增此值可使所有旧缓存失效，重新生成摘要 |
| `MAX_CONCURRENT` | `1` | AI 请求并发数 |
| `REQUEST_TIMEOUT_MS` | `120000` | 单次请求超时（毫秒） |
| `MAX_IMAGES_PER_ARTICLE` | `4` | 每篇文章最多附带图片数 |
| `MAX_IMAGE_BYTES` | `2MB` | 单张图片大小上限 |
| `MAX_TOTAL_IMAGE_BYTES` | `6MB` | 所有图片总大小上限 |

### 提示词

编辑 `prompt.md` 自定义摘要风格。当前提示词要求：
- 50-120 字中文摘要
- 格式：`"文章讲述了" + 核心内容 + 总结性陈述`
- 第三人称，客观，保留关键数据与术语

修改提示词后，递增 `PROMPT_VERSION` 可强制所有文章重新生成。

## 技术细节

### 域名自动发现

`fetch-ai-cache.mjs` 无需硬编码域名，自动通过以下流程发现：

1. `wrangler whoami --json` 获取账户 ID
2. `wrangler auth token --json` 获取认证 token
3. `GET /accounts/{id}/workers/subdomain` 获取 workers.dev 子域名
4. 从 `wrangler.jsonc` 读取 worker 名称
5. 拼接 `https://{worker-name}.{subdomain}.workers.dev` 拉取旧缓存

### 关闭推理链

Gemma 4 是推理模型，默认会生成大量思考链 token（单篇可达 12000+ token，耗时 3 分钟以上）。插件通过 `chat_template_kwargs: { enable_thinking: false }` 关闭推理模式，单篇摘要降至约 4 秒。

### 缓存策略

- MD5 输入：**完整 Markdown 文件内容** + `PROMPT_VERSION`（非 AST 转换后的纯文本）
- 修改文章正文或提示词版本 → MD5 变化 → 重新生成
- 仅改 frontmatter（如修改 `tags`）不影响 MD5 → 不触发重新生成
- 首次部署或缓存拉取失败 → 使用空缓存，所有文章都会调用 AI

## 前置要求

- [Fuwari](https://github.com/saicaca/fuwari) 博客模板（或兼容的 Astro 博客）
- Cloudflare 账户，已启用 Workers AI
- [Wrangler](https://developers.cloudflare.com/workers/wrangler/) v4+ 已安装并认证
- Node.js 20+

## 许可

MIT