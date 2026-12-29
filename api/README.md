# 前后端契约：英语实践

这份文档是 `english/` 和 `api/` 之间唯一的约定。**两边都照着它写，谁都不许猜字段。**
以后改接口，先改这里，再改代码。

服务地址：`https://api.fanxiaodong.org`（Cloudflare Worker，记录必须**橙云**，见 `docs/ARCHITECTURE.md` 第五节）

---

## 状态生命周期

```
received → transcribing → reviewing → done
                                      ↘ failed
```

| 状态 | 含义 | 前端该显示什么 |
|---|---|---|
| `received` | 音频已存下，还没开始转写 | 「已收到，排队中」 |
| `transcribing` | 正在转文字 | 「转写中…」 |
| `reviewing` | 文字稿已出，正在生成指导意见 | 「正在准备反馈…」 |
| `done` | 全部完成 | 渲染文字稿 + 指导 |
| `failed` | 任一步失败 | 显示 `error.message`，不显示堆栈 |

`done` 之前，`result` 是 `null`；`failed` 时 `error` 一定有值。

---

## 1. 提交音频

```
POST /jobs
Content-Type: multipart/form-data
```

**请求字段**

| 字段 | 必填 | 说明 |
|---|---|---|
| `audio` | 是 | 音频文件。允许 `audio/webm`、`audio/mpeg`、`audio/mp4`、`audio/wav`、`audio/aac` |
| `duration` | 否 | 前端测到的时长（秒），服务端用它做限额校验 |
| `level` | 否 | 学习者自报水平，`beginner` / `intermediate` / `advanced`，影响反馈口径 |
| `prompt` | 否 | 要跟练的原句或场景描述，最长 500 字 |

**响应 `202 Accepted`**

```json
{
  "jobId": "j_01HZX8K2M4",
  "status": "received",
  "expiresAt": "2026-12-25T00:00:00Z",
  "limits": { "maxBytes": 20971520, "maxSeconds": 180 }
}
```

用 `202` 而不是 `200`，是明确告诉前端「我收下了但还没做完」——语义上区别于同步完成。

**错误**

| 状态码 | 场景 | `error.code` |
|---|---|---|
| `400` | 缺 `audio` 字段 / 类型不在白名单 | `unsupported_type` |
| `413` | 超过 20MB | `too_large` |
| `415` | Content-Type 不是 multipart | `bad_request` |
| `429` | 同一来源提交过快 | `rate_limited` |
| `503` | 上游 STT 暂时不可用 | `upstream_unavailable` |

错误响应统一形状：

```json
{ "error": { "code": "too_large", "message": "音频超过 20MB", "retryable": false } }
```

`retryable` 是给前端判断「要不要自动重试」用的，不要让前端猜。

---

## 2. 查询进度

```
GET /jobs/<jobId>
```

**响应 `200 OK`**

```json
{
  "jobId": "j_01HZX8K2M4",
  "status": "reviewing",
  "createdAt": "2026-12-18T10:00:00Z",
  "updatedAt": "2026-12-18T10:00:42Z",
  "result": null
}
```

完成时：

```json
{
  "jobId": "j_01HZX8K2M4",
  "status": "done",
  "result": {
    "transcript": "The meeting has been postponed to next Monday.",
    "duration": 6.4,
    "language": "en",
    "guidance": {
      "summary": "整体流畅，时态结构正确。",
      "points": [
        { "type": "pronunciation", "text": "postponed 的重音在第二个音节，你读成了第一个。" },
        { "type": "grammar", "text": "has been postponed 用得很准。" }
      ],
      "practice": ["postpone — /pəˈspoʊn/", "The flight was delayed."]
    },
    "provider": { "stt": "whisper-1", "review": "gpt-..." }
  }
}
```

**字段约定**

- `result.guidance.points[].type` 只能是 `pronunciation` / `grammar` / `vocabulary` / `fluency` / `confidence`。
  枚举固定下来，前端才能给不同类型配不同图标和颜色
- `points[].text` 是**给用户看的中文**，术语要翻译（写「重音」而不是 「stress」）
- `provider` 仅供排查，前端不要拿它做逻辑判断
- 作业结果保留 7 天，之后 `GET` 返回 `404 job_not_found`

---

## 3. 跨域（CORS）

站点在 `fanxiaodong.org`，API 在 `api.fanxiaodong.org`——**不同源**，浏览器会先发 `OPTIONS` 预检。
Worker 必须回应：

```
Access-Control-Allow-Origin: https://fanxiaodong.org
Access-Control-Allow-Methods: POST, GET, OPTIONS
Access-Control-Allow-Headers: Content-Type
Access-Control-Max-Age: 86400
```

**不能用 `*`**：一旦将来加鉴权头，`*` 会被浏览器拒绝。写死来源白名单，并且允许 `http://localhost` 以便本地开发。

