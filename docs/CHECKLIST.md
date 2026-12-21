# 站点点检清单

> 2026-12-20 上线首日写完这份清单，因为这一天踩过的坑（526 死锁、证书卡 47 小时、CNAME 文件、邮箱泄露）每一个都值得一条对应的检查。
> 域名：`fanxiaodong.org` · 仓库：`fanxiaodong96/personal-site` · 托管：GitHub Pages（main 根目录）

## 每周过一遍（约 2 分钟）

1. **手机开 `https://fanxiaodong.org`** —— 能打开、地址栏是锁标志，这一条胜过所有命令行检查
2. **DNS 没漂** —— 三条命令的第 1 条，期望 4 个 `185.199.x.153`；出现 `172.67`/`104.21` 说明有记录被切回了橙云
3. **证书没过期** —— 第 2 条命令看 `notAfter`；正常由 GitHub 自动续期，看到临期（<14 天）才需要警觉
4. **动过东西就看构建** —— 每次 push 后 `gh api repos/fanxiaodong96/personal-site/pages/builds/latest --jq .status`，`built` 才算数
5. **新发帖子的三向同步** —— 清单 `posts.json` ↔ 目录 ↔ 详情页 og 标签；用仓库自检脚本（见下）

## 出问题时的三条定位命令

按访客的旅程排：先问「名字指到哪」→ 再问「那边出示什么证书」→ 最后问「端到端什么状态」。

```bash
# ① DNS：访客会被带到谁那里？
dig +short A fanxiaodong.org

# ② 证书：GitHub 边缘对这个名字出示什么、有效期到哪天
echo | openssl s_client -connect 185.199.108.153:443 \
  -servername fanxiaodong.org 2>/dev/null \
  | openssl x509 -noout -subject -dates

# ③ 端到端：浏览器视角的最终状态码（不带 -k，证书有问题它会暴露）
curl -s -o /dev/null -w "%{http_code}\n" https://fanxiaodong.org/
```

## 症状 → 病因速查（全部是踩过或查过的真实情况）

| 现象 | 病因 | 处置 |
|---|---|---|
| ① 答出 `172.67.x`/`104.21.x` | 记录被切回橙云 | Cloudflare 里切回 DNS only；**别去改 SSL 模式**，那是死路 |
| ② 出示 `CN=*.github.io` | 域名证书未签发/未部署 | 仓库 Settings → Pages：Remove → 重填域名 → Save，几分钟到几小时 |
| ③ 返回 **526** | 流量走了 Cloudflare 旧缓存路径，而它回源 GitHub 的链路断了 | 正常是临时的（飞行模式开关清 DNS）；持续存在就查① |
| ③ 返回 **404** 但构建是 built | 仓库根的 `CNAME` 文件丢了（常见于生成器强推覆盖） | `git ls-tree main --name-only \| grep CNAME` 确认；没了就重做 Pages 域名设置 |
| 整站样式没了 | `style.css` 路径断或 CDN 缓存 | Cmd/Ctrl+Shift+R 强刷；再查 `curl -sI https://fanxiaodong.org/style.css` |
| 评论内容拉不到 | Worker 未部署 / `api` 记录没开**橙云**（与站点相反！） | 正文不受影响是设计内行为；后端问题查 `https://api.fanxiaodong.org/health` |

## 改动引擎之后要跑审计

改了 `game/play/` 下任何引擎代码，除了两套测试还要跑审计（它验的是账目，不是断言）：

```bash
node scripts/audit-season.mjs     # 无模拟模式跑完一整季，62 个操作 × 734 项验算
```

它把随机从路径里拿掉（`opts.deterministic`），所以能逐周核对
「资金变动 = 赞助 + 门票 + 分成 − 工资」。上一版靠它抓到三个静默缺陷：
同周反复 `setPlan` 刷满体能、季前白送一次训练、结算用期末阵容改写已打完的赛季。

## 发布新内容前的固定动作

```bash
cd /Users/fanxiaodong/project/personal-site
python3 scripts/check.py        # 全站链接/导航/清单同步自检
git diff                        # 看清改了什么
git add <点名文件>              # 别用 . ，防止把无关文件带进公开仓库
git commit -m "说清这次改了什么"
git push
```

**push 前最后一眼**：新文件里有没有真实邮箱、项目内部代号、不想公开的人名。
这是公开仓库，一次提交即永久——删掉也没用，历史里翻得到。

## 改完算错的口径，重跑基于它的实测

本轮真实踩到的：修掉「结算用期末阵容重算已打完的赛季」这个名次 bug 后，
上一轮写在文档里的「球探净亏损」结论整个失效（差异从 297 万缩到 4 万，方向还反了）。
凡是**用实测数据支撑的设计判断**，在改动下列任一项后都要重跑：

- 名次 / 积分 / 升降级的算口径
- 奖金、收入、工资的结算时序
- 任何被下游当结论引用的数字

纪律：结论旁边记下「测于哪个版本」，口径一变，旧结论自动视为待验，而不是继续引用。

## 三条纪律（来自上线首日的教训）

1. **灰云/橙云是逐条记录的属性**：站点记录（@、www）必须灰云，API 子域必须橙云，别一刀切
2. **证书没就绪前 Enforce HTTPS 是灰的**——它是信号不是故障；灰了别硬点，查病因表第 ② 条
3. **改完 DNS 别来回拨**：每次变动全球要重等 TTL，二十分钟的事能拖成两小时
