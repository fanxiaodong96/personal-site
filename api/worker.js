/**
 * 英语实践后端 · Cloudflare Worker
 *
 * 职责边界（见 docs/ARCHITECTURE.md 第二节）：
 *   1. 收下音频 → 存 R2（不进 Git 仓库）
 *   2. 建作业记录 → 存 KV
 *   3. 后台异步调 STT + LLM（ctx.waitUntil），请求本身立刻返回 202
 *   4. 前端轮询 KV 拿进度和结果
 *
 * 密钥只存在于本进程的运行环境（wrangler secret），永不下发给浏览器。
 * 契约见 api/README.md，字段不许偏离。
 */

const ALLOWED_ORIGINS = [
  "https://fanxiaodong.org",
  "https://www.fanxiaodong.org",
  "http://localhost:8787",
  "http://127.0.0.1:5500",
];

// 状态机：received → transcribing → reviewing → done | failed
const STATUS_FLOW = ["received", "transcribing", "reviewing", "done", "failed"];

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const cors = corsHeaders(request.headers.get("Origin"), env);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: cors });
    }

    try {
      if (url.pathname === "/jobs" && request.method === "POST") {
        return await createJob(request, env, ctx, cors);
      }
      if (url.pathname.startsWith("/jobs/") && request.method === "GET") {
        return await getJob(url.pathname.split("/")[2], env, cors);
      }
      // 评论区（契约见 README 第 6 节）：正文静态，评论存 KV，两条线互不依赖
      if (url.pathname === "/comments" && request.method === "GET") {
        return await getComments(url.searchParams.get("post"), env, cors);
      }
      if (url.pathname === "/comments" && request.method === "POST") {
        return await postComment(request, env, cors);
      }
      // 发布（动态帖，契约见 README 第 7 节）：写要令牌，读全公开 ——
      // 「正文只有我本人能发」这条不变量在浏览器路径上靠 PUBLISH_SECRET 维持，
      // 不靠隐藏页面（compose 页本身是公开的，谁都能打开，但没令牌发不出去）。
      if (url.pathname === "/posts" && request.method === "POST") {
        return await createPost(request, env, cors);
      }
      if (url.pathname === "/posts" && request.method === "GET") {
        return await listPosts(env, cors);
      }
      if (url.pathname.startsWith("/p/") && request.method === "GET") {
        return await servePost(decodeURIComponent(url.pathname.slice(3)), env, cors);
      }
      if (url.pathname.startsWith("/media/") && request.method === "GET") {
        return await serveMedia(url.pathname, request, env, cors);
      }
      if (url.pathname === "/health") {
        return json({ ok: true, providers: { stt: env.STT_PROVIDER, review: env.LLM_MODEL } }, 200, cors);
      }
      return json({ error: { code: "not_found", message: "没有这个接口", retryable: false } }, 404, cors);
    } catch (err) {
      // 不把 err.stack 传给用户：堆栈里可能带内部结构。只留一句可行动的话。
      console.error("unhandled", err && err.message);
      return json(
        { error: { code: "internal", message: "服务出了点问题，请稍后再试", retryable: true } },
        500,
        cors
      );
    }
  },
};

/* ------------------------------------------------------------------ 提交 */

