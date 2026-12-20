/**
 * 详情页共用的分享逻辑。
 * 地址取自本页的 og:url（绝对），不依赖 posts.json —— 因为分享出去的是这一条自己，
 * 清单在列表页那边，详情页不该假设自己是被谁打开的。
 *
 * 用法：页面里要有 #share、#absurl 两个元素，以及 head 里的 og:title/description/url。
 */
(function () {
  const meta = (p) => (document.querySelector(`meta[property="${p}"]`) || {}).content || "";
  const abs = meta("og:url") || location.href;
  const title = meta("og:title") || document.title;
  const desc = meta("og:description") || "";
  const text = desc ? `${title} — ${desc}` : title;

  const box = document.getElementById("share");
  const line = document.getElementById("absurl");
  if (!box) return;
  if (line) line.textContent = abs;

  const targets = [
    { name: "X / Twitter", url: `https://twitter.com/intent/tweet?text=${encodeURIComponent(text)}&url=${encodeURIComponent(abs)}` },
    { name: "微博", url: `https://service.weibo.com/share/share.php?url=${encodeURIComponent(abs)}&title=${encodeURIComponent(text)}` },
    { name: "Telegram", url: `https://t.me/share/url?url=${encodeURIComponent(abs)}&text=${encodeURIComponent(text)}` },
    { name: "复制链接", copy: abs },
  ];
  if (navigator.share) targets.push({ name: "系统分享", sys: true });

  targets.forEach((t) => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "sharebtn" + (t.sys ? " sys" : "");
    b.textContent = t.name;
    b.addEventListener("click", async () => {
      if (t.sys) { navigator.share({ title, text: desc, url: abs }).catch(() => {}); return; }
      if (t.copy) {
        let ok = false;
        try { await navigator.clipboard.writeText(abs); ok = true; } catch (e) {}
        b.textContent = ok ? "已复制 ✓" : "复制失败";
        setTimeout(() => (b.textContent = t.name), 1600);
        return;
      }
      window.open(t.url, "_blank", "noopener");
    });
    box.appendChild(b);
  });
})();
