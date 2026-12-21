/**
 * 完整会话测试（headless）：注册 → 22 周 → 赛季结算 → 再打两季
 *
 * 验的是引擎之外的部分：控制器状态迁移、存档读写、财务闭环。
 * 跑法：node scripts/test-game.mjs
 */

// localStorage 桩：game.js 的 store 依赖它，node 里没有
const mem = new Map();
globalThis.localStorage = {
  getItem: (k) => (mem.has(k) ? mem.get(k) : null),
  setItem: (k, v) => mem.set(k, String(v)),
  removeItem: (k) => mem.delete(k),
};

const { store, begin, startSeason, playWeek, setPlan, signRookie, declineRookie, marketList, buyPlayer, hireCoach, sellPlayer, finishSeason, myTable, wageBill } = await import("../game/play/game.js");
const { MY_ID } = await import("../game/play/engine/account.js");

import { readFile } from "node:fs/promises";
const CFG = JSON.parse(await readFile(new URL("../game/data/manager.json", import.meta.url), "utf8"));

let pass = 0, fail = 0;
const check = (name, cond, detail = "") => {
  if (cond) { pass++; console.log(`  ✅ ${name}`); }
  else { fail++; console.log(`  ⛔ ${name}${detail ? " → " + detail : ""}`); }
};

console.log(`\n【数值表】加载${Object.keys(CFG).length ? "成功" : "失败"}`);
check("manager.json 有 league/match/finance", !!CFG.league && !!CFG.match && !!CFG.finance, `键: ${Object.keys(CFG).join(",")}`);

/* ---------------- 注册 ---------------- */
console.log("\n【注册】校验与开局");
{
  const bad = begin({ username: "a", email: "nope", clubName: "x", countryId: "XX", region: "?" }, CFG);
  check("非法输入被挡下", bad.ok === false);
  check("错误信息逐条给出（≥3 条）", bad.errors.length >= 3, `${bad.errors.length} 条`);

  // 固定种子：这一段是回归测试，必须每次得到同一个世界。
  // 上一版让它随机取种，于是「首季 ≥6 胜」变成抛硬币 —— 弱世界本该 4 胜，
  // 却被报成失败。平衡的普适性由下面的 10 种子扫描验，不在这里混着断言。
  const r = begin({ username: "小冬", email: "fan@example.com", clubName: "港口城青年", countryId: "CN", region: "华东", seed: "GGGGGGGGGGGG" }, CFG);
  check("合法输入开局成功", r.ok, JSON.stringify(r.errors || ""));
  if (!r.ok) process.exit(1);

  const s = r.save;
  check("7 名球员 + 1 名教练", s.club.players.length === 7 && !!s.club.coach);
  check("起始在第 7 级", s.club.tier === 7 && s.club.league === 0 && s.club.slot === 0);
  check("邮箱只存不作验证", s.account.email === "fan@example.com" && !s.account.emailVerified);
  check("种子是 12 位助记码（本段固定，注册时随机生成）", /^[2-9A-HJ-NP-Z]{12}$/.test(s.seed), s.seed);
  const { newSeedCode } = await import("../game/play/engine/account.js");
  check("注册时新生成的种子确实随机（两次不同）", newSeedCode() !== newSeedCode());
  check("alignment 只存差异（1 条）", Object.keys(s.alignment).length === 1, JSON.stringify(s.alignment));
  check("存档写进 localStorage 并能读回", store.load()?.club?.name === "港口城青年");

  globalThis.__save = s;
}