async function createJob(request, env, ctx, cors) {
  const ct = request.headers.get("Content-Type") || "";
  if (!ct.includes("multipart/form-data")) {
    return json({ error: { code: "bad_request", message: "请用 multipart/form-data 上传", retryable: false } }, 415, cors);
  }

  const form = await request.formData();
  const audio = form.get("audio");
  if (!(audio instanceof File)) {
    return json({ error: { code: "unsupported_type", message: "缺少 audio 字段", retryable: false } }, 400, cors);
  }

  const maxBytes = Number(env.MAX_BYTES || 20 * 1024 * 1024);
  const maxSeconds = Number(env.MAX_SECONDS || 180);

  if (audio.size > maxBytes) {
    return json({ error: { code: "too_large", message: `音频超过 ${Math.round(maxBytes / 1048576)}MB`, retryable: false } }, 413, cors);
  }
  if (!isAllowedType(audio.type, env)) {
    return json(
      { error: { code: "unsupported_type", message: `不支持 ${audio.type || "这种"}格式`, retryable: false } },
      400,
      cors
    );
  }

  const duration = Number(form.get("duration")) || null;
  if (duration && duration > maxSeconds) {
    return json({ error: { code: "too_large", message: `时长超过 ${maxSeconds} 秒`, retryable: false } }, 413, cors);
  }

  // 限额：先按 IP 计数。没有这层，公开接口等于把 STT 额度挂到公网。
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  const quotaKey = `q:${ip}:${today()}`;
  const used = Number((await env.JOBS_KV.get(quotaKey)) || 0);
  if (used >= Number(env.DAILY_PER_IP || 20)) {
    return json({ error: { code: "rate_limited", message: "今天的练习次数用完了", retryable: true } }, 429, cors);
  }
  await env.JOBS_KV.put(quotaKey, String(used + 1), { expirationTtl: 86400 * 2 });

  const jobId = `j_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
  const audioKey = `audio/${new Date().getFullYear()}-${String(new Date().getMonth() + 1).padStart(2, "0")}/${jobId}.${ext(audio.type)}`;

  await env.AUDIO_BUCKET.put(audioKey, audio.stream(), {
    httpMetadata: { contentType: audio.type },
  });

  const job = {
    jobId,
    status: "received",
    audioKey,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    meta: {
      size: audio.size,
      mime: audio.type,
      duration,
      level: str(form.get("level")),
      prompt: str(form.get("prompt"), 500),
    },
    result: null,
    error: null,
  };
  await putJob(env, job);

  // 关键：响应先返回，重活在后台跑。同步等 STT 会让请求被浏览器/代理掐断。
  ctx.waitUntil(processJob(job, env));

  return json(
    { jobId, status: "received", expiresAt: expiresInDays(7), limits: { maxBytes, maxSeconds } },
    202,
    cors
  );
}

/* ------------------------------------------------------------------ 查询 */

async function getJob(jobId, env, cors) {
  if (!jobId) {
    return json({ error: { code: "not_found", message: "缺少 jobId", retryable: false } }, 404, cors);
  }
  const job = await getJobRecord(env, jobId);
  if (!job) {
    return json({ error: { code: "job_not_found", message: "作业不存在或已超过 7 天保留期", retryable: false } }, 404, cors);
  }
  // 只交前端需要的字段：audioKey、meta.prompt 之类不对外暴露
  return json(
    {
      jobId: job.jobId,
      status: job.status,
      createdAt: job.createdAt,
      updatedAt: job.updatedAt,
      result: job.result,
      error: job.error,
    },
    200,
    cors
  );
}

/* ------------------------------------------------------------------ 后台流水线 */

async function processJob(job, env) {
  try {
    await advance(env, job, "transcribing");
    const transcript = await transcribe(job, env);

    await advance(env, job, "reviewing");
    const guidance = await review(transcript, job, env);

    job.result = {
      transcript: transcript.text,
      duration: transcript.duration,
      language: transcript.language,
      guidance,
      provider: { stt: env.STT_PROVIDER, review: env.LLM_MODEL },
    };
    job.status = "done";
  } catch (err) {
    job.status = "failed";
    // 只存一句话原因。堆栈进 console，不进给用户的响应。
    job.error = { code: classify(err), message: safeMessage(err), retryable: true };
    console.error(`job ${job.jobId} failed:`, err && err.message);
  }
  job.updatedAt = new Date().toISOString();
  await putJob(env, job);
}

/**
 * 语音转文字。三家供应商（OpenAI Whisper / 阿里云 / 讯飞）都实现成同一个形状：
 *   返回 { text, duration, language }
 * 换供应商只改这一个函数，前端和契约都不动 —— 这就是 api/README.md 里字段固定的价值。
 *
 * 待接：env.WHISPER_API_KEY 之类通过 wrangler secret put 注入，不要写进 wrangler.toml。
 */
async function transcribe(job, env) {
  const provider = env.STT_PROVIDER || "stub";

  if (provider === "stub") {
    // 占位：让整条链路在没有密钥时也能跑通，便于先验证前端与状态机
    await sleep(1200);
    return {
      text: "（尚未接入语音转文字服务）这是一段占位文字稿，用于验证上传、轮询和渲染整条链路。",
      duration: job.meta.duration,
      language: "zh",
    };
  }

  const obj = await env.AUDIO_BUCKET.get(job.audioKey);
  if (!obj) throw new Error("audio_missing_in_bucket");

  const buf = await obj.arrayBuffer();
  const form = new FormData();
  form.append("file", new Blob([buf], { type: obj.httpMetadata?.contentType || "audio/webm" }), "audio." + ext(obj.httpMetadata?.contentType));
  if (job.meta.prompt) form.append("prompt", job.meta.prompt);

  // 例：OpenAI Whisper。密钥从 env 取，绝不出现在任何下发给浏览器的文件里。
  const res = await fetch("https://api.openai.com/v1/audio/transcriptions", {
    method: "POST",
    headers: { Authorization: `Bearer ${env.WHISPER_API_KEY}` },
    body: form,
  });
  if (!res.ok) throw new Error(`stt_upstream_${res.status}`);
  const data = await res.json();
  return { text: data.text || "", duration: job.meta.duration, language: data.language || "en" };
}

/**
 * 生成指导意见。输出必须符合契约里的 points[].type 枚举。
 */
async function review(transcript, job, env) {
  const provider = env.LLM_MODEL;
  if (!provider || provider === "stub") {
    await sleep(800);
    return {
      summary: "（占位反馈）尚未接入大模型。整段发音清晰，节奏自然。",
      points: [
        { type: "fluency", text: "语速平稳，没有明显卡顿。" },
        { type: "confidence", text: "接入模型后这里会给出具体的音素问题。" },
      ],
      practice: ["把要练的句子读三遍，录下来对比。"],
    };
  }

  const system =
    "你是英语口语教练。用户给出一段练习录音的转写文本，你要用中文给出可执行的反馈。" +
    "只返回 JSON，形状严格为：" +
    '{"summary":string,"points":[{"type":"pronunciation|grammar|vocabulary|fluency|confidence","text":string}],"practice":[string]}。' +
    "points 最多 5 条，每条必须指出具体位置，不要写泛泛的鼓励。";

  const res = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: { Authorization: `Bearer ${env.LLM_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      model: provider,
      temperature: 0.3,
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: system },
        {
          role: "user",
          content: JSON.stringify({
            level: job.meta.level || "intermediate",
            target_prompt: job.meta.prompt || "",
            transcript: transcript.text,
          }),
        },
      ],
    }),
  });
  if (!res.ok) throw new Error(`llm_upstream_${res.status}`);

  const parsed = JSON.parse((await res.json()).choices[0].message.content);
  return normalizeGuidance(parsed);
}

