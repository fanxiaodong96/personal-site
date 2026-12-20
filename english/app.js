/**
 * 英语实践 · 前端
 *
 * 只做四件事：拿音频 → 提交给后端 → 轮询状态 → 渲染结果。
 * 转写和反馈的计算全部在服务端，这里不持有任何密钥。
 * 字段严格照 api/README.md 的契约，不猜。
 */

// 本地联调时改成 http://localhost:8787（提交前记得改回来）
const API_BASE = "https://api.fanxiaodong.org";

const MAX_BYTES = 20 * 1024 * 1024;
const MAX_SECONDS = 180;
const ALLOWED = ["audio/webm", "audio/mpeg", "audio/mp4", "audio/wav", "audio/aac"];

const $ = (id) => document.getElementById(id);
const els = {
  drop: $("drop"), file: $("file"), record: $("record"), timer: $("timer"),
  picked: $("picked"), submit: $("submit"), prompt: $("prompt"), level: $("level"),
  progress: $("progress"), steps: $("steps"), jobline: $("jobline"),
  result: $("result"), transcript: $("transcript"), meta: $("meta"),
  summary: $("summary"), points: $("points"), practice: $("practice"), again: $("again"),
  failure: $("failure"), failmsg: $("failmsg"), failhint: $("failhint"), retry: $("retry"),
};

let current = null;      // { blob, name, mime, duration }
let recorder = null;
let poll = null;
let stopped = false;

/* ------------------------------------------------------------------ 选文件 */

els.drop.addEventListener("click", () => els.file.click());
els.drop.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); els.file.click(); } });
els.file.addEventListener("change", (e) => adopt(e.target.files[0]));

["dragover", "dragenter"].forEach((t) =>
  els.drop.addEventListener(t, (e) => { e.preventDefault(); els.drop.classList.add("over"); })
);
["dragleave", "drop"].forEach((t) =>
  els.drop.addEventListener(t, (e) => { e.preventDefault(); els.drop.classList.remove("over"); })
);
els.drop.addEventListener("drop", (e) => {
  const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
  if (f) adopt(f);
});

async function adopt(file) {
  const err = check(file.type, file.size);
  if (err) { fail(err, "换一个文件试试。"); return; }

  // 时长要在这里量出来：后端拿到的是字节，不知道多长。量了才能做限额校验。
  const duration = await measureDuration(file).catch(() => null);
  if (duration && duration > MAX_SECONDS) { fail(`这段音频 ${Math.round(duration)} 秒，超过 ${MAX_SECONDS} 秒上限。`, "剪短一点，或分几次练。"); return; }

  current = { blob: file, name: file.name, mime: file.type, duration };
  els.picked.textContent = `已选：${file.name} · ${kb(file.size)}${duration ? ` · ${duration.toFixed(1)} 秒` : ""}`;
  els.submit.disabled = false;
  hide(els.failure);
}

function check(mime, size) {
  if (!ALLOWED.includes(mime)) return `这种音频（${mime || "未知类型"}）不支持。`;
  if (size > MAX_BYTES) return `文件 ${kb(size)}，超过 ${kb(MAX_BYTES)} 上限。`;
  return null;
}

/** 用浏览器解码音频量时长，不上传任何字节。 */
function measureDuration(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const a = new Audio();
    a.preload = "metadata";
    a.onloadedmetadata = () => { URL.revokeObjectURL(url); resolve(a.duration); };
    a.onerror = () => { URL.revokeObjectURL(url); reject(new Error("decode_failed")); };
    a.src = url;
    setTimeout(() => reject(new Error("decode_timeout")), 8000);
  });
}

/* ------------------------------------------------------------------ 录音 */

els.record.addEventListener("click", async () => {
  if (recorder && recorder.state === "recording") { recorder.stop(); return; }
  if (!navigator.mediaDevices || !window.MediaRecorder) {
    fail("这个浏览器不支持录音。", "改用上面的文件选择，或换 Chrome / Safari。");
    return;
  }
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    const mime = MediaRecorder.isTypeSupported("audio/webm") ? "audio/webm" : "";
    recorder = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
    const chunks = [];
    const t0 = Date.now();

    recorder.ondataavailable = (e) => e.data.size && chunks.push(e.data);
    recorder.onstop = () => {
      stream.getTracks().forEach((t) => t.stop());
      const blob = new Blob(chunks, { type: recorder.mimeType || "audio/webm" });
      const secs = (Date.now() - t0) / 1000;
      els.record.textContent = "直接录音";
      els.timer.textContent = "";
      if (secs > MAX_SECONDS) { fail(`录音 ${Math.round(secs)} 秒，超过上限。`, "重新录一段短的。"); return; }
      current = { blob, name: `录音 ${stamp()}`, mime: blob.type, duration: secs };
      els.picked.textContent = `已录：${Math.round(secs)} 秒 · ${kb(blob.size)}`;
      els.submit.disabled = false;
      hide(els.failure);
    };

    recorder.start();
    els.record.textContent = "停止录音";
    const tick = setInterval(() => {
      if (!recorder || recorder.state !== "recording") { clearInterval(tick); return; }
      const s = (Date.now() - t0) / 1000;
      els.timer.textContent = `${s.toFixed(1)} 秒`;
      if (s >= MAX_SECONDS) { clearInterval(tick); recorder.stop(); }
    }, 100);
  } catch (e) {
    fail(e.name === "NotAllowedError" ? "麦克风权限被拒绝了。" : "打不开麦克风。", "去浏览器设置里允许本页面使用麦克风。");
  }
});

/* ------------------------------------------------------------------ 提交与轮询 */

els.submit.addEventListener("click", submit);
els.retry.addEventListener("click", () => { hide(els.failure); submit(); });
els.again.addEventListener("click", () => { location.reload(); });