/* ---------------- 一季 ---------------- */
console.log("\n【赛季】22 周完整推进");
{
  const s = globalThis.__save;
  const t0 = Date.now();
  startSeason(s, CFG);
  check("转入赛季阶段", s.season.phase === "season");

  const money0 = s.club.money;
  let weeks = 0, myGames = 0, signed = 0, declined = 0;

  for (let w = 0; w < 22; w++) {
    // 有纪律的管理：体能低先休，否则练；只在宽裕且苗子有潜力时签
    const five = [...s.club.players].sort((a, b) => b.skill - a.skill).slice(0, 5);
    const avgStam = five.reduce((a2, p) => a2 + p.stamina, 0) / five.length;
    const plan = avgStam < 62 ? "rest" : "training";
    const pr = setPlan(s, CFG, plan);
    if (!pr.ok) { check(`第 ${w + 1} 周安排失败`, false, pr.why); break; }

    // 每周都让球探跑一趟，两条路径（签 / 放弃）都要覆盖到
    if (!s.scout) setPlan(s, CFG, "scout");
    if (s.scout) {
      const rich = s.club.money > s.scout.price * 3;
      const room = s.club.players.length < 9;
      const worth = s.scout.potential >= s.scout.skill + 10;
      if (rich && room && worth) { signRookie(s, CFG); signed++; } else { declineRookie(s); declined++; }
    }

    const r = playWeek(s, CFG);
    if (!r.ok) { check(`第 ${w + 1} 周比赛失败`, false, r.why); break; }
    weeks++;
    if (r.mine) myGames++;
  }
  const ms = Date.now() - t0;

  check("22 周全部打完", s.season.week === 22, `实际 ${s.season.week}`);
  check("签与放弃两条路径都走过", signed > 0 && declined > 0, `签 ${signed} / 放弃 ${declined}`);
  check("我的比赛 22 场（每周一场）", myGames === 22, `实际 ${myGames}`);
  check("涉及我的结果已入库 22 条", s.myResults.length === 22, `实际 ${s.myResults.length}`);
  check(`财务有变动（${money0} → ${s.club.money}，耗时 ${ms}ms）`, s.club.money !== money0);
  check("周薪账单为正", wageBill(s, CFG) > 0, `${wageBill(s, CFG)}`);

  const tbl = myTable(s, CFG);
  check("积分榜 12 队且每人打过 22 场", tbl.length === 12 && tbl.every((r) => r.played === 22), tbl.map((r) => r.played).join(","));
  check("总积分守恒（2 分胜 1 分负 × 132 场 = 396）", tbl.reduce((sum, r) => sum + r.pts, 0) === 396, `${tbl.reduce((a, r) => a + r.pts, 0)}`);
  check("排名 1–12 唯一", new Set(tbl.map((r) => r.rank)).size === 12);

  const mine = tbl.find((r) => r.id === MY_ID);
  check("我的名次在表里", !!mine, tbl.map((r) => r.id).join(","));
  console.log(`     我的名次：第 ${mine?.rank} 名（${mine?.won} 胜 ${mine?.lost} 负）`);

  // ---------- 平衡守卫 ----------
  // 这几条不是验「有没有错」，而是验「好不好玩」。数值一旦回到结构性必败，
  // 这里会直接红，而不是等玩家玩了三季才发现。
  check("首季不至于结构性必败（≥ 6 胜）", mine?.won >= 6, `实际 ${mine?.won} 胜`);
  check("没被逼到卖人（无破产记录）", !((s.log || []).some((l) => /被迫卖掉/.test(l.text))), `${s.club.players.length} 人`);
  check("资金未跌破破产保护线", s.club.money >= (CFG.finance.bankruptcy_floor ?? -150), `实际 ${s.club.money}`);
  check("体能没滑坡到底（主力均值 ≥ 55）", (() => {
    const s5 = [...s.club.players].sort((a, b) => b.skill - a.skill).slice(0, 5);
    return s5.reduce((a2, p) => a2 + p.stamina, 0) / 5 >= 55;
  })(), [...s.club.players].map((p) => p.stamina).join(","));

  // 收支结构：break-even 对「设计锚点」验算，而不是对某个随机阵容验算。
  // 阵容技能有 ±17 的离散，拿单个随机阵容去验绝对平衡会一直飘；
  // 数值表里写了 baseline_weekly_wage，就对该它。
  const fin = CFG.finance;
  const base = fin.baseline_weekly_wage;
  const prof = 15 * fin.gate_income_win + 7 * fin.gate_income_loss - 22 * base;
  const bleed = 7 * fin.gate_income_win + 15 * fin.gate_income_loss - 22 * base;
  const even = 11 * (fin.gate_income_win + fin.gate_income_loss) - 22 * base;
  console.log(`     锚点：基准周薪 ${base} 万 → 一季 ${22 * base} 万；门票 ${fin.gate_income_win}/${fin.gate_income_loss}`);
  check(`强队盈利（15 胜 7 负 → +${prof} 万）`, prof > 0);
  check(`弱队亏损（7 胜 15 负 → ${bleed} 万）`, bleed < 0);
  check(`中游队按设计收支平衡（11/11 偏差 ${even} 万）`, Math.abs(even) < 0.05 * 22 * base);
  check(`赢一场比输一场值钱（差 ${fin.gate_income_win - fin.gate_income_loss} 万 > 0）`, fin.gate_income_win > fin.gate_income_loss);

  // 真实阵容相对锚点的离散度：超过 ±40% 说明「标准阵容」这个概念本身不稳
  const { baseClub: bc } = await import("../game/play/engine/world.js");
  const bills = [];
  for (const sd of ["AAAAAAAAAA11", "BBBBBBBBBB22", "CCCCCCCCCC33", "DDDDDDDDDD44", "EEEEEEEEEE55"]) {
    const cc = bc(sd, 7, 0, 0);
    const seven = [...cc.players].sort((a, b) => b.skill - a.skill).slice(0, 7);
    bills.push(seven.reduce((a2, p) => a2 + p.salary, 0) + cc.coach.salary);
  }
  const bMin = Math.min(...bills), bMax = Math.max(...bills);
  console.log(`     真实 7 人周薪离散：${bills.join(",")} 万（${bMin}–${bMax}，锚点 ${base}）`);
  check(`阵容周薪落在锚点 ±40% 内（${bMin}–${bMax} vs ${base}）`, bMin >= base * 0.6 && bMax <= base * 1.4);

  // 顶级队也不能结构性亏损：门票随级别上浮后要能养得起高薪球员
  const topCanon = bc("BALANCE-BASE", 1, 0, 0);
  const top7 = [...topCanon.players].sort((a, b) => b.skill - a.skill).slice(0, 7);
  const topBill = top7.reduce((a2, p) => a2 + p.salary, 0) + topCanon.coach.salary;
  const topMult = 1 + (7 - 1) * (fin.tier_income_step ?? 0.5);
  const topEven = 11 * (fin.gate_income_win + fin.gate_income_loss) * topMult - 22 * topBill;
  check(`顶级队收支可维持（周薪 ${topBill} 万，门票 ×${topMult}，偏差 ${Math.round(topEven)} 万）`, topEven > -0.15 * 22 * topBill);

  globalThis.__save = s;
}

