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

const { store, begin, startSeason, playWeek, setPlan, signRookie, declineRookie, marketList, buyPlayer, hireCoach, sellPlayer, finishSeason, myTable, wageBill, setLineup, autoSetLineup } = await import("../game/play/game.js");
const { MY_ID } = await import("../game/play/engine/account.js");
  const { teamStrength } = await import("../game/play/engine/world.js");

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
  // 上限放在「每赛季」而不是「总计」：总计会随扫描规模线性增长，
  // 拿它当玩家体验指标是错的 —— 玩家一次只打一场比赛（约 1ms），
  // 只有赛季结算会跑全金字塔。排阵上线后每赛季涨了约 2.4 倍
  // （每支球队都要算 autoLineup），所以这里按每赛季设闸。
  const perSeason = totalMs / (good.length * 3);
  check(`每赛季结算 ${perSeason.toFixed(1)}ms < 200ms（玩家只在赛季末遇到它）`, perSeason < 200);
  check(`单次比赛推进不卡（22 周 < 400ms）`, (() => {
    const t = Date.now();
    const rr = begin({ username: "性能", email: "p@example.com", clubName: "性能队", countryId: "CN", region: "华东", seed: "PERFPERFPERF" }, CFG);
    const ss = rr.save;
    startSeason(ss, CFG);
    while (ss.season.week < 22) { setPlan(ss, CFG, "rest"); if (!playWeek(ss, CFG).ok) break; }
    return Date.now() - t < 400;
  })());
}