/** 模型输出不可信，进契约前先洗一遍：枚举外的类型丢掉，超长文本截断。 */
function normalizeGuidance(g) {
  const TYPES = ["pronunciation", "grammar", "vocabulary", "fluency", "confidence"];
  return {
    summary: str(g && g.summary, 300),
    points: Array.isArray(g && g.points)
      ? g.points
          .filter((p) => p && TYPES.includes(p.type) && typeof p.text === "string")
          .slice(0, 5)
          .map((p) => ({ type: p.type, text: str(p.text, 400) }))
      : [],
    practice: Array.isArray(g && g.practice) ? g.practice.map((x) => str(x, 200)).slice(0, 6) : [],
  };
}

/* ------------------------------------------------------------------ 评论区 */

const COMMENT_MAX = 200;            // 单帖上限，超出淘汰最早的
const NO_STORE = { "Cache-Control": "no-store" }; // 刚发的评论刷新就该在

async function getComments(slug, env, cors) {
  if (!slug || !/^[a-z0-9-]{1,80}$/.test(slug)) {
    return json({ error: { code: "bad_comment", message: "帖子标识不合法", retryable: false } }, 400, { ...cors, ...NO_STORE });
  }
  const list = await readComments(env, slug);
  return json({ post: slug, count: list.length, comments: list }, 200, { ...cors, ...NO_STORE });
}

async function postComment(request, env, cors) {
  let body;
  try {
    body = await request.json();
  } catch (e) {
    return json({ error: { code: "bad_comment", message: "请提交 JSON（application/json）", retryable: false } }, 400, cors);
  }

  const slug = typeof body.post === "string" ? body.post : "";
  if (!/^[a-z0-9-]{1,80}$/.test(slug)) {
    return json({ error: { code: "bad_comment", message: "帖子标识不合法", retryable: false } }, 400, cors);
  }

  // 长度：name 只当署名，text 限 500 字 —— 长评去发帖，不在评论区
  const name = sanitize(str(body.name, 40).trim() || "匿名");
  const text = sanitize(str(body.text, 500).trim());
  if (!text) {
    return json({ error: { code: "bad_comment", message: "评论内容是空的", retryable: false } }, 400, cors);
  }

  // 基础过滤：联系方式和链接堆砌。不是审核替代品，是给刷广告墙添堵的第一道。
  if (/[<>]|(https?:\/\/|www\.)|(\S+@\S+)|(\d{9,})|(微信|QQ群|加我|代练|兼职|博彩)/i.test(text)) {
    return json(
      { error: { code: "filtered", message: "评论里不能带链接、联系方式或成串数字。说人话就好。", retryable: false } },
      400,
      cors
    );
  }

  // 限额：公开评论区第一天就要有，不然会被当广告墙刷
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  const quotaKey = `cq:${ip}:${today()}`;
  const used = Number((await env.JOBS_KV.get(quotaKey)) || 0);
  if (used >= Number(env.DAILY_PER_IP_COMMENTS || 30)) {
    return json({ error: { code: "rate_limited", message: "今天评论次数用完了，明天请早", retryable: true } }, 429, cors);
  }

  const list = await readComments(env, slug);
  const item = { id: "c_" + crypto.randomUUID().replace(/-/g, "").slice(0, 8), name, text, at: new Date().toISOString() };
  list.push(item);
  if (list.length > COMMENT_MAX) list.splice(0, list.length - COMMENT_MAX); // 淘汰最早的

  await env.JOBS_KV.put(`comments:${slug}`, JSON.stringify(list), { expirationTtl: 60 * 60 * 24 * 365 });
  await env.JOBS_KV.put(quotaKey, String(used + 1), { expirationTtl: 86400 * 2 });

  return json({ id: item.id, at: item.at }, 201, cors);
}

