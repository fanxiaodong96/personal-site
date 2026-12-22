/**
 * 发布编辑器 · 前端模块
 *
 * 三条纪律（与全站一致）：
 *   1. 客户端校验镜像服务端（api/worker.js 的 validatePostFields 与限额 vars）——
 *      两边不一致时以服务端为准，但界面提前拦住，不让用户拿 400 当提示。
 *   2. 所有用户内容只用 textContent 写入，永不 innerHTML 拼接（XSS 第二道，同 comments.js）。
 *   3. 后端缺席不装成功：连不上就明说，文字草稿留在本机，图片视频声明只活本次会话。
 *      草稿只存文字 —— localStorage 配额（通常 5MB）装不下用户的视频，
 *      硬塞进去的结果是配额写爆、连文字草稿一起丢。
 */

const API = "https://api.fanxiaodong.org"; // 本地联调改 http://localhost:8787（wrangler dev）

// 镜像服务端限额（api/wrangler.toml 的 vars；改那边必须改这里）
const LIMITS = {
  title: 80,
  summary: 200,
  body: 20000,
  maxImages: 4,
  maxImageBytes: 10 * 1048576,
  maxVideoBytes: 100 * 1048576,
  // Workers 免费版整个请求体上限 100MB：图片+视频+文字的总和必须留出余量
  totalSoftBytes: 95 * 1048576,
  imgMimes: ["image/jpeg", "image/png", "image/webp", "image/gif"],
  vidMimes: ["video/mp4", "video/webm"],
};

const DRAFT_KEY = "shares:compose:draft:v1";
const TOKEN_KEY = "shares:compose:token";

const $ = (id) => document.getElementById(id);
const fTitle = $("f-title"), fSummary = $("f-summary"), fBody = $("f-body");
const fImages = $("f-images"), fVideo = $("f-video"), fToken = $("f-token"), fRemember = $("f-remember");
const statusEl = $("status"), resultEl = $("result");

/** 图片/视频状态：File + 本地预览 URL（objectURL，离页即弃，不进任何存储） */
let images = [];   // {file, url}
let video = null;  // {file, url} | null

/* ---------------- 初始化：恢复草稿与令牌 ---------------- */

(function restore() {
  try {
    const d = JSON.parse(localStorage.getItem(DRAFT_KEY) || "null");
    if (d && (d.title || d.summary || d.body)) {
      fTitle.value = d.title || "";
      fSummary.value = d.summary || "";
      fBody.value = d.body || "";
      setStatus(`已恢复上次的文字草稿（${d.savedAt || "?"}）。图片视频不进草稿 —— 刷新就没了，这是浏览器的存储配额决定的。`, "hint");
    }
  } catch (e) { /* 脏草稿当没有 */ }
  try {
    const t = localStorage.getItem(TOKEN_KEY);
    if (t) { fToken.value = t; }
  } catch (e) { /* 同上 */ }
})();

/* ---------------- 计数与预览的实时刷新 ---------------- */

[fTitle, fSummary, fBody].forEach((el) => el.addEventListener("input", () => {
  refreshCounters();
  refreshOg();
  scheduleDraft();
}));
fToken.addEventListener("change", () => {
  if (fRemember.checked && fToken.value.trim()) localStorage.setItem(TOKEN_KEY, fToken.value.trim());
  else localStorage.removeItem(TOKEN_KEY);
});
fRemember.addEventListener("change", () => {
  if (!fRemember.checked) localStorage.removeItem(TOKEN_KEY);
  else if (fToken.value.trim()) localStorage.setItem(TOKEN_KEY, fToken.value.trim());
});

fImages.addEventListener("change", () => {
  for (const file of fImages.files) {
    if (images.length >= LIMITS.maxImages) { setStatus(`图片最多 ${LIMITS.maxImages} 张，多余的没加进来。`, "danger"); break; }
    if (!LIMITS.imgMimes.includes(file.type)) { setStatus(`「${file.name}」格式不支持（jpg/png/webp/gif）。`, "danger"); continue; }
    if (file.size > LIMITS.maxImageBytes) { setStatus(`「${file.name}」超过 10MB，没加进来。`, "danger"); continue; }
    images.push({ file, url: URL.createObjectURL(file) });
  }
  fImages.value = "";   // 允许再选同一张
  renderThumbs();
  refreshMeter();
  refreshOg();
});