/* ---------------- 7. 手动排首发的会话行为 ---------------- */
console.log("\n【排阵】手动首发与存档的交互");
{
  const L = await import("../game/play/engine/lineup.js");
  const { MY_ID } = await import("../game/play/engine/account.js");

  // 独立一局，避免污染前面的存档
  const r = begin({ username: "排阵测试", email: "l@example.com", clubName: "试验田", countryId: "CN", region: "华北", seed: "LINEUPLINEUP" }, CFG);
  check("开局成功", r.ok);
  const s = r.save;

  check("开局就带 lineup（不是留空）", Array.isArray(s.club.lineup) && s.club.lineup.length === 5, JSON.stringify(s.club.lineup));
  check("开局 lineup 位置覆盖完整", L.lineupReport(s.club, s.club.lineup).every((x) => x.kind === "native"));

  // --- 非法提交被逐条拒绝 ---
  const bad1 = setLineup(s, CFG, s.club.lineup.slice(0, 4));
  check("4 人被拒且有原因", !bad1.ok && bad1.errors.length >= 1, JSON.stringify(bad1.errors));
  const dup = [s.club.lineup[0], s.club.lineup[0], ...s.club.lineup.slice(1, 4)];
  const bad2 = setLineup(s, CFG, dup);
  check("重复球员被拒", !bad2.ok);
  const bad3 = setLineup(s, CFG, ["ghost", ...s.club.lineup.slice(0, 4)]);
  check("外来 id 被拒", !bad3.ok);
  check("被拒时原 lineup 保持不变", s.club.lineup.length === 5);

  // --- 合法提交生效 ---
  const bench = s.club.players.find((p) => !s.club.lineup.includes(p.id));
  const want = [bench.id, ...s.club.lineup.slice(0, 4)];
  const ok = setLineup(s, CFG, want);
  check("合法排阵生效", ok.ok, JSON.stringify(ok.errors || ""));
  check("lineup 已更新为玩家那份", s.club.lineup.includes(bench.id));
  check("记事里留下了一条排阵记录", (s.log || []).some((l) => /调整首发/.test(l.text)));
  check("返回位置适配度与逐位报告", typeof ok.fit === "number" && ok.report.length === 5);

  // --- 训练只作用于首发 ---
  startSeason(s, CFG);
  const target = s.club.lineup[0];
  const before = s.club.players.find((x) => x.id === target).skill;
  const benched = s.club.players.find((x) => !s.club.lineup.includes(x.id));
  const benchedBefore = benched.skill;
  for (let i = 0; i < 6; i++) { setPlan(s, CFG, "training"); playWeek(s, CFG); }
  const after = s.club.players.find((x) => x.id === target).skill;
  check("首发球员训练后有变化", after !== before || after >= Math.min(99, s.club.players.find((x) => x.id === target).potential), `${before} → ${after}`);
  check("替补技能不受训练影响", benched.skill === benchedBefore, `${benchedBefore} → ${benched.skill}`);

  // --- 体能只扣首发 ---
  // 上一版这里断言「替补体能必须变化」，但替补没打过比赛、每周 +12，
  // 六周后早已顶到 100，Math.min(100, …) 之后自然不再动 —— 那是 clamp 的正常行为，
  // 不是 recoverAll 没生效。所以先把全员体能压回低位，再验精确增量。
  const rec = CFG.player_model.stamina_natural_recovery;
  const costW = CFG.player_model.stamina_match_cost_win;
  const costL = CFG.player_model.stamina_match_cost_loss;
  s.club.players.forEach((p) => (p.stamina = 60));
  const lin = [...s.club.lineup];
  const st = Object.fromEntries(s.club.players.map((p) => [p.id, p.stamina]));
  const wr = playWeek(s, CFG);
  const moved = Object.fromEntries(s.club.players.map((p) => [p.id, p.stamina]));

  const benchIds = s.club.players.filter((p) => !lin.includes(p.id)).map((p) => p.id);
  check("替补只吃自然恢复（+${rec}）".replace("${rec}", rec), benchIds.every((id) => moved[id] === 60 + rec),
    benchIds.map((id) => `${id.slice(-3)}:${moved[id]}`).join(","));

  const mine = wr.mine;
  const iWon = mine && mine.winner === MY_ID;
  const cost = iWon ? costW : costL;
  check(`首发吃「恢复 ${rec} − 比赛 ${cost}」的净值`, lin.every((id) => moved[id] === 60 + rec - cost),
    `我 ${iWon ? "胜" : "负"}，首发 ${lin.map((id) => moved[id]).join(",")}`);
  // 赢球净 0、输球净 −4：赢球不累、输球才累。上一版断言「消耗必须大于恢复」
  // 是我凭空加的假设，恰好把这条真实设计判成了失败。改验它实际该有的形状。
  check("首发体能净值不为正（打比赛不会白赚体能）", rec - cost <= 0, `净 ${rec - cost}`);
  check("输球比赢球更累", costL > costW);
  // min_stamina 不在数值表里（代码用 ?? 20 兜底），测试直接读会得到 undefined，
  // 于是 `x >= undefined` 恒假 —— 断言自己坏了，不是实现坏了。
  const floor = CFG.player_model.min_stamina ?? 20;
  check(`体能不会跌破下限 ${floor}`, s.club.players.every((p) => p.stamina >= floor),
    s.club.players.map((p) => p.stamina).join(","));

  // --- 卖掉首发后 lineup 自愈 ---
  const sold = s.club.lineup[0];
  const sr = sellPlayer(s, CFG, sold);
  check("卖掉首发成功", sr.ok, sr.why);
  check("lineup 不再含被卖的人", !s.club.lineup.includes(sold), s.club.lineup.join(","));
  check("lineup 自动补齐到 5 人", s.club.lineup.length === 5, `${s.club.lineup.length}`);
  check("lineup 全部是本队现存球员", s.club.lineup.every((id) => s.club.players.some((p) => p.id === id)));

  // --- 签新秀后 lineup 不被自动塞入 ---
  const n0 = s.club.lineup.length;
  s.club.money = 900;
  setPlan(s, CFG, "scout");
  if (s.scout) { s.scout.price = 10; s.scout.salary = 1; signRookie(s, CFG); }
  check("签新秀不自动挤掉现有首发", s.club.lineup.length === n0, `${s.club.lineup.length}`);
  check("新球员进了阵容但坐在替补", s.club.players.some((p) => !s.club.lineup.includes(p.id)));

  // --- 交回自动排阵 ---
  const ar = autoSetLineup(s, CFG);
  check("交回自动排阵成功", ar.ok);
  check("自动排阵后位置覆盖", L.lineupReport(s.club, s.club.lineup).filter((x) => x.kind === "native").length >= 3,
    L.lineupReport(s.club, s.club.lineup).map((x) => x.kind).join(","));

  // --- 跨季：退役后 lineup 仍合法 ---
  while (s.season.week < 22) { setPlan(s, CFG, "rest"); playWeek(s, CFG); }
  const fr = finishSeason(s, CFG);
  check("结算成功", fr.ok, fr.why);
  check("跨季后 lineup 仍是 5 个有效球员", s.club.lineup.length === 5 && s.club.lineup.every((id) => s.club.players.some((p) => p.id === id)),
    `${s.club.lineup.length} / ${s.club.players.map((p) => p.id).join(",")}`);
  check("跨季后可继续排阵", setLineup(s, CFG, [...s.club.lineup]).ok);

  // --- 存档往返：lineup 必须跟着存下来 ---
  store.save(s);
  const back = store.load();
  check("读档后 lineup 一致", JSON.stringify(back.club.lineup) === JSON.stringify(s.club.lineup),
    `${JSON.stringify(back.club.lineup)} vs ${JSON.stringify(s.club.lineup)}`);
}