async function readComments(env, slug) {
  const raw = await env.JOBS_KV.get(`comments:${slug}`);
  if (!raw) return [];
  try {
    const list = JSON.parse(raw);
    return Array.isArray(list) ? list : [];
  } catch (e) {
    return []; // 脏数据当没有，不让它炸掉整个读路径
  }
}

/** 剥尖括号：后端这道是兜底，前端还有一层 textContent。两道都不信任对方。 */
function sanitize(s) {
  return s.replace(/[<>]/g, "").slice(0, 500);
}

/* ------------------------------------------------------------------ 存储与工具 */

const putJob = (env, job) => env.JOBS_KV.put(`job:${job.jobId}`, JSON.stringify(job), { expirationTtl: 60 * 60 * 24 * 7 });
const getJobRecord = async (env, id) => {
  const raw = await env.JOBS_KV.get(`job:${id}`);
  return raw ? JSON.parse(raw) : null;
};
async function advance(env, job, status) {
  if (!STATUS_FLOW.includes(status)) throw new Error(`bad_status:${status}`);
  job.status = status;
  job.updatedAt = new Date().toISOString();
  await putJob(env, job);
}

const isAllowedType = (mime, env) =>
  (env.ALLOWED_MIME || "audio/webm,audio/mpeg,audio/mp4,audio/wav,audio/aac").split(",").includes(mime);

const ext = (mime) => ({ "audio/webm": "webm", "audio/mpeg": "mp3", "audio/mp4": "m4a", "audio/wav": "wav", "audio/aac": "aac" })[mime] || "bin";
const str = (v, max = 500) => (typeof v === "string" ? v.slice(0, max) : "");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const today = () => new Date().toISOString().slice(0, 10);
const expiresInDays = (d) => new Date(Date.now() + d * 86400000).toISOString();

// 上游错误码 → 契约里的分类。前端靠 retryable 判断要不要自动重试。
function classify(err) {
  const m = String(err && err.message);
  if (/stt_upstream_429|llm_upstream_429/.test(m)) return "rate_limited";
  if (/stt_upstream|llm_upstream/.test(m)) return "upstream_error";
  if (m === "audio_missing_in_bucket") return "storage_error";
  return "processing_failed";
}
function safeMessage(err) {
  const m = String(err && err.message);
  if (m.includes("429")) return "上游服务繁忙，请稍后再试";
  if (m.includes("audio_missing")) return "音频读取失败，请重新上传";
  return "处理失败，请重试或换一段音频";
}

function json(body, status, cors) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json; charset=utf-8", ...cors } });
}

function corsHeaders(origin, env) {
  const extra = (env.EXTRA_ORIGINS || "").split(",").filter(Boolean);
  const allow = origin && (ALLOWED_ORIGINS.includes(origin) || extra.includes(origin)) ? origin : ALLOWED_ORIGINS[0];
  return {
    // 不用 *：将来加鉴权头时浏览器会拒绝 *。写死白名单。
    "Access-Control-Allow-Origin": allow,
    "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
    // Authorization 是发布接口（POST /posts）加的：没有它预检就会拦掉带令牌的请求
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Access-Control-Max-Age": "86400",
  };
}

/* ------------------------------------------------------------------ 发布（动态帖） */
/**
 * 浏览器发帖的后端。与静态帖的分工（docs/ARCHITECTURE.md 第三节）：
 *   静态帖 = 仓库文件，og 写死，发布 = git push；
 *   动态帖 = KV 记录 + R2 媒体，发布 = 这个接口，og 由服务端渲染 ——
 *   爬虫不执行 JS，但它们读的是服务端吐出的 HTML，所以动态帖照样能分享成卡片。
 *
 * 不变量：「正文只有我本人能发」。靠 Bearer PUBLISH_SECRET（wrangler secret），
 * 没有账号体系前的 v1 本地账号口径：令牌只有我持有。
 */