---

## 4. 限额（第一天就要有）

这是公开接口，任何人 F12 就能看到地址并拿来刷。没有限额等于把自己的 STT 额度挂到公网。

| 项 | 默认 | 理由 |
|---|---|---|
| 单文件 | 20MB | 覆盖 3 分钟录音 |
| 时长 | 180 秒 | 超长的转写费用高、体验也差 |
| 每 IP 每天 | 20 次 | 个人练习够用，刷量不够用 |
| 全站每天 | 500 次 | 总费用封顶 |

限额值放 `wrangler.toml` 的 `[vars]`（非敏感），不硬编码在 JS 里。

---

## 5. 本地联调

```bash
cd api
cp .dev.vars.example .dev.vars   # 填入真实密钥
npx wrangler dev                  # 起在 http://localhost:8787
```

前端把 `english/app.js` 顶部的 `API_BASE` 改成 `http://localhost:8787` 即可联调。
`english/index.html` 里已经留了这个开关，**并且默认指向生产地址**——别忘了提交前改回来。

---

## 6. 评论区（发布功能配套）

正文是静态文件，评论是用户内容存 KV——两条线分开：评论服务挂了，帖子照样能看、能分享。

### 拉取评论

```
GET /comments?post=<slug>
```

**响应 `200 OK`**

```json
{
  "post": "comment-on-the-prototype",
  "count": 2,
  "comments": [
    { "id": "c_8f2k", "name": "小林", "text": "体能那个设计真坑，我输了才看懂。", "at": "2026-12-18T12:03:00Z" }
  ]
}
```

- 按时间正序（评论区惯例：老在上）
- 没有评论的帖子返回**空数组，不是 404**——「没人评论」和「帖子不存在」对前端是同一件事：都渲染空列表
- 单帖上限 200 条，超出淘汰最早的

### 发表评论

```
POST /comments
Content-Type: application/json

{ "post": "comment-on-the-prototype", "name": "小林", "text": "玩得挺上瘾。" }
```

**响应 `201 Created`**：`{ "id": "c_8f2k", "at": "…" }`

**错误**

| 状态码 | `error.code` | 场景 |
|---|---|---|
| `400` | `bad_comment` | 缺字段／超长（name ≤ 40，text ≤ 500） |
| `400` | `filtered` | 命中基础过滤（联系方式、链接堆砌）——提示语要让人知道改什么 |
| `429` | `rate_limited` | 每 IP 每天 30 条 |

### 设计约定

- **没有账号体系**：名字手填，只当署名不当身份。朋友小圈子的妥协，公开推广前需重做
- **删除靠人工**：站长用 `wrangler kv` 直改；量小不做后台，上后台是过度建设
- **防 XSS 两层**：后端剥尖括号；前端一律 `textContent` 渲染，永不 `innerHTML` 拼用户输入
- 评论 `Cache-Control: no-store`：刚发的刷新就该在

---

## 7. 发布（动态帖 · 浏览器里发文字+图+视频）

静态帖（`shares/p/<slug>/`）发布 = git 提交；动态帖走这一节的路由，正文存 KV、媒体存 R2，
**页面由服务端渲染**——爬虫不执行 JS，但它们读服务端吐出的 HTML，og 标签齐全，照样成分享卡片。

**不变量不变**：「正文只有我本人能发」。v1 没有账号体系，靠 `PUBLISH_SECRET` 令牌
（`npx wrangler secret put PUBLISH_SECRET` 注入，**不写进 wrangler.toml**——那文件在公开仓库里）。
compose 界面本身公开可访问，谁都能打开，没令牌发不出去。

### 发帖

```
POST /posts
Authorization: Bearer <PUBLISH_SECRET>
Content-Type: multipart/form-data

  post    = JSON 字符串 { title, summary?, body }
  images  = 0–4 个文件（image/jpeg|png|webp|gif，每张 ≤10MB）
  video   = 0–1 个文件（video/mp4|webm，≤100MB，可省略）
```

**响应 `201 Created`**

```json
{ "slug": "dzk3f9x-7aq2", "url": "https://api.fanxiaodong.org/p/dzk3f9x-7aq2", "images": 2, "video": true }
```

**错误**

| 状态码 | `error.code` | 场景 |
|---|---|---|
| `401` | `unauthorized` | 缺令牌 / 令牌不对 / 后端没配 secret |
| `400` | `bad_post` | post 字段不是 JSON / 标题或正文空 / 超长 |
| `400` | `unsupported_type` | 图片视频格式在白名单外 |
| `400` | `too_many` | 图片超过 4 张 |
| `413` | `too_large` | 单图 >10MB / 视频 >100MB（Workers 免费版请求体硬上限） |
| `415` | `bad_request` | 不是 multipart |
| `429` | `rate_limited` | 每 IP 每天 3 次（`POST_DAILY_PER_IP`） |

