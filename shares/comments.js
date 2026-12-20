/**
 * 评论区 · 前端模块（帖子详情页共用）
 *
 * 边界：正文是静态文件，评论是后端 KV —— 评论拉不到不影响正文可读。
 * 契约见 api/README.md 第 6 节；slug 从本页 og:url 提取，不依赖清单。
 *
 * 防 XSS 约定：所有用户内容只用 textContent 写入，永不 innerHTML 拼接。
 * 后端剥尖括号是第一道，这里不信它，是第二道。
 */
(function () {
  const API = "https://api.fanxiaodong.org"; // 本地联调改 http://localhost:8787

  const box = document.getElementById("comments");
  if (!box) return;

  // slug 取自 og:url 末段：…/shares/p/<slug>/ → <slug>
  const og = (document.querySelector('meta[property="og:url"]') || {}).content || location.href;
  const slug = decodeURIComponent(og.replace(/\/$/, "").split("/").pop());
  if (!/^[a-z0-9-]{1,80}$/.test(slug)) return; // 不是规范的帖子地址就不挂评论

  const listEl = box.querySelector("[data-list]");
  const form = box.querySelector("form");
  const status = box.querySelector("[data-status]");

  load();

  async function load() {
    try {
      const res = await fetch(`${API}/comments?post=${encodeURIComponent(slug)}`, { cache: "no-store" });
      if (!res.ok) throw new Error(String(res.status));
      const data = await res.json();
      render(data.comments || []);
    } catch (e) {
      // 后端没部署 / 网络不通：明确说，不装成「还没有评论」
      listEl.replaceChildren();
      const p = document.createElement("p");
      p.className = "hint";
      p.textContent = "评论服务暂时连不上（后端还没部署，或它的 DNS 没开橙云）。正文不受影响，继续读。";
      listEl.appendChild(p);
      form.querySelector("button").disabled = true;
    }
  }

  function render(list) {
    listEl.replaceChildren();
    box.querySelector("[data-count]").textContent = list.length ? `${list.length} 条` : "还没有人评论";
    if (!list.length) {
      const p = document.createElement("p");
      p.className = "hint";
      p.textContent = "第一个说的往往最没人听，但也是最有用的。";
      listEl.appendChild(p);
      return;
    }
    list.forEach((c) => listEl.appendChild(item(c)));
  }

  function item(c) {
    const li = document.createElement("li");
    li.className = "comment";

    const who = document.createElement("span");
    who.className = "cname";
    who.textContent = c.name || "匿名"; // textContent：用户输入永不解析为 HTML

    const when = document.createElement("span");
    when.className = "ctime";
    when.textContent = fmt(c.at);

    const text = document.createElement("p");
    text.className = "ctext";
    text.textContent = c.text || "";

    li.append(who, when, text);
    return li;
  }

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const name = form.querySelector('[name="name"]').value.trim();
    const text = form.querySelector('[name="text"]').value.trim();
    if (!text) { status.textContent = "说点什么再提交。"; return; }

    const btn = form.querySelector("button");
    btn.disabled = true;
    status.textContent = "提交中…";

    let res;
    try {
      res = await fetch(`${API}/comments`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ post: slug, name, text }),
      });
    } catch (err) {
      status.textContent = "发不出去：评论服务连不上。";
      btn.disabled = false;
      return;
    }

    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      status.textContent = (body.error && body.error.message) || `服务返回 ${res.status}`;
      btn.disabled = false;
      return;
    }

    status.textContent = "已发表 ✓";
    form.querySelector('[name="text"]').value = "";
    btn.disabled = false;
    load(); // 重新拉一遍而不是本地拼一条：以服务端存的那份为准
  });

  function fmt(iso) {
    if (!iso) return "";
    const d = new Date(iso);
    return isNaN(d) ? "" : d.toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
  }
})();