const SLUG_RE = /^[a-z0-9-]{1,80}$/;
const MEDIA_FILE_RE = /^(img_[0-4]|video)\.(jpg|jpeg|png|webp|gif|mp4|webm)$/;
export const POST_MIME_IMG = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "image/gif": "gif" };
export const POST_MIME_VIDEO = { "video/mp4": "mp4", "video/webm": "webm" };

export function slugOk(slug) {
  return typeof slug === "string" && SLUG_RE.test(slug);
}

/** 动态帖标识：d<base36 时间戳>-<4 位随机>。不从标题取词 —— 中文标题转不出稳定 ASCII slug。 */
export function newSlug(nowMs = Date.now(), rnd = () => Math.random()) {
  const tail = Array.from({ length: 4 }, () => "abcdefghijklmnopqrstuvwxyz0123456789"[Math.floor(rnd() * 36)]).join("");
  return `d${nowMs.toString(36)}-${tail}`;
}

/** 字段校验与清洗。返回 {ok, errors, clean}；clean 里是截断后的安全值。 */
export function validatePostFields(raw, env = {}) {
  const errors = [];
  const maxBody = Number(env.POST_MAX_BODY || 20000);
  const title = str(raw && raw.title, 80).trim();
  const summary = str(raw && raw.summary, 200).trim();
  const body = str(raw && raw.body, maxBody);
  if (!title) errors.push("标题不能为空");
  if (!body.trim()) errors.push("正文不能为空");
  if (errors.length) return { ok: false, errors, clean: null };
  return { ok: true, errors: [], clean: { title, summary: summary || body.slice(0, 120).replace(/\s+/g, " "), body } };
}

export function escHtml(s) {
  return String(s)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

/** 正文渲染：空行分段、段内换行 <br>，全部内容转义 —— 正文是我的可信内容，但仍不裸拼 HTML。 */
export function renderBodyHtml(body) {
  return String(body)
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => `<p>${escHtml(p).replace(/\n/g, "<br>")}</p>`)
    .join("\n");
}

/** 媒体文件名合法性：/media/<slug>/<file> 两段都验，路径里没有 .. 的空间。 */
export function mediaKeyOk(pathname) {
  const m = /^\/media\/([^/]+)\/([^/]+)$/.exec(pathname || "");
  if (!m) return null;
  const slug = decodeURIComponent(m[1]), file = decodeURIComponent(m[2]);
  if (!slugOk(slug) || !MEDIA_FILE_RE.test(file)) return null;
  return { slug, file, key: `posts/${slug}/${file}` };
}