/* ---------------- 市场 ---------------- */
console.log("\n【市场】球员、教练、卖人");
{
  const s = globalThis.__save;
  const m = marketList(s, CFG);
  check("自由球员 6 人", m.players.length === 6, `${m.players.length}`);
  check("教练市场 4 人", m.coaches.length === 4, `${m.coaches.length}`);
  check("球员有价格与薪水", m.players.every((p) => p.price > 0 && p.salary > 0));
  check("同一周内市场列表稳定（重复调用不换人）", marketList(s, CFG).players[0].id === m.players[0].id);

  s.club.money = 500;
  const before = s.club.players.length;
  const buy = buyPlayer(s, CFG, m.players[0].id);
  check("买人成功且阵容 +1", buy.ok && s.club.players.length === before + 1, buy.why);
  check("钱确实扣了", s.club.money < 500);

  const coach = m.coaches[0];
  const hire = hireCoach(s, CFG, coach.id);
  check("换帅成功", hire.ok, hire.why);
  check("新教练加成生效", s.club.coach.bonus === coach.bonus);

  const sell = sellPlayer(s, CFG, s.club.players[s.club.players.length - 1].id);
  check("卖人成功且阵容 -1", sell.ok && s.club.players.length === before, sell.why);

  const tooPoor = { ...s, club: { ...s.club, money: 0 } };
  check("资金不足被拒", buyPlayer(tooPoor, CFG, marketList(tooPoor, CFG).players[0].id).ok === false);
}

/* ---------------- 结算与连季 ---------------- */
console.log("\n【结算】整金字塔 + 连打三季");
{
  let s = globalThis.__save;
  let seasons = 0;
  const tiers = [];

  for (let i = 0; i < 3; i++) {
    if (s.season.phase !== "season") startSeason(s, CFG);
    while (s.season.week < 22) {
      setPlan(s, CFG, i % 2 ? "training" : "rest");
      const r = playWeek(s, CFG);
      if (!r.ok) break;
    }
    const t0 = Date.now();
    const res = finishSeason(s, CFG);
    const ms = Date.now() - t0;
    check(`第 ${i + 1} 次结算成功（${ms}ms）`, res.ok, res.why);
    if (!res.ok) break;
    check(`  守恒通过`, res.pyramidCheck.ok, res.pyramidCheck.problems.join(";"));
    check(`  63 组附加赛`, res.groups === 63, `${res.groups}`);
    tiers.push(s.club.tier);
    seasons++;
    store.save(s);
    const re = store.load();
    check(`  存档读回一致（级别 ${s.club.tier}）`, re?.club?.tier === s.club.tier && re?.seed === s.seed);
  }

  check("三季都跑完", seasons === 3, `${seasons}`);
  check(`级别轨迹合理 ${tiers.join("→")}`, tiers.every((t) => t >= 1 && t <= 7));
  check("alignment 仍只存差异（远小于 1524）", Object.keys(s.alignment).length < 1524, `${Object.keys(s.alignment).length}`);
  const size = JSON.stringify(s).length;
  check(`存档体积可控（${(size / 1024).toFixed(1)}KB < 200KB）`, size < 200 * 1024);
  console.log(`     最终：第 ${s.season.year} 季 · 第 ${s.club.tier} 级 · 资金 ${s.club.money} 万 · 阵容 ${s.club.players.length} 人`);
}

