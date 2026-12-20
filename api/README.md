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