/** 服务端渲染帖子页。og 标签写死在返回的 HTML 里 —— 这就是爬虫要的「静态」。 */
export function buildPostPage(rec, env = {}) {
  const apiBase = `https://${env.POST_HOST || "api.fanxiaodong.org"}`;
  const url = `${apiBase}/p/${rec.slug}`;
  const cover = rec.images && rec.images[0] ? `${apiBase}/media/${rec.slug}/${rec.images[0]}` : "";
  const ogImg = cover ? `<meta property="og:image" content="${escHtml(cover)}">\n  <meta name="twitter:card" content="summary_large_image">` : `<meta name="twitter:card" content="summary">`;
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta property="og:type" content="article">
  <meta property="og:site_name" content="fanxiaodong.org">
  <meta property="og:title" content="${escHtml(rec.title)}">
  <meta property="og:description" content="${escHtml(rec.summary)}">
  <meta property="og:url" content="${escHtml(url)}">
  <meta property="article:published_time" content="${escHtml(rec.date)}">
  ${ogImg}
  <title>${escHtml(rec.title)} · fanxiaodong.org</title>
  <style>
    /* 独立域名页不引站内 CSS（跨源没必要）；样式自足、移动优先 */
    body { font: 16px/1.75 -apple-system, "PingFang SC", sans-serif; margin: 0; color: #222; background: #fafbfd; }
    main { max-width: 680px; margin: 0 auto; padding: 24px 16px 48px; }
    h1 { font-size: 1.5rem; line-height: 1.4; margin: 0 0 4px; }
    time, .crumb { color: #777; font-size: .85rem; }
    .media { display: grid; gap: 10px; margin: 18px 0; }
    .media img { max-width: 100%; border-radius: 10px; display: block; }
    video { max-width: 100%; border-radius: 10px; display: block; }
    #comments { margin-top: 32px; border-top: 1px solid #e3e8ef; padding-top: 18px; }
    #comments li { list-style: none; margin: 8px 0; padding: 8px 10px; background: #fff; border-radius: 8px; }
    #comments ul { padding: 0; margin: 0; }
    #comments input, #comments textarea { width: 100%; box-sizing: border-box; margin: 4px 0; padding: 8px; border: 1px solid #d5dbe4; border-radius: 8px; font: inherit; }
    #comments button { padding: 8px 16px; border: 0; border-radius: 8px; background: #2c5f8a; color: #fff; font: inherit; }
    footer { margin-top: 36px; color: #777; font-size: .85rem; }
  </style>
</head>
<body>
  <main>
    <p class="crumb"><a href="https://fanxiaodong.org/shares/">发布</a> · 在线帖</p>
    <h1>${escHtml(rec.title)}</h1>
    <time datetime="${escHtml(rec.date.slice(0, 10))}">${escHtml(rec.date.slice(0, 10))}</time>
    ${renderBodyHtml(rec.body)}
    ${rec.images && rec.images.length ? `<div class="media">${rec.images.map((f) => `<img src="${escHtml(apiBase + "/media/" + rec.slug + "/" + f)}" alt="">`).join("")}</div>` : ""}
    ${rec.video ? `<div class="media"><video controls preload="metadata" src="${escHtml(apiBase + "/media/" + rec.slug + "/" + rec.video)}"></video></div>` : ""}
    <section id="comments">
      <h2>评论 · <span data-count>…</span></h2>
      <ul data-list></ul>
      <form>
        <input name="name" maxlength="40" placeholder="署名（可空）">
        <textarea name="text" maxlength="500" rows="2" placeholder="说点什么（500 字内，别带链接）"></textarea>
        <button type="submit">发表</button>
        <p data-status class="hint"></p>
      </form>
    </section>
    <footer>来自 <a href="https://fanxiaodong.org">fanxiaodong.org</a> · 这条帖子存在云上，不在 Git 里</footer>
    <script>
      /* 评论区：与静态帖的 comments.js 同一套契约，同源所以不需要 CORS。
         拉不到就明说，不装成「还没有评论」—— 后端缺席是常态（尚未部署）直到上线那天。 */
      (function () {
        var slug = ${JSON.stringify(rec.slug)};
        var list = document.querySelector("[data-list]"), cnt = document.querySelector("[data-count]"),
            st = document.querySelector("[data-status]"), form = document.querySelector("#comments form");
        load();
        function load() {
          fetch("/comments?post=" + encodeURIComponent(slug), { cache: "no-store" })
            .then(function (r) { if (!r.ok) throw new Error(r.status); return r.json(); })
            .then(function (d) { render(d.comments || []); })
            .catch(function () { cnt.textContent = "评论服务连不上"; st.textContent = "正文不受影响。"; });
        }
        function render(cs) {
          list.innerHTML = "";
          cnt.textContent = cs.length ? cs.length + " 条" : "还没有人评论";
          cs.forEach(function (c) {
            var li = document.createElement("li");
            var b = document.createElement("strong"); b.textContent = c.name;
            li.appendChild(b); li.appendChild(document.createTextNode(" · " + c.text));
            list.appendChild(li);
          });
        }
        form.addEventListener("submit", function (e) {
          e.preventDefault();
          var fd = new FormData(form);
          fetch("/comments", { method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ post: slug, name: fd.get("name"), text: fd.get("text") }) })
            .then(function (r) { return r.json().then(function (d) { return { ok: r.ok, d: d }; }); })
            .then(function (x) {
              if (!x.ok) { st.textContent = (x.d.error && x.d.error.message) || "发送失败"; return; }
              st.textContent = "发出了"; form.reset(); load();
            })
            .catch(function () { st.textContent = "评论服务连不上"; });
        });
      })();
    </script>
  </main>
</body>
</html>`;
}

async function createPost(request, env, ctx, cors) {
  // 鉴权在一切之前：不鉴权等于把「谁能发帖」交给全网
  const auth = request.headers.get("Authorization") || "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  if (!env.PUBLISH_SECRET || token !== env.PUBLISH_SECRET) {
    return json({ error: { code: "unauthorized", message: "发布需要令牌（站长本地持有）。界面可以随便打开，发不出去。", retryable: false } }, 401, cors);
  }

  const ct = request.headers.get("Content-Type") || "";
  if (!ct.includes("multipart/form-data")) {
    return json({ error: { code: "bad_request", message: "请用 multipart/form-data 提交", retryable: false } }, 415, cors);
  }

  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  const quotaKey = `pq:${ip}:${today()}`;
  const used = Number((await env.JOBS_KV.get(quotaKey)) || 0);
  if (used >= Number(env.POST_DAILY_PER_IP || 3)) {
    return json({ error: { code: "rate_limited", message: "今天发布次数用完了（个人站没必要更多）", retryable: true } }, 429, cors);
  }

  const form = await request.formData();
  let rawMeta;
  try { rawMeta = JSON.parse(str(form.get("post"), 64 * 1024)); }
  catch (e) { return json({ error: { code: "bad_post", message: "post 字段必须是 JSON", retryable: false } }, 400, cors); }

  const v = validatePostFields(rawMeta, env);
  if (!v.ok) return json({ error: { code: "bad_post", message: v.errors.join("；"), retryable: false } }, 400, cors);

  const maxImgBytes = Number(env.POST_MAX_IMAGE_MB || 10) * 1048576;
  const maxVidBytes = Number(env.POST_MAX_VIDEO_MB || 100) * 1048576;
  const maxImages = Number(env.POST_MAX_IMAGES || 4);

  const imgs = form.getAll("images").filter((x) => x instanceof File);
  if (imgs.length > maxImages) {
    return json({ error: { code: "too_many", message: `图片最多 ${maxImages} 张`, retryable: false } }, 400, cors);
  }
  const video = form.get("video");
  if (video !== null && !(video instanceof File)) {
    return json({ error: { code: "bad_post", message: "video 字段必须是文件", retryable: false } }, 400, cors);
  }

  const images = [];
  for (let i = 0; i < imgs.length; i++) {
    const f = imgs[i];
    const e2 = POST_MIME_IMG[f.type];
    if (!e2) return json({ error: { code: "unsupported_type", message: `图片不支持 ${f.type || "这种格式"}`, retryable: false } }, 400, cors);
    if (f.size > maxImgBytes) return json({ error: { code: "too_large", message: `第 ${i + 1} 张图超过 ${env.POST_MAX_IMAGE_MB || 10}MB`, retryable: false } }, 413, cors);
    images.push(`img_${i}.${e2}`);
  }
  let videoFile = null;
  if (video && video.size > 0) {
    const e2 = POST_MIME_VIDEO[video.type];
    if (!e2) return json({ error: { code: "unsupported_type", message: `视频不支持 ${video.type || "这种格式"}`, retryable: false } }, 400, cors);
    if (video.size > maxVidBytes) return json({ error: { code: "too_large", message: `视频超过 ${env.POST_MAX_VIDEO_MB || 100}MB`, retryable: false } }, 413, cors);
    videoFile = `video.${e2}`;
  }

  const slug = newSlug();
  // 先写媒体再写记录：媒体失败 = 抛异常，记录不存在，列表不会出现半条帖。
  // 反过来（先记录后媒体）会留下「点进去图是 404」的残帖 —— 顺序即事务边界。
  for (let i = 0; i < imgs.length; i++) {
    await env.POST_MEDIA.put(`posts/${slug}/${images[i]}`, imgs[i].stream(), { httpMetadata: { contentType: imgs[i].type } });
  }
  if (videoFile) {
    await env.POST_MEDIA.put(`posts/${slug}/${videoFile}`, video.stream(), { httpMetadata: { contentType: video.type } });
  }

  const rec = {
    slug, ...v.clean,
    images, video: videoFile,
    date: new Date().toISOString(),
  };
  await env.JOBS_KV.put(`posts:${slug}`, JSON.stringify(rec));

  // 索引：列表页与 feed.js 合并用。上限 200 条，超出淘汰最早 —— 与评论上限同一哲学：
  // 量小的个人站，靠淘汰而不是靠后台管理。
  const idxRaw = await env.JOBS_KV.get("posts:__index__");
  let idx = [];
  try { idx = JSON.parse(idxRaw) || []; } catch (e) { idx = []; }
  idx.unshift({ slug, title: rec.title, summary: rec.summary, date: rec.date.slice(0, 10), hasMedia: images.length > 0 || !!videoFile, video: !!videoFile, images: images.length });
  if (idx.length > 200) idx.length = 200;
  await env.JOBS_KV.put("posts:__index__", JSON.stringify(idx));

  await env.JOBS_KV.put(quotaKey, String(used + 1), { expirationTtl: 86400 * 2 });

  const host = env.POST_HOST || "api.fanxiaodong.org";
  return json({ slug, url: `https://${host}/p/${slug}`, images: rec.images.length, video: !!videoFile }, 201, cors);
}

async function listPosts(env, cors) {
  const raw = await env.JOBS_KV.get("posts:__index__");
  let idx = [];
  try { idx = JSON.parse(raw) || []; } catch (e) { idx = []; }
  const host = env.POST_HOST || "api.fanxiaodong.org";
  return json({ posts: idx.map((x) => ({ ...x, href: `https://${host}/p/${x.slug}` })) }, 200, { ...cors, ...NO_STORE });
}

async function servePost(slug, env, cors) {
  if (!slugOk(slug)) {
    return new Response("帖子标识不合法", { status: 400, headers: { "Content-Type": "text/plain; charset=utf-8", ...cors } });
  }
  const raw = await env.JOBS_KV.get(`posts:${slug}`);
  if (!raw) {
    return new Response("<!doctype html><meta charset=utf-8><title>没有了这条</title><p style='font:16px sans-serif;padding:24px'>这条帖子不存在，或已被删除。<a href=https://fanxiaodong.org/shares/>回发布页</a>", { status: 404, headers: { "Content-Type": "text/html; charset=utf-8", ...cors } });
  }
  const rec = JSON.parse(raw);
  // 帖子一经发布不可变（v1 没有编辑/删除接口）→ 可以放心缓存一小时；
  // 评论是客户端另拉的，不吃这个缓存。
  return new Response(buildPostPage(rec, env), {
    status: 200,
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "public, max-age=3600", ...cors },
  });
}