### 列表（feed 合并用）

```
GET /posts        →  { "posts": [ { slug, title, summary, date, video, images, href } ] }
```

- 新在前，上限 200 条（超出淘汰最早——与评论同一哲学：量小的站靠淘汰不靠后台）
- `no-store`：刚发的刷新就该在列表里
- 后端未部署时前端拉不到 → **静默降级**，静态列表照常渲染

### 帖子页（服务端渲染）

```
GET /p/<slug>     →  text/html（og:title/description/url/image 全部写死在响应里）
```

- 帖子一经发布**不可变**（v1 没有编辑/删除接口）→ `Cache-Control: public, max-age=3600` 放心缓存
- 评论区内置（同源，不需要 CORS），契约复用第 6 节
- 删除靠人工：`wrangler kv key delete --namespace-id <id> "posts:<slug>"`（同评论的「人工删」口径）

### 媒体

```
GET /media/<slug>/<file>
  file ∈ img_0..img_4.{jpg|jpeg|png|webp|gif} | video.{mp4|webm}
```

- 键 = `posts/<slug>/<file>`，slug 唯一 + 文件名定死 → **不可变**，`max-age=31536000, immutable`
- 支持 `Range` 透传（视频拖动进度条必需）；两段路径都过正则，`..` 没有生存空间
- 先写媒体后写记录：媒体失败 = 抛异常，记录不存在，列表不会出现「点进去图是 404」的半条帖

### 与 compose 界面的分工纪律

- 客户端校验（`shares/compose/compose.js` 的 `LIMITS`）**镜像**服务端 vars——两边不一致以服务端为准，
  但界面提前拦，不让用户拿 400 当提示。改服务端限额必须同步改 `LIMITS`
- 草稿只存文字（localStorage 配额装不下视频；硬塞的结果是配额写爆连文字一起丢）
- 后端连不上：明说 + 存文字草稿 + 声明媒体只活本次会话。**永不假装发布成功**

### 部署清单（整条后端一次走完，按顺序）

> 上一版这里只列了「发布这一路新增的部分」，漏了 KV namespace —— 而 `wrangler.toml`
> 里 `JOBS_KV.id` 现在是空字符串，照旧清单走到 deploy 会直接失败。改成完整有序的一份。

0. `wrangler login`（OAuth 浏览器授权。本机走代理，需先 `export https_proxy=http://127.0.0.1:60744`，
   wrangler 会自己识别并提示 "Proxy environment variables detected"）
1. `wrangler kv namespace create JOBS_KV` → 把返回的 `id` 填进 `api/wrangler.toml` 的
   `[[kv_namespaces]].id`（id 不是密钥，可以提交进公开仓库）
2. `wrangler r2 bucket create english-practice-audio`（英语实践的录音）
3. `wrangler r2 bucket create fanxiaodong-post-media`（发帖的图与视频，两桶分开是因为生命周期不同）
4. `wrangler secret put PUBLISH_SECRET`（自己生成一串随机长字符并存好 —— 它不进仓库、不进对话记录）
5. Cloudflare DNS：`api.fanxiaodong.org` 建记录并开**橙云 Proxied**
   （老规矩：灰云的请求绕过 Cloudflare，Worker 根本不会被触发；
   注意与站点 @/www 的**灰云**要求相反，这是逐记录的属性不是逐域名的）
6. `cd api && wrangler deploy`
7. ⚠️ 两个 wrangler 4.x 的静默陷阱（2026-12-29 部署时实测踩中）：
   - **所有 kv / r2 数据命令默认操作本地模拟层，必须加 `--remote`**。
     `wrangler r2 object delete` 不加 --remote 会对着 miniflare 本地状态报
     "Delete complete."（真桶纹丝不动）；`kv key delete` 同理。回执成功 ≠ 远端生效，
     **删完必须回查**（get 应 does not exist / Worker 路由应 404）
   - **`.gitignore` 不支持行尾注释**：写成 `pattern  # 注释` 时整行被当作模式、
     规则静默失效。密钥文件的忽略行必须让注释独立成行（本次差点把真令牌推进公开仓库）

8. 验证（全绿才算部署完成）：
   - `curl https://api.fanxiaodong.org/health` → 200 且回显 provider
   - `curl https://api.fanxiaodong.org/posts` → 200 `{"posts":[]}`（刚部署完是空列表，不是 404）
   - 不带令牌 `POST /posts` → **401**（这一条是验鉴权真的在生效，比前两条更要紧）
   - 用 compose 页发一条带图的真实帖子 → 打开返回的 `/p/<slug>` 看 og 与图片 → 发一条评论确认闭环
