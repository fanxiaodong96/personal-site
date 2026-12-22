/**
 * 发布页 · 列表渲染
 *
 * 为什么需要 posts.json：GitHub Pages 不提供服务端目录列举，
 * 浏览器请求 https://…/shares/p/ 只会拿到 404 或目录页，JS 无法「读出有哪些文件夹」。
 * 所以要有一份手工（将来由脚本生成）的清单，列表页照它渲染。
 *
 * 注意分工：列表页读 posts.json 是**动态**的；每条帖子自己的页面是**静态写死**的。
 * 后者不能靠 JS 拉数据，因为分享平台的爬虫基本不执行 JavaScript。
 */

const MANIFEST = "posts.json";
const API = "https://api.fanxiaodong.org";   // 动态帖清单（后端未部署时拉不到，静默降级）

// 缓存策略：静态站改动后常常因为浏览器死缓存而看不到新版。
// no-store 只对这份清单生效，代价是每次多一个几百字节的请求，换来的是「push 完刷新就见到新帖」。
fetch(MANIFEST, { cache: "no-store" })
  .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`manifest ${r.status}`))))
  .then(render)
  .catch((e) => {
    document.getElementById("feed").innerHTML =
      '<p class="danger">读不到帖子清单 <code>posts.json</code>。</p>' +
      '<p class="hint">如果是本地双击 HTML 文件打开的，<code>fetch</code> 会被浏览器的 file:// 安全策略拦掉——' +
      "这不代表线上坏了。用本地服务器预览，或直接看已发布的地址。</p>";
    console.error(e);
  });

/**
 * 动态帖合并：后端部署后 GET /posts 返回云上存的帖子，插到列表最前。
 * 拉不到（后端未部署 / 断网 / 橙云没开）就静默跳过 —— 静态帖的展示不依赖它。
 * 这和评论区是同一条架构原则：后端缺席只影响动态那一路，正文永远可读。
 */
fetch(`${API}/posts`, { cache: "no-store" })
  .then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
  .then((d) => {
    const dyn = Array.isArray(d.posts) ? d.posts : [];
    if (!dyn.length) return;
    const box = document.getElementById("feed");
    const hint = document.getElementById("count");
    hint.textContent = (hint.textContent ? hint.textContent + " · " : "") + `另有 ${dyn.length} 条在线帖`;
    dyn.forEach((post) => {
      const li = document.createElement("li");
      li.className = "post";
      const a = document.createElement("a");
      a.className = "postlink";
      a.href = post.href;
      const time = document.createElement("time");
      time.dateTime = post.date;
      time.textContent = post.date;
      const h2 = document.createElement("h2");
      h2.textContent = post.title || "（无标题）";
      const sum = document.createElement("p");
      sum.textContent = post.summary || "";
      a.append(time, h2, sum);
      const tag = document.createElement("span");
      tag.className = "tag";
      tag.textContent = post.video ? "在线 · 视频" : post.images ? `在线 · ${post.images} 图` : "在线 · 文字";
      li.append(a, tag);
      li.append(shareRow(post));
      box.insertBefore(li, box.firstChild);
    });
  })
  .catch(() => { /* 后端未部署：静默，静态列表照常 */ });

function render(data) {
  const list = Array.isArray(data.posts) ? data.posts : [];
  const box = document.getElementById("feed");
  box.replaceChildren();

  document.getElementById("count").textContent = list.length
    ? `共 ${list.length} 条 · 更新于 ${data.updated || "?"}`
    : "";

  if (!list.length) {
    const p = document.createElement("p");
    p.className = "hint";
    p.textContent = "还没有内容。往 shares/posts.json 里加一条，再建对应的 shares/p/<slug>/index.html。";
    box.appendChild(p);
    return;
  }

  list.forEach((post) => {
    const li = document.createElement("li");
    li.className = "post";

    const a = document.createElement("a");
    a.className = "postlink";
    a.href = post.href;

    const time = document.createElement("time");
    time.dateTime = post.date;
    time.textContent = post.date;

    const h2 = document.createElement("h2");
    h2.textContent = post.title || "（无标题）";

    const sum = document.createElement("p");
    sum.textContent = post.summary || "";

    const tag = document.createElement("span");
    tag.className = "tag";
    tag.textContent = TYPE_LABEL[post.type] || post.type || "文字";

    a.append(time, h2, sum);
    li.append(a, tag);

    // 分享按钮放在链接外面，避免点分享时同时触发跳转
    li.append(shareRow(post));
    box.appendChild(li);
  });
}

const TYPE_LABEL = { text: "文字", photo: "照片", video: "视频" };

/**
 * 分享到其他网站的原理：不是「推送」，而是拼一个别人的发帖页 URL，
 * 把我们的地址塞进它的查询参数里。各家参数名不同，所以要有下面这张表。
 *
 * 对方平台打开自己的发帖页并预填链接；能不能显示成卡片，取决于我们那条
 * 帖子的 HTML 里 og: 标签写得对不对（见 p/<slug>/index.html）。
 */
function shareRow(post) {
  const wrap = document.createElement("div");
  wrap.className = "share";

  const abs = absolute(post.href);
  const text = `${post.title} — ${post.summary || ""}`;

  const targets = [
    { name: "X / Twitter", url: `https://twitter.com/intent/tweet?text=${encodeURIComponent(text)}&url=${encodeURIComponent(abs)}` },
    { name: "微博", url: `https://service.weibo.com/share/share.php?url=${encodeURIComponent(abs)}&title=${encodeURIComponent(text)}` },
    { name: "Telegram", url: `https://t.me/share/url?url=${encodeURIComponent(abs)}&text=${encodeURIComponent(text)}` },
    { name: "复制链接", copy: abs },
  ];

  targets.forEach((t) => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "sharebtn";
    b.textContent = t.name;
    b.addEventListener("click", async (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (t.copy) {
        const ok = await copy(t.copy);
        b.textContent = ok ? "已复制 ✓" : "复制失败";
        setTimeout(() => (b.textContent = t.name), 1600);
      } else {
        window.open(t.url, "_blank", "noopener");
      }
    });
    wrap.appendChild(b);
  });

  // 支持系统分享的设备（手机上是系统的分享面板，能直接发到微信等）
  if (navigator.share) {
    const sys = document.createElement("button");
    sys.type = "button";
    sys.className = "sharebtn sys";
    sys.textContent = "系统分享";
    sys.addEventListener("click", () => {
      navigator.share({ title: post.title, text: post.summary || "", url: abs }).catch(() => {});
    });
    wrap.appendChild(sys);
  }

  return wrap;
}

/** 分享用的地址必须是绝对的：爬虫从外部来看这个页面，没有「当前在哪」的上下文。 */
function absolute(href) {
  return new URL(href, location.href).href;
}

async function copy(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch (e) {
    // 老浏览器或非安全上下文下的退路
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand("copy"); } catch (_) {}
    ta.remove();
    return ok;
  }
}