/**
 * HTTP Range 头 → R2 的 {offset, length} 选项。
 * R2GetOptions.range 要的是对象，不是头字符串——上一版直接透传字符串，
 * 带 Range 的请求在 R2 层炸成 500（部署验证时抓到，视频拖动进度条依赖这里）。
 * 后缀形式（bytes=-N，取末尾 N 字节）R2 不支持范围表达，返回 null 降级为全文 200——
 * 视频拖动只用开放式与闭合区间，这个降级不伤主场景。
 */
export function parseHttpRange(header) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(header || "").trim());
  if (!m) return null;
  const [, s, e] = m;
  if (s === "" && e === "") return null;
  if (s !== "" && e !== "") return { offset: Number(s), length: Number(e) - Number(s) + 1 };
  if (s !== "") return { offset: Number(s) };   // 开放式：从 s 到结尾
  return null;                                   // bytes=-N 后缀形式，降级全文
}

async function serveMedia(pathname, request, env, cors) {
  const k = mediaKeyOk(pathname);
  if (!k) return json({ error: { code: "not_found", message: "没有这个文件", retryable: false } }, 404, cors);
  const range = parseHttpRange(request.headers.get("Range"));
  let obj = null;
  if (range) {
    try {
      obj = await env.POST_MEDIA.get(k.key, { range });
    } catch (e) {
      // R2 对越界切片亲口报 "The requested range is not satisfiable (10039)" ——
      // 这就是 416 语义，按错误签名精准分流，不靠 size 比较。
      // 上一版在 catch 里再发一次 onlySuffix 读去拿 size，那一步自身失败，
      // 把明确的 416 拖成了外层 500（部署验证实测两轮才定位）。
      // Content-Range: bytes */total 是 SHOULD 非 MUST，拿不到 size 也得先把 416 给了。
      if (/not satisfiable|10039/.test(String(e && e.message))) {
        let total = "";
        try {
          const head = await env.POST_MEDIA.get(k.key, { onlySuffix: 1 });
          if (head && head.size !== undefined) total = String(head.size);
        } catch (e2) { /* size 拿不到就不带 Content-Range，416 本身照给 */ }
        const headers = { ...cors };
        if (total) headers["Content-Range"] = `bytes */${total}`;
        return new Response(null, { status: 416, headers });
      }
      throw e;   // 其它异常照抛外层
    }
  } else {
    obj = await env.POST_MEDIA.get(k.key);
  }
  if (!obj) return json({ error: { code: "not_found", message: "文件不存在", retryable: false } }, 404, cors);
  const headers = {
    "Content-Type": obj.httpMetadata?.contentType || "application/octet-stream",
    // 不可变键（slug 唯一 + 文件名定死）→ 一年强缓存
    "Cache-Control": "public, max-age=31536000, immutable",
    "Accept-Ranges": "bytes",
    ...cors,
  };
  // 状态与 Content-Range 全部自己算，不依赖 obj.range 的返回形状——
  // 上一版无 Range 请求也回了 206，就是因为信了它的 truthiness。
  if (range && obj.size !== undefined) {
    const end = range.length !== undefined
      ? Math.min(range.offset + range.length - 1, obj.size - 1)
      : obj.size - 1;
    if (range.offset >= obj.size) {
      return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${obj.size}`, ...cors } });
    }
    headers["Content-Range"] = `bytes ${range.offset}-${end}/${obj.size}`;
    headers["Content-Length"] = String(end - range.offset + 1);
    return new Response(obj.body, { status: 206, headers });
  }
  if (obj.length !== undefined) headers["Content-Length"] = String(obj.length);
  return new Response(obj.body, { status: 200, headers });
}
