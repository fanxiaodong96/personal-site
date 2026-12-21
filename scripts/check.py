#!/usr/bin/env python3
"""
全站自检：链接、导航一致性、发布清单三向同步、敏感信息。
用法：cd 到仓库根目录，python3 scripts/check.py
全部通过退出码 0；任何问题退出码 1（可以直接接进 CI）。
"""
import json, os, re, sys, html, glob, posixpath

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
os.chdir(ROOT)

NAV = ["首页", "篮球经理", "英语实践", "发布", "开发日志"]
# 敏感串名单。
#
# ⚠️ 真实名单**不进仓库**：上一版把它写在这个文件里，于是「防泄漏的扫描器」
# 自己成了全站唯一泄露点（grep 整个仓库只命中它自己）。
# 现在名单放在 scripts/forbidden.json（已 gitignore），仓库里只有下面这些
# 通用形状检查，以及一份 forbidden.example.json 说明格式。
GENERIC = [
    r"sk-[A-Za-z0-9]{16,}",            # OpenAI 风格密钥
    r"gh[pousr]_[A-Za-z0-9]{20,}",     # GitHub token
    r"-----BEGIN [A-Z ]*PRIVATE KEY-----",
    r"AKIA[0-9A-Z]{16}",               # AWS key
]
FORBIDDEN_LOCAL = os.path.join(os.path.dirname(os.path.abspath(__file__)), "forbidden.json")
FORBIDDEN = []
if os.path.exists(FORBIDDEN_LOCAL):
    import json as _json
    try:
        FORBIDDEN = [x for x in _json.load(open(FORBIDDEN_LOCAL, encoding="utf-8")) if isinstance(x, str) and x]
    except Exception:
        print("⚠️ scripts/forbidden.json 解析失败，本轮只跑通用形状检查")

problems = []
def bad(msg): problems.append(msg)

pages = sorted(glob.glob("**/*.html", recursive=True))
strip = lambda s: re.sub(r"<!--.*?-->", "", s, flags=re.S)

# 1) 链接与锚点
ok = 0
for p in pages:
    d = os.path.dirname(p).replace(os.sep, "/")
    s = strip(open(p, encoding="utf-8").read())
    ids = set(re.findall(r'id="([^"]+)"', s))
    refs = re.findall(r'(?:href|src)="([^"]+)"', s)
    refs += [m.group(1) for m in re.finditer(r'content="(https://fanxiaodong\.org[^"]*)"', s)]
    for h in refs:
        h = html.unescape(h)
        if h.startswith(("mailto:", "tel:", "http://localhost", "https://api.", "https://twitter",
                         "https://service.weibo", "https://t.me", "https://github.com")):
            ok += 1; continue
        if h.startswith("https://fanxiaodong.org"):
            t = h.replace("https://fanxiaodong.org/", "").split("#")[0].rstrip("/")
            if os.path.exists(t) or os.path.exists(os.path.join(t, "index.html")): ok += 1
            else: bad(f"{p}: meta 指向不存在的资源 → {h}")
            continue
        if h.startswith("http"): ok += 1; continue
        if h.startswith("#"):
            if h[1:] in ids: ok += 1
            else: bad(f"{p}: 页内锚点 {h} 不存在")
            continue
        path, _, frag = h.partition("#")
        rel = (path or ".") + ("index.html" if path.endswith("/") else "")
        fp = posixpath.normpath(posixpath.join(d, rel))
        if not os.path.exists(fp): bad(f"{p}: 链接 {h} → {fp} 不存在")
        elif frag and frag not in open(fp, encoding="utf-8", errors="ignore").read():
            bad(f"{p}: 锚点 {h} 在 {fp} 里不存在")
        else: ok += 1

# 2) 导航：五入口齐全、aria-current 恰好一个且指向本页
for p in pages:
    s = strip(open(p, encoding="utf-8").read())
    nav = re.search(r'<nav aria-label="主导航">(.*?)</nav>', s, re.S)
    if not nav: bad(f"{p}: 缺主导航"); continue
    body = nav.group(1)
    items = re.findall(r"<li><a\s[^>]*>(.*?)</a></li>", body)
    cur = re.findall(r'<li><a\s[^>]*aria-current="page"[^>]*>(.*?)</a></li>', body)
    if items != NAV: bad(f"{p}: 导航项不齐或顺序错 → {items}")
    if len(cur) != 1: bad(f"{p}: aria-current 应为 1 个，实际 {len(cur)}")

# 3) 发布清单三向同步
mf = "shares/posts.json"
if os.path.exists(mf):
    m = json.load(open(mf, encoding="utf-8"))
    slugs = {p["slug"] for p in m["posts"]}
    dirs = {d for d in os.listdir("shares/p") if os.path.isdir(f"shares/p/{d}") and d != "share.js"}
    for s in slugs - dirs: bad(f"posts.json: {s} 有清单无页面（点了 404）")
    for s in dirs - slugs: bad(f"shares/p/{s}: 有页面没进清单（列表看不到）")
    for p in m["posts"]:
        f = f"shares/{p['href']}index.html"
        if not os.path.exists(f): continue
        s = open(f, encoding="utf-8").read()
        g = lambda k: (re.search(rf'<meta property="og:{k}" content="([^"]*)"', s) or [None, ""])[1]
        if g("title") != p["title"]: bad(f"{f}: og:title 与清单不一致")
        if g("description") != p["summary"]: bad(f"{f}: og:description 与清单不一致")
        if g("url") != f"https://fanxiaodong.org/shares/{p['href']}": bad(f"{f}: og:url 与清单不一致")

# 4) 敏感信息（扫全部被跟踪文本文件；二进制跳过）
for f in glob.glob("**/*", recursive=True):
    if os.path.isdir(f) or "/.git/" in f + "/" or f.startswith("scripts/"): continue
    if not f.endswith((".html", ".css", ".js", ".json", ".md", ".txt", ".toml", "CNAME", ".example", ".gitignore")): continue
    try: t = open(f, encoding="utf-8").read()
    except Exception: continue
    for w in FORBIDDEN:
        if w in t: bad(f"{f}: 含本地名单中的敏感串（第 {FORBIDDEN.index(w) + 1} 项）")
    for rx in GENERIC:
        if re.search(rx, t): bad(f"{f}: 命中密钥形状 {rx}")

print(f"页面 {len(pages)} 个 · 链接引用 {ok} 条")
if problems:
    print(f"问题 {len(problems)} 处:")
    for x in problems: print("  ✗", x)
    sys.exit(1)
print("✅ 全部通过")