fVideo.addEventListener("change", () => {
  const file = fVideo.files[0];
  fVideo.value = "";
  if (!file) return;
  if (!LIMITS.vidMimes.includes(file.type)) { setStatus(`视频「${file.name}」格式不支持（mp4/webm）。`, "danger"); return; }
  if (file.size > LIMITS.maxVideoBytes) { setStatus(`视频超过 100MB（Workers 免费版的请求体硬上限）。`, "danger"); return; }
  if (video) URL.revokeObjectURL(video.url);
  video = { file, url: URL.createObjectURL(file) };
  renderVideo();
  refreshMeter();
});

/* ---------------- 渲染 ---------------- */

function refreshCounters() {
  $("c-title").textContent = `${fTitle.value.length}/${LIMITS.title}`;
  $("c-summary").textContent = `${fSummary.value.length}/${LIMITS.summary}`;
  $("c-body").textContent = `${fBody.value.length}/${LIMITS.body}`;
}

function renderThumbs() {
  const grid = $("img-grid");
  grid.replaceChildren();
  images.forEach((it, i) => {
    const fig = document.createElement("figure");
    fig.className = "thumb";
    const img = document.createElement("img");
    img.src = it.url;
    img.alt = "";
    fig.appendChild(img);
    const cap = document.createElement("figcaption");
    cap.textContent = i === 0 ? "封面" : `图 ${i + 1}`;
    fig.appendChild(cap);
    const rm = document.createElement("button");
    rm.type = "button";
    rm.className = "thumb-x";
    rm.textContent = "×";
    rm.setAttribute("aria-label", `移除第 ${i + 1} 张图`);
    rm.addEventListener("click", () => {
      URL.revokeObjectURL(images[i].url);
      images.splice(i, 1);
      renderThumbs();
      refreshMeter();
      refreshOg();
    });
    fig.appendChild(rm);
    grid.appendChild(fig);
  });
}

function renderVideo() {
  const box = $("vid-box");
  box.replaceChildren();
  if (!video) return;
  const v = document.createElement("video");
  v.src = video.url;
  v.controls = true;
  v.preload = "metadata";
  box.appendChild(v);
  const info = document.createElement("p");
  info.className = "hint";
  info.textContent = `${video.file.name} · ${Math.round(video.file.size / 1048576)}MB · ${video.file.type}`;
  box.appendChild(info);
  const rm = document.createElement("button");
  rm.type = "button";
  rm.className = "ghost";
  rm.textContent = "移除视频";
  rm.addEventListener("click", () => {
    URL.revokeObjectURL(video.url);
    video = null;
    renderVideo();
    refreshMeter();
  });
  box.appendChild(rm);
}

function refreshMeter() {
  const total = images.reduce((s, it) => s + it.file.size, 0) + (video ? video.file.size : 0) + fBody.value.length;
  const mb = (total / 1048576).toFixed(1);
  const el = $("size-meter");
  el.textContent = `媒体合计 ${mb}MB / 95MB 软上限（请求体硬上限 100MB）`;
  el.className = total > LIMITS.totalSoftBytes ? "hint danger" : "hint";
}

function refreshOg() {
  $("og-title-text").textContent = fTitle.value.trim() || "（标题）";
  const summary = fSummary.value.trim() || (fBody.value.trim().slice(0, 120).replace(/\s+/g, " ") || "（摘要）");
  $("og-summary").textContent = summary;
  const img = $("og-img");
  img.replaceChildren();
  if (images[0]) {
    img.classList.remove("empty");
    const im = document.createElement("img");
    im.src = images[0].url;
    im.alt = "";
    img.appendChild(im);
  } else {
    img.classList.add("empty");   // 无图卡片：社交平台会退化成纯文字卡
  }
}

/* ---------------- 草稿（只存文字） ---------------- */

let draftTimer = null;
function scheduleDraft() {
  clearTimeout(draftTimer);
  draftTimer = setTimeout(saveDraft, 800);
}
function saveDraft() {
  try {
    localStorage.setItem(DRAFT_KEY, JSON.stringify({
      title: fTitle.value, summary: fSummary.value, body: fBody.value,
      savedAt: new Date().toLocaleString("zh-CN", { hour12: false }),
    }));
    return true;
  } catch (e) {
    setStatus("草稿存不进浏览器（配额满或隐私模式）。文字先自己留一份。", "danger");
    return false;
  }
}
$("btn-draft").addEventListener("click", () => {
  if (saveDraft()) setStatus("草稿已存在这台设备的浏览器里（只含文字）。", "hint");
});
$("btn-wipe").addEventListener("click", () => {
  if (!confirm("清空标题、摘要、正文和已选的媒体？（本机草稿会一起删）")) return;
  fTitle.value = fSummary.value = fBody.value = "";
  images.forEach((it) => URL.revokeObjectURL(it.url));
  if (video) URL.revokeObjectURL(video.url);
  images = []; video = null;
  localStorage.removeItem(DRAFT_KEY);
  renderThumbs(); renderVideo(); refreshCounters(); refreshMeter(); refreshOg();
  resultEl.hidden = true;
  setStatus("清空了。", "hint");
});