/* ---------------- 8. 合同与谈判的会话行为 ---------------- */
console.log("\n【合同·会话】到期、谈判、守恒与存档");
{
  const K = await import("../game/play/engine/contract.js");
  const L = await import("../game/play/engine/lineup.js");
  const { MY_ID } = await import("../game/play/engine/account.js");

  const fresh = (seed, clubName) => begin({
    username: "合同测试", email: "k@example.com", clubName, countryId: "CN", region: "华东", seed,
  }, CFG);

  // --- 开局就带合同 ---
  const r0 = fresh("CONTRACTSEED", "试验田二号");
  const s = r0.save;
  check("开局成功", r0.ok);
  check("每名球员都带合同", s.club.players.every((p) => p.contract && p.contract.years >= 1),
    s.club.players.map((p) => p.contract?.years).join(","));
  check("主教练带合同", !!s.club.coach?.contract && s.club.coach.contract.years >= 1);
  // 分布要用多个 seed 验，不能拿单个 seed 断言「参差」——
  // 上一版就是单 seed 断言，而旧分配下有 3.2% 的概率 7 人全同期到期（flaky）。
  check("初始合同到期季落在 1–3 季内", s.club.players.every((p) => p.contract.expiresSeason >= 1 && p.contract.expiresSeason <= 3),
    s.club.players.map((p) => p.contract.expiresSeason).join(","));
  check("跨 12 个 seed：到期季不是全体同一年（分布真的散开）", (() => {
    const seeds = ["AAAABBBBCCCC","DDDDDDDDEEEE","FFFFFFFFFF11","GGGGGGGGGG22","HHHHHHHHHH33",
                   "JJJJJJJJJJ44","KKKKKKKKKK55","MMMMMMMMMM66","NNNNNNNNNN77","PPPPPPPPPP88",
                   "QQQQQQQQQQ99","RRRRRRRRRRAA"];
    for (const sd of seeds) {
      const rr = begin({ username: "分布", email: "d@example.com", clubName: "分布队", countryId: "CN", region: "华东", seed: sd }, CFG);
      const ys = new Set(rr.save.club.players.map((p) => p.contract.expiresSeason));
      if (ys.size < 2) return false;
    }
    return true;
  })());
  check("跨 12 个 seed：没有哪个赛季出现全员同年到期（开局就被掏空）", (() => {
    const seeds = ["AAAABBBBCCCC","DDDDDDDDEEEE","FFFFFFFFFF11","GGGGGGGGGG22","HHHHHHHHHH33",
                   "JJJJJJJJJJ44","KKKKKKKKKK55","MMMMMMMMMM66","NNNNNNNNNN77","PPPPPPPPPP88",
                   "QQQQQQQQQQ99","RRRRRRRRRRAA"];
    for (const sd of seeds) {
      const rr = begin({ username: "分布", email: "d@example.com", clubName: "分布队", countryId: "CN", region: "华东", seed: sd }, CFG);
      const cnt = {};
      rr.save.club.players.forEach((p) => { cnt[p.contract.expiresSeason] = (cnt[p.contract.expiresSeason] || 0) + 1; });
      if (Math.max(...Object.values(cnt)) >= 7) return false;   // 7 人全同期
    }
    return true;
  })());
  check("合同 wage 与基准 salary 是两个字段（长约溢价才看得见）",
    s.club.players.every((p) => typeof p.contract.wage === "number" && typeof p.salary === "number"));

  // --- wageBill 用合同 wage ---
  const bySalary = s.club.players.reduce((a, p) => a + p.salary, 0) + (s.club.coach?.salary || 0);
  const bill = wageBill(s, CFG);
  check("周薪按合同算，不等于按基准 salary 算", bill !== bySalary || s.club.players.every((p) => p.contract.wage === p.salary),
    `合同 ${bill} vs 基准 ${bySalary}`);
  const longOne = K.makeContract(s.club.players[0].salary, 4, s.season.year, s.club.players[0], CFG);
  const tmp = { ...s, club: { ...s.club, players: s.club.players.map((p, i) => (i === 0 ? { ...p, contract: longOne } : p)) } };
  check("给某人换成 4 年约后，全队周薪上升", wageBill(tmp, CFG) > bill, `${bill} → ${wageBill(tmp, CFG)}`);

  // --- 谈判：默认满额直接成交 ---
  startSeason(s, CFG);
  setPlan(s, CFG, "scout");
  check("球探发掘到新秀", !!s.scout);
  const scoutPrice = s.scout.price;
  const money0 = s.club.money;
  s.club.money = 2000;
  const rSign = signRookie(s, CFG);
  check("不传 offer 时按要价直接签（100% 成交）", rSign.ok, rSign.why);
  check("成交价等于按年限折算后的要价", rSign.price === K.dealPrice({ price: scoutPrice }, rSign.contract), `${rSign.price}`);
  check("签下的球员带合同", !!s.club.players[s.club.players.length - 1].contract);
  check("谈判台账未消耗次数（满额一次过）", K.attemptsUsed(s.negotiations || { attempts: {}, cooldown: {} }, "rk-" + (s.season.week - 1)) === 0);

  // --- 谈判：压价被拒、还价、冷却 ---
  const s2 = fresh("NEGOTIATE01", "砍价队").save;
  startSeason(s2, CFG);
  s2.club.money = 5000;
  const fa = marketList(s2, CFG).players[0];
  const asking = K.askingPrice(fa, CFG);

  const hope = buyPlayer(s2, CFG, fa.id, { offer: Math.round(asking * 0.3) });
  check("离谱出价（三成）被直接拒且不消耗还价次数", hope.ok === false && hope.verdict === "hopeless", JSON.stringify(hope));
  check("hopeless 后原阵容不变", s2.club.players.length === 7);

  let rejected = null, accepted = null;
  for (let i = 0; i < 6 && !accepted; i++) {
    const offer = Math.round(asking * 0.72);
    const res = buyPlayer(s2, CFG, fa.id, { offer });
    if (res.ok) accepted = res;
    else { rejected = res; if (res.verdict === "cooling" || res.verdict === "exhausted") break; }
  }
  check("反复砍价最终会耗尽次数或被冷却", !!rejected && ["rejected", "cooling", "exhausted"].includes(rejected.verdict),
    JSON.stringify(rejected));
  const used = K.attemptsUsed(s2.negotiations, fa.id);
  check("还价次数被如实记录且不超过上限", used > 0 && used <= (CFG.contract.negotiation.max_attempts), `${used}`);

  // 会话层要验的不是「同参数同结果」（引擎层已测），而是**台账被持久化**：
  // 上一版这里断言「重复报价判定不变」，但循环可能以成交结束，之后那次报价
  // 走的是「已售出」分支、verdict 为 undefined —— 断言本身逻辑就有洞。
  // 真正要守的是：存盘再读回来，已用次数与冷却不丢，否则刷新就是免费重抽。
  store.save(s2);
  const s2b = store.load();
  check("读档后谈判台账完整（次数与冷却都跟着存）",
    JSON.stringify(s2b.negotiations) === JSON.stringify(s2.negotiations),
    `${JSON.stringify(s2b.negotiations)} vs ${JSON.stringify(s2.negotiations)}`);
  check("读档后已用次数没有归零", K.attemptsUsed(s2b.negotiations, fa.id) === used, `${K.attemptsUsed(s2b.negotiations, fa.id)} vs ${used}`);
  // 上面那段循环可能以成交结束（球员就离开市场了），所以「继续砍价」无从测起 ——
  // 依赖概率的断言本身就是错的。这里改成手工把台账置为「已用满 + 冷却」，
  // 验的是机制而不是运气。
  const s2c = fresh("COOLDOWN01", "冷却队").save;
  startSeason(s2c, CFG);
  s2c.club.money = 5000;
  const faC = marketList(s2c, CFG).players[0];
  const maxA = CFG.contract.negotiation.max_attempts;
  s2c.negotiations = { attempts: { [faC.id]: { used: maxA, lastVerdict: "rejected" } }, cooldown: { [faC.id]: 99 } };
  const cooled = buyPlayer(s2c, CFG, faC.id, { offer: K.askingPrice(faC, CFG) });
  check("冷却期内即使出满额也被挡（不是靠概率挡人）", cooled.ok === false && cooled.verdict === "cooling", JSON.stringify(cooled));
  check("被挡时阵容不变", s2c.club.players.length === 7);
  store.save(s2c);
  const s2d = store.load();
  const afterReload = buyPlayer(s2d, CFG, faC.id, { offer: K.askingPrice(faC, CFG) });
  check("刷新读档后仍在冷却（不能靠刷新拿到免费机会）",
    afterReload.ok === false && afterReload.verdict === "cooling", JSON.stringify(afterReload));
  // 「等一等就能再谈」不该靠改 week 来验：市场列表按周推导，
  // 上一版把 week 跳到 99，球员已经换了一批，faC.id 自然「已售出」—— 断言测的是市场刷新而不是冷却。
  // 直接验机制本身：tickLedger 推进周数后，还价记录与冷却都应消失。
  const led = { attempts: { [faC.id]: { used: maxA, lastVerdict: "rejected", week: 0 } }, cooldown: { [faC.id]: 1 } };
  check("当周：次数用满即被挡", K.attemptsUsed(led, faC.id, 0, 1) === maxA);
  check("隔周：还价次数重置（等一等是可行策略）", K.attemptsUsed(led, faC.id, 2, 1) === 0);
  const ticked = K.tickLedger(led, 2, 1);
  check("tickLedger 把旧记录清掉（台账不会只增不减）",
    Object.keys(ticked.attempts).length === 0 && Object.keys(ticked.cooldown).length === 0,
    JSON.stringify(ticked));
  check("tickLedger 保留当周记录", Object.keys(K.tickLedger(led, 0, 1).attempts).length === 1);

  // 满额出价一定能成交（谈判是选项，不是门槛）
  const s3 = fresh("FULLPRICE01", "全款队").save;
  startSeason(s3, CFG);
  s3.club.money = 5000;
  const fa3 = marketList(s3, CFG).players[0];
  const full = buyPlayer(s3, CFG, fa3.id, { offer: K.askingPrice(fa3, CFG) });
  check("按要价满额出价必定成交", full.ok, full.why);

  // 长约省转会费：同一球员签 4 年 vs 签 1 年
  const s4 = fresh("FEECOMPARE", "长约队").save;
  startSeason(s4, CFG);
  s4.club.money = 9000;
  const fa4a = marketList(s4, CFG).players[0];
  const a1 = buyPlayer(s4, CFG, fa4a.id, { years: 1, offer: K.askingPrice(fa4a, CFG) });
  const s5 = fresh("FEECOMPARE", "短约队").save;
  startSeason(s5, CFG);
  s5.club.money = 9000;
  const fa4b = marketList(s5, CFG).players.find((p) => p.id === fa4a.id);
  const a4 = buyPlayer(s5, CFG, fa4b.id, { years: 4, offer: K.askingPrice(fa4b, CFG) });
  check("同一球员：4 年约的转会费低于 1 年约", a4.price < a1.price, `${a1.price} → ${a4.price}`);
  check("但 4 年约的周薪更高", a4.contract.wage > a1.contract.wage, `${a1.contract.wage} → ${a4.contract.wage}`);
  check("4 年约到期季更晚", a4.contract.expiresSeason > a1.contract.expiresSeason);

  // --- 到期离队 + 守恒 ---
  const s6 = fresh("EXPIRYSEED", "到期队").save;
  // 人为把全员合同压到本季到期，制造最坏情况
  s6.club.players.forEach((p) => { p.contract = K.makeContract(p.salary, 1, 1, p, CFG); });
  s6.club.coach.contract = K.makeContract(s6.club.coach.salary, 1, 1, s6.club.coach, CFG);
  startSeason(s6, CFG);
  while (s6.season.week < 22) { setPlan(s6, CFG, "rest"); if (!playWeek(s6, CFG).ok) break; }
  const before6 = s6.club.players.length;
  const res6 = finishSeason(s6, CFG);
  check("全员到期这一季结算成功", res6.ok, res6.why);
  check("到期球员确实离队", res6.expired?.players?.length >= before6 - 5 || s6.club.players.length < before6,
    `${before6} → ${s6.club.players.length}`);
  check("阵容被掏空后由青训补到至少 5 人（能凑首发）", s6.club.players.length >= 5, `${s6.club.players.length}`);
  check("补进来的青训球员也带合同", s6.club.players.every((p) => p.contract));
  check("教练到期后进入无教练状态（不是抛错也不是自动续）", s6.club.coach === null);
  check("无教练时战力仍可计算（教练项归零）", (() => {
    const st = teamStrength(s6.club, { cfg: CFG, seed: s6.seed, round: 1 });
    return Number.isFinite(st) && st > 0;
  })(), String(teamStrength(s6.club, { cfg: CFG, round: 1 })));
  check("lineup 已自愈：全部指向现存球员",
    s6.club.lineup.length === 5 && s6.club.lineup.every((id) => s6.club.players.some((p) => p.id === id)),
    s6.club.lineup.join(","));
  check("守恒：全员到期这一季，金字塔各级队伍数不变", res6.pyramidCheck.ok, res6.pyramidCheck.problems.join(";"));
  check("守恒：我的俱乐部仍在金字塔里占一个坐标", (() => {
    const pos = s6.club;
    return pos.tier >= 1 && pos.tier <= 7 && pos.league >= 0 && pos.slot >= 0 && pos.slot < 12;
  })(), JSON.stringify({ t: s6.club.tier, l: s6.club.league, s: s6.club.slot }));

  // 无教练也能继续打下一季
  startSeason(s6, CFG);
  const wk = playWeek(s6, CFG);
  check("无教练状态下下一季能正常开赛", wk.ok, wk.why);

  // --- 存档往返 ---
  store.save(s6);
  const back6 = store.load();
  check("读档后合同跟着存下来", JSON.stringify(back6.club.players.map((p) => p.contract?.expiresSeason))
    === JSON.stringify(s6.club.players.map((p) => p.contract?.expiresSeason)));
  check("读档后 lineup 一致", JSON.stringify(back6.club.lineup) === JSON.stringify(s6.club.lineup));
  check("读档后无教练状态保持", back6.club.coach === null);
  check("读档后谈判台账一致", JSON.stringify(back6.negotiations || {}) === JSON.stringify(s6.negotiations || {}));

  // --- 连打 6 季：阵容不会枯竭 ---
  const s7 = fresh("LONGRUNSEED", "长跑队").save;
  let minSquad = 99, seasons = 0, brokeRule = false;
  for (let i = 0; i < 6; i++) {
    startSeason(s7, CFG);
    let w = 0;
    while (s7.season.week < 22) {
      const five = [...s7.club.players].sort((a, b) => b.skill - a.skill).slice(0, 5);
      setPlan(s7, CFG, five.reduce((a, p) => a + p.stamina, 0) / 5 < 62 ? "rest" : "training");
      if (s7.scout && s7.club.money > s7.scout.price * 3 && s7.club.players.length < 11) signRookie(s7, CFG);
      else if (s7.scout) declineRookie(s7);
      if (!playWeek(s7, CFG).ok) break;
      w++;
    }
    const res = finishSeason(s7, CFG);
    if (!res.ok) { brokeRule = res.why; break; }
    seasons++;
    minSquad = Math.min(minSquad, s7.club.players.length);
    if (!res.pyramidCheck.ok) { brokeRule = "第 " + (i + 1) + " 季守恒失败"; break; }
  }
  check("连打 6 季全部结算成功", seasons === 6, brokeRule);
  check(`6 季中阵容从未掉到 5 人以下（最低 ${minSquad} 人）`, minSquad >= 5);
  check("6 季后仍有有效首发", s7.club.lineup.length === 5
    && s7.club.lineup.every((id) => s7.club.players.some((p) => p.id === id)));
  check("6 季后仍在金字塔内", s7.club.tier >= 1 && s7.club.tier <= 7, `第 ${s7.club.tier} 级`);
  console.log(`     6 季轨迹：${s7.season.year - 1} 季 · 第 ${s7.club.tier} 级 · 资金 ${s7.club.money} 万 · 阵容 ${s7.club.players.length} 人`);
}

console.log(`\n${fail === 0 ? "✅ 全部通过" : "⛔ 有失败"}：${pass} 通过 / ${fail} 失败`);
process.exit(fail === 0 ? 0 : 1);