async function submit() {
  if (!current) return;
  els.submit.disabled = true;
  hide(els.failure); hide(els.result);
  show(els.progress);
  markStep("received", "doing");
  els.jobline.textContent = "正在上传…";

  const fd = new FormData();
  fd.append("audio", current.blob, current.name || "audio.webm");
  if (current.duration) fd.append("duration", String(Math.round(current.duration)));
  if (els.prompt.value.trim()) fd.append("prompt", els.prompt.value.trim());
  fd.append("level", els.level.value);

  let res;
  try {
    res = await fetch(`${API_BASE}/jobs`, { method: "POST", body: fd });
  } catch (e) {
    // 网络层失败：后端没部署、域名没解析、CORS 没配，都落在这里
    fail("连不上后端服务。", BACKEND_HINT);
    hide(els.progress);
    els.submit.disabled = false;
    return;
  }

  const body = await safeJson(res);
  if (!res.ok || !body.jobId) {
    fail(errMsg(body, res.status), body.error && body.error.retryable ? "稍后可以点重试。" : "调整一下再试。");
    hide(els.progress);
    els.submit.disabled = false;
    return;
  }

  els.jobline.textContent = `作业 ${body.jobId} · 已排队`;
  pollJob(body.jobId);
}

function pollJob(jobId) {
  const FLOW = ["received", "transcribing", "reviewing", "done"];
  let ticks = 0;

  poll = setInterval(async () => {
    if (++ticks > 120) { stop("转写超时了（超过 3 分钟）。", "换一段更短的音频。"); return; }

    let res;
    try {
      res = await fetch(`${API_BASE}/jobs/${jobId}`);
    } catch (e) { stop("和后端断开连接。", BACKEND_HINT); return; }

    const job = await safeJson(res);
    if (!res.ok || !job.status) { stop(errMsg(job, res.status), "可以再试一次。"); return; }

    markStep(job.status, "doing");
    FLOW.slice(0, FLOW.indexOf(job.status)).forEach((s) => markStep(s, "done"));
    els.jobline.textContent = `作业 ${jobId} · 已轮询 ${ticks} 次`;

    if (job.status === "done") {
      stop();
      FLOW.forEach((s) => markStep(s, "done"));
      render(job.result);
    } else if (job.status === "failed") {
      stop(job.error && job.error.message, job.error && job.error.retryable ? "可以点重试。" : "");
    }
  }, 2500);
}

function stop(msg, hint) {
  clearInterval(poll); poll = null;
  els.submit.disabled = false;
  if (msg) { hide(els.progress); fail(msg, hint || ""); }
}

/* ------------------------------------------------------------------ 渲染 */

function render(result) {
  if (!result) { fail("后端说完成了，但没给结果。", "这是服务端的问题，稍后再试。"); return; }
  hide(els.progress);
  show(els.result);

  els.transcript.textContent = result.transcript || "（空）";
  const bits = [];
  if (result.duration) bits.push(`${Number(result.duration).toFixed(1)} 秒`);
  if (result.language) bits.push(result.language);
  if (result.provider && result.provider.stt) bits.push(`转写：${result.provider.stt}`);
  els.meta.textContent = bits.join(" · ");

  const g = result.guidance || {};
  els.summary.textContent = g.summary || "（没有给出总评）";

  els.points.replaceChildren();
  (g.points || []).forEach((p) => {
    const li = document.createElement("li");
    li.className = `point ${p.type || "other"}`;
    const tag = document.createElement("span");
    tag.className = "ptype";
    tag.textContent = TYPE_LABEL[p.type] || p.type || "反馈";
    const txt = document.createElement("span");
    txt.textContent = p.text || "";
    li.append(tag, txt);
    els.points.appendChild(li);
  });
  if (!els.points.children.length) {
    const li = document.createElement("li");
    li.textContent = "（这次没有具体条目）";
    els.points.appendChild(li);
  }

  els.practice.replaceChildren();
  (g.practice || []).forEach((x) => {
    const li = document.createElement("li");
    li.textContent = x;
    els.practice.appendChild(li);
  });
  els.result.scrollIntoView({ behavior: "smooth", block: "start" });
}

const TYPE_LABEL = {
  pronunciation: "发音", grammar: "语法", vocabulary: "用词", fluency: "流利度", confidence: "表达",
};

function markStep(status, mode) {
  const li = els.steps.querySelector(`[data-status="${status}"]`);
  if (!li) return;
  li.classList.remove("doing", "done");
  li.classList.add(mode);
}

/* ------------------------------------------------------------------ 工具 */

const BACKEND_HINT =
  "后端（api.fanxiaodong.org）还没部署，或它的 DNS 记录没开橙云。" +
  "部署步骤见 api/README.md；本地联调可把 app.js 顶部的 API_BASE 改成 http://localhost:8787。";

function fail(msg, hint) {
  hide(els.progress); hide(els.result);
  show(els.failure);
  els.failmsg.textContent = msg || "出错了。";
  els.failhint.textContent = hint || "";
  els.submit.disabled = false;
  els.failure.scrollIntoView({ behavior: "smooth", block: "nearest" });
}

const show = (el) => { el.hidden = false; };
const hide = (el) => { el.hidden = true; };
const kb = (n) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)}MB` : `${Math.round(n / 1024)}KB`);
const stamp = () => new Date().toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });

async function safeJson(res) {
  try { return await res.json(); } catch (e) { return {}; }
}

function errMsg(body, status) {
  if (body && body.error && body.error.message) return body.error.message;
  const map = {
    400: "请求格式不对。", 413: "文件太大或太长。", 415: "上传方式不对。",
    429: "今天次数用完了。", 503: "转写服务暂时不可用。",
  };
  return map[status] || `服务返回了 ${status}。`;
}