/* ---------------- 发布 ---------------- */

$("editor").addEventListener("submit", async (e) => {
  e.preventDefault();
  resultEl.hidden = true;

  // 客户端先过一遍服务端同款规则
  const title = fTitle.value.trim(), summary = fSummary.value.trim(), body = fBody.value;
  const errs = [];
  if (!title) errs.push("标题不能为空");
  if (!body.trim()) errs.push("正文不能为空");
  if (title.length > LIMITS.title) errs.push(`标题超 ${LIMITS.title} 字`);
  if (body.length > LIMITS.body) errs.push(`正文超 ${LIMITS.body} 字`);
  if (!fToken.value.trim()) errs.push("缺站长令牌（见 api/README.md 第 7 节的部署步骤）");
  if (images.reduce((s, it) => s + it.file.size, 0) + (video ? video.file.size : 0) > LIMITS.totalSoftBytes) {
    errs.push("媒体合计超过 95MB 软上限，砍一点再发");
  }
  if (errs.length) { setStatus(errs.join("；"), "danger"); return; }

  const btn = $("btn-publish");
  btn.disabled = true;
  setStatus("发布中……", "hint");

  const fd = new FormData();
  fd.append("post", JSON.stringify({ title, summary, body }));
  images.forEach((it) => fd.append("images", it.file));
  if (video) fd.append("video", video.file);

  let res;
  try {
    res = await fetch(`${API}/posts`, {
      method: "POST",
      headers: { Authorization: `Bearer ${fToken.value.trim()}` },
      body: fd,
    });
  } catch (err) {
    // 网络层失败：后端没部署 / DNS 没开橙云 / 断网。明说，不装成功。
    const kept = saveDraft();
    setStatus(`${API} 连不上 —— 后端大概率还没部署（wrangler deploy 那一步）。`
      + (kept ? "文字草稿已存进本机浏览器，图片视频刷新即丢。" : "草稿也没存上，文字自己留一份。"), "danger");
    btn.disabled = false;
    return;
  }

  let data = null;
  try { data = await res.json(); } catch (err) { /* 非 JSON 响应按状态码走 */ }

  if (res.status === 201 && data && data.url) {
    localStorage.removeItem(DRAFT_KEY);
    setStatus("", "");
    showResult(data);
    // 发布成功后不自动清媒体：让用户先确认卡片，再手动「清空重来」
  } else {
    const msg = (data && data.error && data.error.message) || `服务端返回 ${res.status}`;
    setStatus(res.status === 401 ? `令牌不对或后端没配 PUBLISH_SECRET —— ${msg}`
      : res.status === 429 ? `被限流 —— ${msg}`
      : `没发出去 —— ${msg}`, "danger");
  }
  btn.disabled = false;
});

function showResult(data) {
  resultEl.hidden = false;
  resultEl.replaceChildren();
  const p = document.createElement("p");
  const strong = document.createElement("strong");
  strong.textContent = `发布成功 · ${data.images} 张图${data.video ? " · 含视频" : ""}`;
  p.appendChild(strong);
  resultEl.appendChild(p);

  const link = document.createElement("a");
  link.href = data.url;
  link.target = "_blank";
  link.rel = "noopener";
  link.textContent = data.url;
  resultEl.appendChild(link);

  const row = document.createElement("p");
  const copy = document.createElement("button");
  copy.type = "button";
  copy.className = "ghost";
  copy.textContent = "复制链接";
  copy.addEventListener("click", async () => {
    try { await navigator.clipboard.writeText(data.url); copy.textContent = "已复制 ✓"; }
    catch (err) { copy.textContent = "复制失败，请手抄"; }
    setTimeout(() => { copy.textContent = "复制链接"; }, 1600);
  });
  row.appendChild(copy);
  resultEl.appendChild(row);
}

function setStatus(text, cls) {
  statusEl.textContent = text;
  statusEl.className = "hint" + (cls ? " " + cls : "");
}

refreshCounters();
refreshOg();
