/**
 * 发布后端纯函数单测
 *
 * 跑法：node scripts/test-api.mjs
 *
 * worker.js 的 handler 需要 Cloudflare 运行时（KV/R2/Response 流），本地跑不了；
 * 但发帖正确性的核心全在纯函数里：校验、转义、渲染、键合法性、页面组装。
 * 这一套守的就是那些 —— 与 test-engine 守引擎同一纪律：
 * 会静默烂掉的东西（XSS、半条帖、路径穿越）必须有断言钉着，而不是等线上出事。
 *
 * 集成路径（真 KV/R2）等 wrangler dev 起来后人工过一遍，见 api/README.md 第 5 节。
 */

const W = await import("../api/worker.js");

let pass = 0, fail = 0;
function check(name, cond, detail = "") {
  if (cond) { pass++; console.log(`  ✅ ${name}`); }
  else { fail++; console.log(`  ⛔ ${name}${detail ? " → " + detail : ""}`); }
}

console.log("\n【校验】validatePostFields");
{
  const ok = W.validatePostFields({ title: " 测试帖 ", summary: "摘要", body: "第一段\n\n第二段" }, {});
  check("合法输入通过，且 title 两端空白被剪", ok.ok && ok.clean.title === "测试帖");

  const noTitle = W.validatePostFields({ title: "  ", body: "有正文" }, {});
  check("空标题被拒", !noTitle.ok && noTitle.errors.some((e) => /标题/.test(e)));

  const noBody = W.validatePostFields({ title: "有标题", body: "   " }, {});
  check("空正文被拒", !noBody.ok && noBody.errors.some((e) => /正文/.test(e)));

  const trunc = W.validatePostFields({ title: "x".repeat(200), body: "y".repeat(50000) }, { POST_MAX_BODY: "100" });
  check("超长被截到限额而不是报错（title 80 / body 按 env）",
    trunc.ok && trunc.clean.title.length === 80 && trunc.clean.body.length === 100,
    `${trunc.clean?.title.length}/${trunc.clean?.body.length}`);

  const autoSum = W.validatePostFields({ title: "T", summary: "", body: "很多\n很多\n文字\n内容" }, {});
  check("摘要空着时从正文开头自动取（压掉换行，≤120 字）",
    autoSum.ok && autoSum.clean.summary === "很多 很多 文字 内容" && autoSum.clean.summary.length <= 120,
    JSON.stringify(autoSum.clean?.summary));

  const junk = W.validatePostFields(null, {});
  check("null 输入不炸，按空标题拒", !junk.ok);
}

console.log("\n【转义与渲染】escHtml / renderBodyHtml");
{
  check("五个危险字符全转义",
    W.escHtml(`<a href="'">&`) === "&lt;a href=&quot;&#39;&quot;&gt;&amp;",
    W.escHtml(`<a href="'">&`));

  const html = W.renderBodyHtml("第一段\n第二行\n\n第二段\n\n\n第三段");
  check("空行分段、段内换行变 <br>",
    html === "<p>第一段<br>第二行</p>\n<p>第二段</p>\n<p>第三段</p>", JSON.stringify(html));

  const xss = W.renderBodyHtml(`坏内容 <script>alert(1)</script>\n\n<img src=x onerror=alert(2)>`);
  check("正文里的 script/img 被转义成文本，不产生可执行标签",
    !xss.includes("<script>") && !xss.includes("<img") && xss.includes("&lt;script&gt;"), xss);

  check("escHtml 幂等性不承诺（二次转义会变样是特性不是 bug）",
    W.escHtml(W.escHtml("<")) === "&amp;lt;");
}

console.log("\n【slug 与媒体键】newSlug / slugOk / mediaKeyOk");
{
  const s = W.newSlug();
  check("默认 slug 形状 d<base36>-<4 位>", /^d[a-z0-9]+-[a-z0-9]{4}$/.test(s), s);
  check("同一毫秒两个 slug 不同（随机尾巴）", W.newSlug(Date.now()) !== W.newSlug(Date.now()));
  check("slugOk 拒大写、空格、超长、路径",
    !W.slugOk("ABC") && !W.slugOk("a b") && !W.slugOk("d/" + "../x") && !W.slugOk("z".repeat(81)));

  const good = W.mediaKeyOk("/media/dzk3f9x-7aq2/img_0.png");
  check("合法媒体键解析出 R2 路径", good && good.key === "posts/dzk3f9x-7aq2/img_0.png", JSON.stringify(good));
  check("video.mp4 / webm 合法",
    W.mediaKeyOk("/media/d1-a2b3/video.mp4") && W.mediaKeyOk("/media/d1-a2b3/video.webm"));
  check("img_5 越界（上限 img_4）被拒", !W.mediaKeyOk("/media/d1-a2b3/img_5.jpg"));
  check("扩展名白名单外（svg/exe）被拒",
    !W.mediaKeyOk("/media/d1-a2b3/img_0.svg") && !W.mediaKeyOk("/media/d1-a2b3/video.exe"));
  check("路径穿越 / 多段 / 空段被拒",
    !W.mediaKeyOk("/media/../posts/secret") && !W.mediaKeyOk("/media/d1-a2b3/a/b") && !W.mediaKeyOk("/media//img_0.png"));
  check("URL 编码的穿越（%2e%2e）解码后同样被拒", !W.mediaKeyOk("/media/%2e%2e/img_0.png"));
}