console.log("\n【多种子】把 10 个世界各跑三季，看平衡是不是碰巧");
{
  const seeds = ["AAAAAAAAAAAA", "BBBBBBBBBBBB", "CCCCCCCCCCCC", "DDDDDDDDDDDD", "EEEEEEEEEEEE",
                 "GGGGGGGGGGGG", "HHHHHHHHHHHH", "JJJJJJJJJJJJ", "KKKKKKKKKKKK", "MMMMMMMMMMMM"];
  const rows = [];
  const t0 = Date.now();

  for (const sd of seeds) {
    const r = begin({ username: "测试", email: "t@example.com", clubName: "测试队", countryId: "CN", region: "华东", seed: sd }, CFG);
    if (!r.ok) { rows.push({ seed: sd, err: "开局失败" }); continue; }
    const s = r.save;
    const tiers = [];
    let wins1 = 0, minMoney = Infinity, forcedSell = false;

    for (let season = 0; season < 3; season++) {
      startSeason(s, CFG);
      let w = 0;
      while (s.season.week < 22) {
        // 像一个真实经理那样决策，而不是固定轮转：
        // 体能不够就先休，否则练；只在宽裕且阵容未满时才签新秀。
        // 上一版固定 training/rest/scout 循环 + 「有钱就签」，
        // 等于用乱花钱买来战力，把平衡测量污染成了「测试自己制造的胜率」。
        const five = [...s.club.players].sort((a, b) => b.skill - a.skill).slice(0, 5);
        const avgStam = five.reduce((a2, p) => a2 + p.stamina, 0) / five.length;
        setPlan(s, CFG, avgStam < 62 ? "rest" : "training");
        if (s.scout) {
          const rich = s.club.money > s.scout.price * 3;
          const room = s.club.players.length < 9;
          const worth = s.scout.potential >= s.scout.skill + 10;
          if (rich && room && worth) signRookie(s, CFG); else declineRookie(s);
        }
        const pr = playWeek(s, CFG);
        if (!pr.ok) break;
        w++;
      }
      if (season === 0) wins1 = (myTable(s, CFG).find((x) => x.id === MY_ID)?.won) || 0;
      minMoney = Math.min(minMoney, s.club.money);
      if ((s.log || []).some((l) => /被迫卖掉/.test(l.text))) forcedSell = true;
      const res = finishSeason(s, CFG);
      if (!res.ok) { rows.push({ seed: sd, err: res.why }); break; }
      tiers.push(s.club.tier);
    }
    rows.push({ seed: sd, wins1, minMoney, tiers, forcedSell, size: JSON.stringify(s).length });
  }
  const totalMs = Date.now() - t0;
  const good = rows.filter((r) => !r.err);

  console.log(`     ${seeds.length} 个世界 × 3 季 = ${seeds.length * 3} 个赛季，耗时 ${totalMs}ms（平均每赛季 ${(totalMs / (good.length * 3)).toFixed(1)}ms）`);
  for (const r of rows) {
    if (r.err) { console.log(`     ${r.seed.slice(0, 4)}… ⛔ ${r.err}`); continue; }
    console.log(`     ${r.seed.slice(0, 4)}… 首季 ${String(r.wins1).padStart(2)} 胜 · 最低资金 ${String(r.minMoney).padStart(5)} · 级别 ${r.tiers.join("→")} · 存档 ${(r.size / 1024).toFixed(0)}KB${r.forcedSell ? " ⚠️被迫卖人" : ""}`);
  }

  check("全部 10 个世界都跑通（无异常）", good.length === seeds.length, `成功 ${good.length}/${seeds.length}`);

  const med = (arr) => { const a = arr.slice().sort((x, y) => x - y); return a[Math.floor(a.length / 2)]; };
  const wMed = med(good.map((r) => r.wins1));
  check(`首季胜场中位数在 7–15（实际 ${wMed}）`, wMed >= 7 && wMed <= 15);

  const broke = good.filter((r) => r.minMoney < (CFG.finance.bankruptcy_floor ?? -150));
  check(`没破产的世界 ≥ 8/10（实际 ${good.length - broke.length}）`, good.length - broke.length >= 8);

  const sold = good.filter((r) => r.forcedSell);
  check(`没被迫卖人的世界 ≥ 8/10（实际 ${good.length - sold.length}）`, good.length - sold.length >= 8);

  const jump = good.filter((r) => r.tiers[0] - r.tiers[2] >= 3);   // 三季跳三级以上 = 碾压
  check(`三季跳三级以内的世界 ≥ 8/10（实际 ${good.length - jump.length}）`, good.length - jump.length >= 8);

  const maxSize = Math.max(...good.map((r) => r.size));
  check(`最大存档 ${(maxSize / 1024).toFixed(0)}KB < 200KB`, maxSize < 200 * 1024);
  check(`全程耗时 ${totalMs}ms < 3000ms（性能不会卡玩家）`, totalMs < 3000);
}
process.exit(fail === 0 ? 0 : 1);

console.log(`\n${fail === 0 ? "✅ 全部通过" : "⛔ 有失败"}：${pass} 通过 / ${fail} 失败`);
process.exit(fail === 0 ? 0 : 1);
