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
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Max-Age": "86400",
  };
}