console.log("\n【帖子页组装】buildPostPage");
{
  const rec = {
    slug: "dzk3f9x-7aq2",
    title: `带"引号<和>尖括号的标题`,
    summary: "摘&要",
    body: "正文第一段\n\n第二段 <script>alert(1)</script>",
    images: ["img_0.jpg", "img_1.png"],
    video: "video.mp4",
    date: "2026-09-26T10:00:00.000Z",
  };
  const page = W.buildPostPage(rec, {});

  check("og:title 存在且转义", page.includes(`<meta property="og:title" content="带&quot;引号&lt;和&gt;尖括号的标题">`));
  check("og:url 指向 api 域名的 /p/<slug>", page.includes(`<meta property="og:url" content="https://api.fanxiaodong.org/p/dzk3f9x-7aq2">`));
  check("og:type=article 与 published_time 齐全",
    page.includes(`og:type" content="article"`) && page.includes("article:published_time"));
  check("有封面图 → og:image 绝对地址 + twitter 大图卡",
    page.includes(`<meta property="og:image" content="https://api.fanxiaodong.org/media/dzk3f9x-7aq2/img_0.jpg">`)
    && page.includes("summary_large_image"));
  check("正文 script 在页面里只剩转义文本", !page.includes("<script>alert") && page.includes("&lt;script&gt;"));
  check("两张图都渲染，视频带 controls",
    page.includes("/media/dzk3f9x-7aq2/img_1.png") && page.includes(`<video controls preload="metadata"`));
  check("评论区挂上且指向 /comments（同源，无 CORS）",
    page.includes(`id="comments"`) && page.includes("/comments?post="));

  const noMedia = W.buildPostPage({ ...rec, images: [], video: null }, {});
  check("无图帖：没有 og:image，twitter 退化为 summary 小卡",
    !noMedia.includes("og:image") && noMedia.includes(`twitter:card" content="summary"`));

  const custom = W.buildPostPage(rec, { POST_HOST: "localhost:8787" });
  check("POST_HOST 可换（本地联调渲染域名）", custom.includes("https://localhost:8787/p/dzk3f9x-7aq2"));
}

console.log("\n【MIME 白名单】与服务端 vars / compose 的 LIMITS 三方一致");
{
  const imgKeys = Object.keys(W.POST_MIME_IMG), vidKeys = Object.keys(W.POST_MIME_VIDEO);
  check("图片白名单 4 种", imgKeys.length === 4 && imgKeys.every((m) => m.startsWith("image/")), imgKeys.join(","));
  check("视频白名单 2 种", vidKeys.length === 2 && vidKeys.every((m) => m.startsWith("video/")), vidKeys.join(","));
  // compose.js 的 LIMITS 是纯前端模块（依赖 DOM），这里静态比对源码字符串
  const src = await import("node:fs/promises").then((fs) => fs.readFile(new URL("../shares/compose/compose.js", import.meta.url), "utf8"));
  for (const m of imgKeys.concat(vidKeys)) {
    check(`compose LIMITS 镜像了 ${m}`, src.includes(`"${m}"`));
  }
  check("compose 的 maxImages=4 与服务端默认一致", src.includes("maxImages: 4"));
  check("compose 的 10MB/100MB 与服务端默认一致",
    src.includes("10 * 1048576") && src.includes("100 * 1048576"));
}

console.log("\n【Range 解析】parseHttpRange（部署验证抓到的缺陷）");
{
  check("闭合区间 bytes=0-3 → offset 0 length 4",
    JSON.stringify(W.parseHttpRange("bytes=0-3")) === JSON.stringify({ offset: 0, length: 4 }));
  check("开放式 bytes=100- → 只有 offset",
    JSON.stringify(W.parseHttpRange("bytes=100-")) === JSON.stringify({ offset: 100 }));
  check("无头 / 空串 / 畸形 → null（降级全文 200）",
    W.parseHttpRange(null) === null && W.parseHttpRange("") === null && W.parseHttpRange("bytes=abc") === null);
  check("后缀形式 bytes=-50 → null 降级（R2 不支持该表达，视频拖动不用它）",
    W.parseHttpRange("bytes=-50") === null);
  check("全零区间 bytes=0-0 → length 1",
    W.parseHttpRange("bytes=0-0").length === 1);
}

console.log(`\n${fail === 0 ? "✅ 全部通过" : "⛔ 有失败"}：${pass} 通过 / ${fail} 失败`);
process.exit(fail === 0 ? 0 : 1);
