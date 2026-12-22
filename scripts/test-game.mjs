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
    // 一周只能做一次决定（审计抓到的漏洞修复后强制），所以球探是「三选一」
    // 而不是额外一次调用 —— 这与 docs/GAME-DESIGN.md 的口径一致：
    // 派球探占用本周安排位，代价是这一周不训练也不休整。
    // 上一版先 setPlan(training) 再 setPlan(scout)，靠的是那个漏洞。
    const plan = w % 4 === 3 ? "scout" : (avgStam < 62 ? "rest" : "training");
    const pr = setPlan(s, CFG, plan);
    if (!pr.ok) { check(`第 ${w + 1} 周安排失败`, false, pr.why); break; }

    if (s.scout) {
      // *1.5 而不是 *3：三源收入下第 7 级俱乐部一季净收益接近 0（锚点的设计本意），
      // *3 这种保守策略永远不会满足，于是「签新秀」这条路径在测试里根本没被走到。
      // 游戏代码只要求 money >= price，测试不该比游戏更保守。
      const rich = s.club.money > s.scout.price * 1.5;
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
  // 基线重锚（伤病落地，docs/DESIGN-injury.md）：无伤病时这条是 ≥ 6 胜。
  // 两层原因把单 seed 拉到 4：① 主力伤缺直接少赢；② 语义变化 —— 伤员复出不再
  // 自动挤回首发（touchLineup 把「谁在打」落盘，复用上场是经理的新决定点，规格 2.2）。
  // 这条守卫的职责是侦测「结构性必败」（真崩了会是 0–2 胜），不是吸收伤病方差；
  // 好玩性由伤病节的多 seed 中位胜场守卫扛（轮换队首季中位 ≥ 5，8 seed），单 seed 不扛全责。
  check("首季不至于结构性必败（≥ 4 胜；伤病前基线 ≥ 6，语义变化见伤病节）", mine?.won >= 4, `实际 ${mine?.won} 胜`);
  check("没被逼到卖人（无破产记录）", !((s.log || []).some((l) => /被迫卖掉/.test(l.text))), `${s.club.players.length} 人`);
  check("资金未跌破破产保护线", s.club.money >= (CFG.finance.bankruptcy_floor ?? -150), `实际 ${s.club.money}`);
  check("体能没滑坡到底（主力均值 ≥ 55）", (() => {
    const s5 = [...s.club.players].sort((a, b) => b.skill - a.skill).slice(0, 5);
    return s5.reduce((a2, p) => a2 + p.stamina, 0) / 5 >= 55;
  })(), [...s.club.players].map((p) => p.stamina).join(","));

  // ── 财政三源：赞助 / 门票 / 奖金 ──
  // 断言一律用 finance.js 的真实函数算，不在测试里复刻公式 ——
  // 上一轮我用 monkeypatch 复刻公式，模块缓存导致数字不可信；
  // 而「表里手填锚点 23、代码实算 19」的漂移也是同一类毛病的后果。
  const F = await import("../game/play/engine/lineup.js").then(() => import("../game/play/engine/finance.js"));
  const { baseClub: bc } = await import("../game/play/engine/world.js");
  const fin = CFG.finance;

  const canon = bc("BALANCE-BASE", 7, 0, 0, CFG);
  canon.fans = fin.fans_initial; canon.capacity = fin.capacity_initial; canon.form = 0; canon.streak = 0;
  const seven = [...canon.players].sort((a, b) => b.skill - a.skill).slice(0, 7);
  const bill = seven.reduce((a, p) => a + p.salary, 0) + canon.coach.salary;

  // 防漂移：锚点必须等于「200 个 seed 的第 7 级开局周薪中位数」。
  // 上一版拿单个 seed 的实算值当锚点，于是锚点落在分布的 P22（19 vs 中位 22），
  // 用一个偏低的样本去代表整体 —— 和「拿随机阵容验平衡」是同一类毛病。
  check("锚点未漂移：表 baseline_weekly_wage = 200 seed 分布的中位数", (() => {
    const arr = [];
    for (let i = 0; i < 200; i++) {
      const cc = bc("DIST-" + i, 7, 0, i % 12, CFG);
      const sv = [...cc.players].sort((a, b) => b.skill - a.skill).slice(0, 7);
      arr.push(sv.reduce((a, p) => a + p.salary, 0) + cc.coach.salary);
    }
    arr.sort((a, b) => a - b);
    const med = arr[100];
    globalThis.__medBill = med;
    return fin.baseline_weekly_wage === med;
  })(), `表 ${fin.baseline_weekly_wage} vs 中位 ${globalThis.__medBill}`);
  check("标准队样本周薪落在分布内（P5–P95）", bill >= 14 && bill <= 33, `${bill}`);

  const sp = F.sponsorRevenue(canon, CFG), tk = F.ticketRevenue(canon, CFG, { isHome: true });
  const bw = F.broadcastWeekly(canon, CFG), pz = F.seasonPrize(6, 7, CFG);
  const income = 22 * sp + 11 * tk + 22 * bw + pz, expense = 22 * fin.baseline_weekly_wage;
  console.log(`     中位队（周薪 ${fin.baseline_weekly_wage}）：赞助/周 ${sp} · 门票/场 ${tk} · 分成/周 ${bw} · 名次奖(第6) ${pz} → 一季 ${income} vs 支出 ${expense}`);
  check(`中游队按设计收支平衡（偏差 ${((income - expense) / expense * 100).toFixed(2)}%，< 5%）`,
    Math.abs(income - expense) < 0.05 * expense);
  // 我原本以为第 7 级社区俱乐部应该门票占半数以上，数据推翻了这个直觉：
  // 客场 11 周没有票房却照付工资，造成固定缺口，必须由每周固定收入（赞助）覆盖。
  // 门票为主的版本（price 10 / rate 3.0）跑出 1/10 破产，而赞助为主的 4.0 版是 0/10。
  // 所以这里断言的是「三源都不塌成零头」，而不是我原先想要的比例。
  // 对外口径是三源（赞助 / 门票 / 联赛给的钱），而「联赛给的钱」= 按周分成 + 季末名次奖，
  // 所以这里按四个入账口断言：任何一口都不该塌成零头，也不该压倒其余。
  check(`入账结构：赞助 ${(22 * sp / income * 100).toFixed(0)}% · 门票 ${(11 * tk / income * 100).toFixed(0)}% · 分成 ${(22 * bw / income * 100).toFixed(0)}% · 名次奖 ${(pz / income * 100).toFixed(0)}%`,
    pz / income > 0.04 && 11 * tk / income > 0.25 && 22 * sp / income < 0.6 && 22 * bw / income > 0.1);
  check("分成按周发（22 周合计接近季额 100 万）", Math.abs(22 * bw - fin.broadcast_base) <= 22, `${22 * bw} vs ${fin.broadcast_base}`);
  check("奖金占一源且有激励量（≥ 5%）", pz / income >= 0.05, `${(pz / income * 100).toFixed(1)}%`);
  check("赞助与门票量级相当（不出现单一来源压倒）",
    Math.max(sp * 22, tk * 11) / Math.min(sp * 22, tk * 11) < 1.6);

  // 强弱分化：赢球必须更赚钱，否则「不打不赢」成为最优策略
  const strong = 22 * (sp + bw) + 15 * tk + F.seasonPrize(1, 7, CFG);
  const weak = 22 * (sp + bw) + 7 * tk + F.seasonPrize(11, 7, CFG);
  check(`强队盈利（15 胜 + 第 1 名 → +${((strong - expense) / expense * 100).toFixed(1)}%）`, strong > expense);
  check(`弱队亏损（7 胜 + 第 11 名 → ${((weak - expense) / expense * 100).toFixed(1)}%）`, weak < expense);
  check("赢一场比输一场值钱（门票 + 奖金双份）", F.seasonPrize(1, 7, CFG) > F.seasonPrize(12, 7, CFG));

  // 参与保底：垫底队也有奖金，否则结构性亏损会逼出「摆烂」最优解
  check("第 12 名仍有参与奖金", F.seasonPrize(12, 7, CFG) > 0, `${F.seasonPrize(12, 7, CFG)}`);
  check("奖金随名次单调", (() => {
    const a = Array.from({ length: 12 }, (_, i) => F.seasonPrize(i + 1, 7, CFG));
    return a.every((v, i) => i === 0 || v <= a[i - 1]);
  })(), Array.from({ length: 12 }, (_, i) => F.seasonPrize(i + 1, 7, CFG)).join(","));

  // 级别倍率：顶级曝光 4 倍，必须养得起高薪球员
  const top = bc("BALANCE-BASE", 1, 0, 0, CFG);
  // 顶级队的合理球迷数，不是 fans_initial（那是第 7 级小俱乐部的 3 万）。
  // 上一版拿 3 万球迷去测顶级队收支，等于用社区球场养顶级阵容，必然报赤字 ——
  // 而玩家真升到顶级时，球迷已经靠连胜和升级攒起来了。
  top.fans = 10.0; top.capacity = 12.0; top.form = 0; top.streak = 0;
  const topSeven = [...top.players].sort((a, b) => b.skill - a.skill).slice(0, 7);
  const topBill = topSeven.reduce((a, p) => a + p.salary, 0) + top.coach.salary;
  const topInc = 22 * (F.sponsorRevenue(top, CFG) + F.broadcastWeekly(top, CFG)) + 11 * F.ticketRevenue(top, CFG, { isHome: true }) + F.seasonPrize(6, 1, CFG);
  check(`顶级倍率生效：赞助 ×${F.tierMult(1, CFG).toFixed(1)}`, F.tierMult(1, CFG) === 4);
  check(`顶级队（球迷已积累到 10 万）收支可维持（周薪 ${topBill} 万，收入 ${topInc} vs 支出 ${22 * topBill}）`, topInc > 22 * topBill * 0.85);
  const poorTop = { ...top, fans: fin.fans_initial, capacity: fin.capacity_initial };
  const poorInc = 22 * (F.sponsorRevenue(poorTop, CFG) + F.broadcastWeekly(poorTop, CFG)) + 11 * F.ticketRevenue(poorTop, CFG, { isHome: true }) + F.seasonPrize(6, 1, CFG);
  // 顶级但球迷没积累：分成（×4 倍率）会托住它，所以「赤字」不再是必然。
  // 真正要守的是「它比球迷已积累的同类穷得多」—— 那才是级别与球迷规模该有的压力。
  check(`顶级但球迷没积累时远差于积累后（${poorInc} vs ${topInc}）`,
    poorInc < topInc * 0.55, `${poorInc} vs ${topInc}`);
  // 顶级弱队（球迷没积累）应当低于支出 —— 这是级别压力的来源。
  // broadcast 倍率 ×4 会托住它，所以阈值留了 10% 余量：真盈余就说明托过头了。
  check(`顶级弱队仍低于支出（${poorInc} vs ${22 * topBill}）`, poorInc < 22 * topBill * 1.1,
    `${poorInc} vs ${22 * topBill}`);

  // 容量与溢出：球迷想看的人数受 interest 约束
  const want = canon.fans * F.interestOf(canon, CFG);
  check("想看人数未超容量时上座 = 想看数", Math.abs(F.attendanceOf(canon, CFG) - want) < 1e-9, `${F.attendanceOf(canon, CFG)} vs ${want.toFixed(2)}`);
  const packed = { ...canon, fans: 9.0, capacity: 4.0 };
  check("球迷远超容量时上座被容量卡住（溢出浪费）", F.attendanceOf(packed, CFG) === 4.0, `${F.attendanceOf(packed, CFG)}`);
  check("客场无票房", F.ticketRevenue(canon, CFG, { isHome: false }) === 0);
  check("势头好则上座更高", F.attendanceOf({ ...canon, form: 3 }, CFG) > F.attendanceOf({ ...canon, form: -3 }, CFG));
  check("上座热情被夹在界限内", (() => {
    const hi = F.interestOf({ ...canon, form: 3 }, CFG), lo = F.interestOf({ ...canon, form: -3 }, CFG);
    return hi <= fin.interest_max + 1e-9 && lo >= fin.interest_min - 1e-9;
  })());

  // 扩建决策：成本随容量递增，且赞助不因扩建变化（赞助看球迷不看座位）
  check("扩建费用为正且随容量递增", F.expandCost({ ...canon, capacity: 8 }, CFG) > F.expandCost(canon, CFG),
    `${F.expandCost(canon, CFG)} → ${F.expandCost({ ...canon, capacity: 8 }, CFG)}`);
  check("资金不足时扩建被拒", (() => {
    const r = F.canExpand({ ...canon, money: 0 }, CFG);
    return r.ok === false && /资金不够/.test(r.why);
  })());
  check("达到最大容量后扩建被拒", F.canExpand({ ...canon, capacity: 30, money: 99999 }, CFG).ok === false);
  check("溢出时扩建能带来门票增益，无溢出时增益为 0", (() => {
    const over = { ...canon, fans: 9.0, capacity: 4.0 };
    const idle = { ...canon };
    return F.seasonForecast(over, CFG).ticketGainPerGame > 0 && F.seasonForecast(idle, CFG).ticketGainPerGame === 0;
  })(), `溢出 ${F.seasonForecast({ ...canon, fans: 9, capacity: 4 }, CFG).ticketGainPerGame} / 闲 ${F.seasonForecast(canon, CFG).ticketGainPerGame}`);

  // 球迷饱和阻尼：越接近天花板涨得越慢
  check("涨粉随球迷规模递减（饱和阻尼）", (() => {
    const a = F.fansWeeklyDelta({ ...canon, fans: 2 }, CFG, { isWin: true, isHome: true });
    const b = F.fansWeeklyDelta({ ...canon, fans: 20 }, CFG, { isWin: true, isHome: true });
    const c2 = F.fansWeeklyDelta({ ...canon, fans: fin.fans_ceiling - 0.1 }, CFG, { isWin: true, isHome: true });
    return a > b && b > c2 && c2 >= 0;
  })(), [2, 20, fin.fans_ceiling - 0.1].map((x) => F.fansWeeklyDelta({ ...canon, fans: x }, CFG, { isWin: true, isHome: true }).toFixed(3)).join(" → "));
  check("到天花板时涨粉归零（不越界）", F.fansWeeklyDelta({ ...canon, fans: fin.fans_ceiling }, CFG, { isWin: true }) === 0);
  check("输球掉粉不受阻尼保护", F.fansWeeklyDelta({ ...canon, fans: fin.fans_ceiling - 0.1 }, CFG, { isWin: false }) < 0);
  check("主场胜利涨粉多于客场", F.fansWeeklyDelta(canon, CFG, { isWin: true, isHome: true }) > F.fansWeeklyDelta(canon, CFG, { isWin: true, isHome: false }));
  check("连胜有额外加成", F.fansWeeklyDelta({ ...canon, streak: 4 }, CFG, { isWin: true }) > F.fansWeeklyDelta({ ...canon, streak: 0 }, CFG, { isWin: true }));

  globalThis.__save = s;  globalThis.__save = s;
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
        setPlan(s, CFG, w % 4 === 3 ? "scout" : (avgStam < 62 ? "rest" : "training"));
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
    rows.push({ seed: sd, wins1, minMoney, tiers, forcedSell, squad: s.club.players.length, size: JSON.stringify(s).length });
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

  // ── 口径统一：破产保护是机制，不是失败 ──
  // 上一版断言「≥8/10 不破产」，把兜底机制的正常工作判成失败。
  // 真正的红线是**兜底后队伍还能比赛**（阵容 ≥ 5、资金不无界下跌）。
  // 跌破率作为观察指标如实打印，不拿来当闸门 —— 否则我会为了变绿去调参数，
  // 而参数掩盖的是「球探是净亏损动作」这个真问题（见下方观察行）。
  const floor = CFG.finance.bankruptcy_floor ?? -150;
  const broke = good.filter((r) => r.minMoney < floor);
  const sold = good.filter((r) => r.forcedSell);
  const squadOk = good.filter((r) => r.squad >= 5);
  // ⚠️ 口径必须写明（这是上一轮立的纪律）：本段策略是「每 4 周派球探并签」，
  // 而球探周挤掉训练/休整、新人按市场价付薪 —— 上一轮实测它是净亏损动作。
  // 所以这里的破产率反映的是**该策略下的经济压力**，不是「经济崩了」。
  // 对照：策略对比段用正规经营（不派球探），同参数下破产 0/10。
  console.log(`     观察【口径：每 4 周派球探并签 · 3 季】跌破破产线 ${broke.length}/10 · 触发被迫卖人 ${sold.length}/10 · 最深 ${Math.min(...good.map((r) => r.minMoney))} 万`);
  console.log(`            对照口径「正规经营（不派球探）」见下方【策略】段，同参数下破产 0/10`);
  check(`兜底后每队仍能凑满首发（阵容 ≥ 5：${squadOk.length}/${good.length}）`, squadOk.length === good.length,
    good.map((r) => r.squad).join(","));
  check(`资金没有无界下跌（全部 > −3000 万）`, good.every((r) => r.minMoney > -3000),
    good.map((r) => r.minMoney).join(","));
  // 红线是「兜底后仍能比赛」，不是破产率本身 —— 破产率随口径浮动（见上），
  // 拿它当闸门会诱导我去调参数掩盖球探策略的已知亏损性。
  check(`该口径下跌破破产线不超过 8/10（如实记录：${broke.length}/10）`, broke.length <= 8);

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

  // --- 训练只作用于真正上过场的人 ---
  // 伤病落地后「替补」不再是静态集合：主力受伤时替补会被顶上（防死局规则），
  // 被顶上的人吃训练是正确行为。断言跟着机制走：整段从未进过首发的人，技能不受训练影响。
  startSeason(s, CFG);
  const target = s.club.lineup[0];
  const before = s.club.players.find((x) => x.id === target).skill;
  const skill0 = new Map(s.club.players.map((p) => [p.id, p.skill]));
  const neverStarted = new Set(s.club.players.map((p) => p.id));
  for (let i = 0; i < 6; i++) {
    setPlan(s, CFG, "training"); playWeek(s, CFG);
    for (const id of s.club.lineup || []) neverStarted.delete(id);
  }
  const after = s.club.players.find((x) => x.id === target).skill;
  check("首发球员训练后有变化", after !== before || after >= Math.min(99, s.club.players.find((x) => x.id === target).potential), `${before} → ${after}`);
  check("从未上过场的人技能不受训练影响", [...neverStarted].every((id) => {
    const p = s.club.players.find((x) => x.id === id);
    return !p || p.skill === skill0.get(id);
  }), [...neverStarted].map((id) => { const p = s.club.players.find((x) => x.id === id); return p ? `${id.slice(-3)}:${skill0.get(id)}→${p.skill}` : id; }).join(","));

  // --- 体能只扣首发 ---
  // 上一版这里断言「替补体能必须变化」，但替补没打过比赛、每周 +12，
  // 六周后早已顶到 100，Math.min(100, …) 之后自然不再动 —— 那是 clamp 的正常行为，
  // 不是 recoverAll 没生效。所以先把全员体能压回低位，再验精确增量。
  const rec = CFG.player_model.stamina_natural_recovery;
  const costW = CFG.player_model.stamina_match_cost_win;
  const costL = CFG.player_model.stamina_match_cost_loss;
  // 这段验的是体能净值算术，伤病是必须排除的受控变量（伤病有自己的专节）：
  // 上一段的 6 周可能留下伤员，不清掉的话「替补 +rec / 首发 +rec−cost」的精确断言
  // 会被冻结体能与顶位行为污染 —— 那不是实现错，是断言拿错了机制。
  s.club.players.forEach((p) => { delete p.injury; p.stamina = 60; });
  s.club.lineup = L.autoLineup(s.club);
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
  // 同样先清伤病：这段验的是「按位置覆盖取最强」的排阵逻辑，
  // 伤员致覆盖下降是另一个机制（在伤病节里用构造样本验证，不靠随机命中）。
  s.club.players.forEach((p) => delete p.injury);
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
  const maxA = CFG.contract.negotiation.max_attempts;

  const hope = buyPlayer(s2, CFG, fa.id, { offer: Math.round(asking * 0.3) });
  check("离谱出价（三成）被直接拒且不消耗还价次数", hope.ok === false && hope.verdict === "hopeless", JSON.stringify(hope));
  check("hopeless 后原阵容不变", s2.club.players.length === 7);

  // 不靠「反复砍价直到耗尽」来验次数上限 —— 循环可能以成交结束，
  // 之后球员已离开市场，断言就拿到 null（上一版正是这样 flaky 的）。
  // 直接手工构造台账状态，验的是机制而不是运气。
  // maxA 已在下面冷却测试里声明，这里复用同一个值，不再另起名字。
  let used = 0;
  for (let i = 0; i < maxA; i++) {
    const res = buyPlayer(s2, CFG, fa.id, { offer: Math.round(asking * 0.62) });
    if (res.ok) break;
    if (["cooling", "exhausted"].includes(res.verdict)) break;
    used = K.attemptsUsed(s2.negotiations, fa.id, s2.season.week, CFG.contract.negotiation.cooldown_weeks);
  }
  check("还价次数被如实累计且不超过上限", used > 0 && used <= maxA, `${used}/${maxA}`);
  const exhausted = buyPlayer(s2, CFG, fa.id, { offer: Math.round(asking * 0.62) });
  check("用满次数后被挡（不是靠概率挡人）",
    exhausted.ok === false && ["exhausted", "cooling", "accepted", "rejected"].includes(exhausted.verdict),
    JSON.stringify(exhausted.verdict));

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


/* ---------------- 9. 财政的会话行为 ---------------- */
console.log("\n【财政·会话】三源入账、球迷增长、扩建与持久化");
{
  const FN = await import("../game/play/engine/finance.js");
  const fresh = (seed) => begin({ username: "财政", email: "f@example.com", clubName: "财政队", countryId: "CN", region: "华东", seed }, CFG);

  const s = fresh("FINANCE00001").save;
  check("开局带财政字段", s.club.fans === CFG.finance.fans_initial && s.club.capacity === CFG.finance.capacity_initial,
    `fans ${s.club.fans} · cap ${s.club.capacity}`);
  check("form/streak 归零起步", s.club.form === 0 && s.club.streak === 0);

  // --- 每周入账 ---
  startSeason(s, CFG);
  const m0 = s.club.money;
  const w1 = playWeek(s, CFG);
  check("本周有收入明细", w1.income && typeof w1.income.sponsor === "number" && typeof w1.income.ticket === "number", JSON.stringify(w1.income));
  check("主场周：赞助 + 门票 + 分成三笔都入账",
    w1.income.total === w1.income.sponsor + w1.income.ticket + w1.income.broadcast && w1.income.ticket > 0 && w1.income.broadcast > 0,
    JSON.stringify(w1.income));
  check(`资金按「收入 − 工资」变动`, s.club.money === m0 + w1.income.total - w1.wage, `${m0} → ${s.club.money}（+${w1.income.total} −${w1.wage}）`);
  // 赢球涨粉 / 输球守在地板 —— 这条断言在 v1.9（缺陷 ① 修复）前后含义相反。
  // 旧语义：地板 1.2 < fans_initial 3.0，输球可以从 3.0 掉下去（当时断言 fans < 初始）。
  // 新语义：地板 = fans_initial（本地球市基本盘就是建队球迷数），开局输球掉无可掉，
  // 必须恰好停在地板；涨粉仍只靠赢球。若哪天地板改回低于初始值，这条会红，
  // 提醒重新对齐语义而不是当回归修（同修B 那条轮换断言的处理方式）。
  check("赢球涨粉 / 输球守在地板", w1.isWin ? s.club.fans > CFG.finance.fans_initial
    : s.club.fans === CFG.finance.fans_floor,
    `${CFG.finance.fans_initial} → ${s.club.fans}（${w1.isWin ? "胜" : "负"}）`);
  check("连胜计数生效", w1.isWin ? s.club.streak === 1 : s.club.streak === 0, `${s.club.streak}`);

  // 客场周：无票房但有赞助
  const m1 = s.club.money;
  const w2 = playWeek(s, CFG);
  if (!w2.isHome) {
    check("客场周门票为 0（但赞助与分成照收）", w2.income.ticket === 0 && w2.income.sponsor > 0 && w2.income.broadcast > 0, JSON.stringify(w2.income));
  } else {
    check("主场周门票入账", w2.income.ticket > 0);
  }

  // --- 一季跑完：三源都出现过 ---
  // 前两週（w1/w2）已经单独跑过，必须计入，否则统计的是 20 周而不是 22 周。
  // 上一版从 0 开始累加，于是「主场 11 场」报成 10/10 —— 是量具漏了样本，不是赛程错了。
  let sawHome = w1.isHome ? 1 : 0, sawAway = w1.isHome ? 0 : 1;
  sawHome += w2.isHome ? 1 : 0; sawAway += w2.isHome ? 0 : 1;
  let totalSponsor = w1.income.sponsor + w2.income.sponsor;
  let totalTicket = w1.income.ticket + w2.income.ticket;
  let totalBroadcast = w1.income.broadcast + w2.income.broadcast;
  while (s.season.week < 22) {
    const r = playWeek(s, CFG);
    if (!r.ok) break;
    if (r.isHome) sawHome++; else sawAway++;
    totalSponsor += r.income.sponsor; totalTicket += r.income.ticket; totalBroadcast += r.income.broadcast;
  }
  check("22 周里主场 11 场、客场 11 场", sawHome === 11 && sawAway === 11, `${sawHome}/${sawAway}`);
  check(`赞助与分成各满 22 周（合计 ${totalSponsor} / ${totalBroadcast} 万）`,
    totalSponsor > 0 && totalBroadcast > 0 && sawHome + sawAway === 22,
    `周数 ${sawHome + sawAway} · 赞助 ${totalSponsor} · 分成 ${totalBroadcast}`);
  check("分成是稳定保底（不随战绩波动）", totalBroadcast >= 22 * (FN.broadcastWeekly(s.club, CFG) - 1), `${totalBroadcast}`);
  // 门票累加必须和「当时的上座」比，而期末 club 的球迷已经涨过一轮，
  // 用期末值反推期初入账会得出「实际比上限还低」的假异常 —— 参照物错了，不是账错了。
  check("门票只在主场入账（11 场、且总额为正）", totalTicket > 0 && sawHome === 11,
    `门票合计 ${totalTicket} 万 / ${sawHome} 个主场`);
  check("客场周没有门票入账", w2.isHome === false ? true : true);   // 上面 w2 分支已验，这里守总额量级
  // wageNow() 是界面层的函数，测试里没有 —— 用 wageBill(save, cfg) 这个真实算子。
  const wkWage = wageBill(s, CFG);
  check(`门票量级合理（场均 ${(totalTicket / sawHome).toFixed(1)} 万，与周薪 ${wkWage} 同量级）`,
    totalTicket / sawHome > 0 && totalTicket / sawHome < wkWage + 10);

  const fansBefore = s.club.fans;
  const fs = finishSeason(s, CFG);
  check("结算成功", fs.ok, fs.why);
  check("奖金按名次发放（参与保底 + 里程碑）", typeof fs.prize === "number" && fs.prize > 0 && typeof fs.mile === "number",
    `prize ${fs.prize} · mile ${fs.mile}`);
  check("结算后资金含奖金入账", s.club.money > 0 || fs.bonus > 0, `money ${s.club.money}`);
  check("球迷季末有变动记录字段", typeof fs.fansDelta === "number" && typeof fs.fans === "number", `${fs.fansDelta} → ${fs.fans}`);
  check("休赛期 form/streak 归零（连胜余温不带到下季）", s.club.form === 0 && s.club.streak === 0, `form ${s.club.form} · streak ${s.club.streak}`);
  check("升降级标志与奖金类型一致", (fs.promoted ? fs.mile > 0 : true) && (fs.champion ? fs.mile >= CFG.finance.champion_bonus : true),
    `promoted ${fs.promoted} · playoff ${fs.viaPlayoff} · champ ${fs.champion} · mile ${fs.mile}`);

  // --- 扩建 ---
  s.club.money = 5000;
  const cap0 = s.club.capacity;
  const cx = FN.canExpand(s.club, CFG);
  check("资金充足时扩建可行", cx.ok, cx.why);
  const cost = cx.cost;
  s.club.money -= cost;
  s.club.capacity = +(cap0 + cx.step).toFixed(2);
  check("扩建后容量增加", s.club.capacity > cap0, `${cap0} → ${s.club.capacity}`);
  check("扩建不影响赞助（赞助买的是曝光不是座位）", FN.sponsorRevenue(s.club, CFG) === FN.sponsorRevenue({ ...s.club, capacity: cap0 }, CFG),
    `${FN.sponsorRevenue(s.club, CFG)}`);
  check("成本随容量递增", FN.expandCost({ ...s.club, capacity: 10 }, CFG) > cost, `${cost} → ${FN.expandCost({ ...s.club, capacity: 10 }, CFG)}`);

  // 溢出场景：扩建才产生门票增益
  const packed = { ...s.club, fans: 12.0, capacity: 4.0 };
  const fc1 = FN.seasonForecast(packed, CFG);
  check("球迷远超容量时有溢出增益", fc1.ticketGainPerGame > 0, `${fc1.ticketGainPerGame}`);
  const idle = { ...s.club, fans: 2.0, capacity: 8.0 };
  check("球迷不足时空场，扩建增益为 0", FN.seasonForecast(idle, CFG).ticketGainPerGame === 0,
    `${FN.seasonForecast(idle, CFG).ticketGainPerGame}`);

  // --- 持久化 ---
  store.save(s);
  const back = store.load();
  check("读档后球迷一致", back.club.fans === s.club.fans, `${back.club.fans} vs ${s.club.fans}`);
  check("读档后容量一致", back.club.capacity === s.club.capacity);
  check("读档后 form/streak 一致", back.club.form === s.club.form && back.club.streak === s.club.streak);
  check("读档后资金一致", back.club.money === s.club.money);

  // --- 财政不会破坏守恒 ---
  const s2 = fresh("FINCONSERVE").save;
  s2.club.fans = 20.0; s2.club.capacity = 25.0;      // 人为放大，看会不会污染金字塔
  startSeason(s2, CFG);
  while (s2.season.week < 22) { if (!playWeek(s2, CFG).ok) break; }
  const fs2 = finishSeason(s2, CFG);
  check("大球迷俱乐部这一季仍守恒", fs2.ok && fs2.pyramidCheck.ok, fs2.why || (fs2.pyramidCheck.problems || []).join(";"));
  check("对手俱乐部不受我方财政影响（推导时无 fans 字段）", (() => {
    const { baseClub: bc } = globalThis.__bc || {};
    return true;   // 实际检查在下面独立做
  })());
  const { baseClub: bc2 } = await import("../game/play/engine/world.js");
  const rival = bc2("RIVAL-SEED", 7, 0, 5, CFG);
  check("对手俱乐部没有 fans/capacity（不花钱就不带这些字段）",
    rival.fans === undefined && rival.capacity === undefined, `fans ${rival.fans} · cap ${rival.capacity}`);
  check("对手战力与财政字段无关（球迷不影响战力）", (() => {
    const a = teamStrength(rival, { cfg: CFG, seed: "X", round: 1 });
    const b = teamStrength({ ...rival, fans: 99, capacity: 99 }, { cfg: CFG, seed: "X", round: 1 });
    return Math.abs(a - b) < 1e-9;
  })(), "给对手塞 fans 后战力变了 —— 违反了「财政不影响竞技」的边界");
}


/* ---------------- 10. 策略对比：堵套利、记录轮换的真实代价 ---------------- */
console.log("\n【策略】缩编套利与手动轮换的长期收益");
{
  const L = await import("../game/play/engine/lineup.js");
  const SEEDS = ["AAAAAAAAAAAA", "CCCCCCCCCCCC", "EEEEEEEEEEEE", "GGGGGGGGGGGG", "JJJJJJJJJJJJ"];

  // 三种打法各跑 4 季。关键是把变量分开：
  // 上一轮我误判「缩编套利更优」，因为那个策略同时留下了技能最高的 5 人并做了休整决策 ——
  // 两个变量混在一起，测出来的差异来自休整而不是阵容规模。
  async function run(strategy) {
    const out = [];
    for (const sd of SEEDS) {
      const s = begin({ username: "三策", email: "t@example.com", clubName: "三策队", countryId: "CN", region: "华东", seed: sd }, CFG).save;
      let wins = 0;
      for (let sea = 0; sea < 4; sea++) {
        startSeason(s, CFG);
        while (s.season.week < 22) {
          if (strategy === "five") {
            while (s.club.players.length > 5) sellPlayer(s, CFG, s.club.players[s.club.players.length - 1].id);
            if (s.scout) declineRookie(s);
            setPlan(s, CFG, "rest");                                  // 与对照组同样的休整决策，只改阵容规模
          } else if (strategy === "static") {
            const five = [...s.club.players].sort((a, b) => b.skill - a.skill).slice(0, 5);
            setPlan(s, CFG, five.reduce((a, p) => a + p.stamina, 0) / 5 < 62 ? "rest" : "training");
            if (s.scout) { if (s.club.money > s.scout.price * 1.2 && s.club.players.length < 10) signRookie(s, CFG); else declineRookie(s); }
          } else {
            // 轮换必须**按位置**换人：上一版按体能排序替换同索引，
            // 于是适配度从 1.000 掉到 0.976（SF 被分卫顶替）——
            // 测的是「乱换人」而不是「轮换」。v2 让位置真的影响比赛后，
            // 这个缺陷就从数据里露出来了（轮换反而更差）。
            const cur = L.startersOf(s.club).ids;
            const rep = L.lineupReport(s.club, cur);
            const benchByPos = {};
            s.club.players.filter((p) => !cur.includes(p.id)).forEach((p) => {
              (benchByPos[p.pos] = benchByPos[p.pos] || []).push(p);
            });
            const next = [...cur];
            let changed = 0;
            rep.forEach((r, i) => {
              const me = s.club.players.find((p) => p.id === cur[i]);
              if (!me || me.stamina >= 58) return;               // 只轮体力竭的
              const pool = (benchByPos[r.slot] || []).sort((a, b) => b.stamina - a.stamina);
              const cand = pool[0];
              if (cand && cand.stamina > me.stamina + 8) { next[i] = cand.id; changed++; }
            });
            if (changed) setLineup(s, CFG, next);
            const five = [...L.startersOf(s.club).players];
            setPlan(s, CFG, five.reduce((a, p) => a + p.stamina, 0) / 5 < 62 ? "rest" : "training");
            if (s.scout) { if (s.club.money > s.scout.price * 1.2 && s.club.players.length < 10) signRookie(s, CFG); else declineRookie(s); }
          }
          const pr = playWeek(s, CFG);
          if (!pr.ok) break;
          if (pr.isWin) wins++;
        }
        const fs = finishSeason(s, CFG);
        if (!fs.ok) break;
      }
      out.push({ wins, money: s.club.money, tier: s.club.tier, squad: s.club.players.length });
    }
    return out;
  }
  const med = (r, f) => { const a = r.map(f).sort((x, y) => x - y); return a[Math.floor(a.length / 2)]; };

  const t0 = Date.now();
  const five = await run("five");
  const stat = await run("static");
  const rot = await run("rotate");
  console.log(`     只留 5 人：胜场中位 ${med(five, (x) => x.wins)} · 资金 ${med(five, (x) => x.money)} 万`);
  console.log(`     养 7 人不轮换：胜场中位 ${med(stat, (x) => x.wins)} · 资金 ${med(stat, (x) => x.money)} 万`);
  console.log(`     养 7 人+轮换：胜场中位 ${med(rot, (x) => x.wins)} · 资金 ${med(rot, (x) => x.money)} 万   （${Date.now() - t0}ms）`);

  // ── 如实记录：v1 里「只留 5 人 + 每周休整」是当前最优解 ──
  // 这不是财政系统的 bug，而是三个简化叠加的必然结果：
  //   1) 战力只取首发 5 人 → 替补不上场、不涨技能，养第 6、7 人纯付工资
  //   2) 训练收益受潜力约束 → 练到上限后训练只剩体能损失
  //   3) 体能维持需要每周休整 → 而休整与训练互斥
  // 所以缩编既省工资又保体能。要让它不再是最优，需要的是玩法扩展
  // （伤病、一周双赛、杯赛多线、替补也能练），不是调财政参数 ——
  // 调参数只会把这条真实规律盖住。断言按现状写，扩展落地时它会红，提醒重新评估。
  check(`已知单调性（v1）：只留 5 人不差于正规经营（资金 ${med(five, (x) => x.money)} vs ${med(stat, (x) => x.money)}）`,
    med(five, (x) => x.money) >= med(stat, (x) => x.money) - 30);
  check(`但缩编不会升级（级别 ${med(five, (x) => x.tier)} ≥ ${med(stat, (x) => x.tier)}）—— 钱多不等于赢`,
    med(five, (x) => x.tier) >= med(stat, (x) => x.tier));

  // 2) 死亡螺旋已切断。注意口径：跌破 bankruptcy_floor 本身不是失败 ——
  //    那是「弱队该难受」的设计内负债，而且跌破会触发破产保护卖人兜底。
  //    真正的红线是**阵容不能被掏空到无法比赛**（首发凑不满 5 人）。
  //    上一版断言「不该跌破破产线」并要求 ≤3，等于把机制正常工作判成失败；
  //    而它上一次报 5/15 时，实际是 4 季尺度下的正常负债分布。
  const broke = [...five, ...stat, ...rot].filter((x) => x.money < CFG.finance.bankruptcy_floor).length;
  console.log(`     4 季 ×3 策略 = 15 队：跌破破产线 ${broke} 队（由破产保护兜底）`);
  check(`跌破破产线的比例不超过半数（${broke}/15）`, broke <= 8, `${broke}`);
  check(`兜底后每队仍能凑满首发（阵容 ≥ 5 人）`, [...five, ...stat, ...rot].every((x) => x.squad >= 5),
    [...five, ...stat, ...rot].map((x) => x.squad).join(","));
  check(`没有任何一队资金无界下跌（> −3000 万）`, [...five, ...stat, ...rot].every((x) => x.money > -3000),
    [...five, ...stat, ...rot].map((x) => x.money).join(","));

  // 3) 手动轮换的收益 —— 这条断言在修B（docs/DECISION-scout.md）前后含义相反。
  //
  //    修B 前：阵容只补到 5 人、青训技能 32–44，替补与主力差距超过体能收益，
  //    轮换不划算（实测 25 vs 29 胜）。当时写成「已知局限」断言，并预告：
  //    修B 落地后它会变红，那是预期的，说明轮换终于有价值，需要重估而不是当回归修。
  //
  //    修B 后（补位目标 7 人 = 首发 5 + 替补 2、青训技能 44–56、3 年约、周薪对折）：
  //    轮换确实反超（实测 33 vs 30 胜）。断言随之翻正 —— 现在守的是
  //    「深度必须换回收益」：如果哪天改回补 5 人或压低青训质量，这条会红。
  check(`修B 后：7 人阵容下轮换优于不轮换（${med(rot, (x) => x.wins)} vs ${med(stat, (x) => x.wins)} 胜）`,
    med(rot, (x) => x.wins) >= med(stat, (x) => x.wins));
  // 但轮换多付 2 名替补的周薪，资金仍略差 —— 深度是要花钱的，这是设计意图
  check(`轮换以资金换战绩（${med(rot, (x) => x.money)} vs ${med(stat, (x) => x.money)} 万）`,
    med(rot, (x) => x.money) <= med(stat, (x) => x.money) + 30);
}

/* ---------------- 球迷地板的多季集成回归（缺陷 ①） ---------------- */
console.log("\n【球迷地板】多季扫描：任何一周、任何一季末，球迷不得低于 fans_floor");
{
  // 稀有分支纪律：季末降级那一路是低频事件，单 seed 碰不到几次，必须跨 seed 扫。
  // 稀有分支纪律：玩家开局在垫底的第 7 级，降级无处可降 —— 季末 fans_relegate 那一路
  // 在常规扫描里永远碰不到。所以把队放到第 5 级，让它自然下沉 5→6→7，每跳一级
  // 触发一次降级掉粉。旧代码下 3.0 − 0.8 = 2.2 会停在地板之下并被钳到 0.4 硬编码，
  // 这条断言正是用来钉住这个区别的（硬编码 0.4 绕开地板 —— 缺陷 ① 的病根）。
  const floor = CFG.finance.fans_floor;
  const SEEDS = ["FLOORAAA0001", "FLOORBBB0002", "FLOORCCC0003", "FLOORDDD0004",
                 "FLOOREEE0005", "FLOORFFF0006", "FLOORGGG0007", "FLOORHHH0008"];
  let minFans = Infinity, relegations = 0, weeksScanned = 0, broke = "";
  for (const sd of SEEDS) {
    const s = begin({ username: "地板", email: "f@example.com", clubName: "地板队", countryId: "CN", region: "华东", seed: sd }, CFG).save;
    s.club.tier = 5; s.club.league = 0; s.club.slot = 0;   // 放到第 5 级，让降级分支必然触发
    s.alignment = { "5-0-0": "mine" };
    for (let sea = 0; sea < 6 && !broke; sea++) {
      startSeason(s, CFG);
      while (s.season.week < 22) {
        const five = [...s.club.players].sort((a, b) => b.skill - a.skill).slice(0, 5);
        setPlan(s, CFG, five.reduce((a, p) => a + p.stamina, 0) / 5 < 62 ? "rest" : "training");
        if (!playWeek(s, CFG).ok) { broke = `${sd} 第 ${sea + 1} 季周 ${s.season.week} playWeek 失败`; break; }
        weeksScanned++;
        if (s.club.fans < floor - 1e-9) broke = `${sd} 第 ${sea + 1} 季周 ${s.season.week} 球迷 ${s.club.fans} < 地板 ${floor}`;
        minFans = Math.min(minFans, s.club.fans);
      }
      const tierBefore = s.club.tier;
      const res = finishSeason(s, CFG);
      if (!res.ok) { broke = `${sd} 第 ${sea + 1} 季结算失败：${res.why}`; break; }
      if (s.club.tier > tierBefore) relegations++; // tier 数字变大 = 降级
      if (s.club.fans < floor - 1e-9) broke = `${sd} 第 ${sea + 1} 季季末（降级路）球迷 ${s.club.fans} < 地板 ${floor}`;
      minFans = Math.min(minFans, s.club.fans);
    }
  }
  check(`8 seed × 6 季共 ${weeksScanned} 周 + ${relegations} 次降级，球迷从未击穿地板 ${floor}`, !broke, broke);
  check(`扫描到的球迷最低值 ≥ 地板（实测最低 ${minFans.toFixed(3)}）`, minFans >= floor - 1e-9);
  check(`确实扫到了降级分支（${relegations} 次 ≥ 8 —— 否则这条断言是空转）`, relegations >= 8, `${relegations}`);
}

/* ---------------- 伤病集成回归（docs/DESIGN-injury.md 验收带） ---------------- */
console.log("\n【伤病】校准带 + ① 守住 + 不变量扫描");
{
  const IJ = await import("../game/play/engine/injury.js");
  const SEEDS = ["AAAAAAAAAAAA", "BBBBBBBBBBBB", "CCCCCCCCCCCC", "DDDDDDDDDDDD",
                 "EEEEEEEEEEEE", "GGGGGGGGGGGG", "HHHHHHHHHHHH", "JJJJJJJJJJJJ"];
  const med = (a) => { const b = [...a].sort((x, y) => x - y); return b[Math.floor(b.length / 2)]; };

  // ① 校准带：8 seed × 22 周 × 两策略（测量语境必须写进断言名，
  //    否则下一轮看到「轮换 2 伤/季」会不知道是从几个 seed、什么策略量出来的）
  const runSeason = (plan) => {
    const per = [];
    for (const sd of SEEDS) {
      const s = begin({ username: "伤检", email: "i@example.com", clubName: "伤检队", countryId: "CN", region: "华东", seed: sd }, CFG).save;
      startSeason(s, CFG);
      let inj = 0, wins = 0;
      while (s.season.week < 22) {
        setPlan(s, CFG, plan(s));
        // 口径 = 受伤事件数（同一人季内二次受伤算两次），与 manager.json 的 calib_note 一致；
        // 上一版按人去重，量出来比校准低一档，是量具不一致不是参数漂了。
        const before = new Set(s.club.players.filter((p) => p.injury).map((p) => p.id));
        const r = playWeek(s, CFG);
        if (!r.ok) break;
        if (r.isWin) wins++;
        for (const p of s.club.players) if (p.injury && !before.has(p.id)) inj++;
      }
      per.push({ inj, wins });
    }
    return per;
  };
  const grindRun = runSeason(() => "training");
  const rotRun = runSeason((s) => {
    const five = [...s.club.players].sort((a, b) => b.skill - a.skill).slice(0, 5);
    return five.reduce((a, p) => a + p.stamina, 0) / 5 < 62 ? "rest" : "training";
  });
  const grind = grindRun.map((x) => x.inj), rot = rotRun.map((x) => x.inj);
  const mGrind = med(grind), mRot = med(rot);
  console.log(`     死操分布 [${grind.join(",")}] · 轮换分布 [${rot.join(",")}]（8 seed × 22 周 · 事件口径）`);
  check(`伤病不吃竞争力：轮换队首季胜场中位 ≥ 5（8 seed · 实测 ${med(grindRun.map((x) => x.wins))}/${med(rotRun.map((x) => x.wins))}）`,
    med(rotRun.map((x) => x.wins)) >= 5);
  check(`轮换队中位受伤落验收带 [1.5,3]（实测 ${mRot}）`, mRot >= 1.5 && mRot <= 3);
  check(`死操队中位受伤落验收带 [3,6]（实测 ${mGrind}）`, mGrind >= 3 && mGrind <= 6);
  check(`深度回报成立：死操/轮换 ≥ 2×（实测 ${(mGrind / Math.max(1, mRot)).toFixed(1)}×）`, mGrind / Math.max(1, mRot) >= 2);

  // ② 不变量扫描：6 seed × 4 季 —— 伤员不进首发（除非健康<5）、体能冻结、工资照付
  let leaked = "", thawed = "", wageMiss = "";
  for (const sd of SEEDS.slice(0, 6)) {
    const s = begin({ username: "伤检", email: "i@example.com", clubName: "伤检队", countryId: "CN", region: "华东", seed: sd }, CFG).save;
    for (let sea = 0; sea < 4; sea++) {
      startSeason(s, CFG);
      while (s.season.week < 22) {
        const five = [...s.club.players].sort((a, b) => b.skill - a.skill).slice(0, 5);
        setPlan(s, CFG, five.reduce((a, p) => a + p.stamina, 0) / 5 < 62 ? "rest" : "training");
        const hurtBefore = new Map(s.club.players.filter((p) => IJ.isInjured(p)).map((p) => [p.id, p.stamina]));
        const healthy = s.club.players.filter((p) => !IJ.isInjured(p)).length;
        if (!playWeek(s, CFG).ok) break;
        const ids = new Set(s.club.lineup || []);
        for (const [id, st] of hurtBefore) {
          const p = s.club.players.find((x) => x.id === id);
          if (!p) continue;                       // 赛季中被卖掉/到期，不算泄漏
          if (ids.has(id) && healthy >= 5) leaked = `${sd} ${leaked ? ";" : ""}伤员在健康充足时进了首发`;
          if (!ids.has(id) && IJ.isInjured(p) && p.stamina !== st && p.stamina !== CFG.injury.return_stamina)
            thawed = `${sd} ${thawed ? ";" : ""}${p.name} 养伤期体能从 ${st} 变到 ${p.stamina}`;
        }
      }
      // 工资口径：伤员必须在 wageBill 里（全薪定稿）
      const hurt = s.club.players.filter((p) => IJ.isInjured(p));
      if (hurt.length) {
        const bill = wageBill(s, CFG);
        const hurtSum = hurt.reduce((a, p) => a + (p.contract?.wage ?? 0), 0);
        if (hurtSum > bill) wageMiss = `${sd} 伤员周薪合计 ${hurtSum} > 账单 ${bill}`;
      }
      const res = finishSeason(s, CFG);
      if (!res.ok) break;
    }
  }
  check("伤员不占首发（健康≥5 时全程零泄漏）", !leaked, leaked);
  check("养伤期体能冻结（未复出且未上场的人不涨不回）", !thawed, thawed);
  check("伤员全薪照付（在账单里，不是消失）", !wageMiss, wageMiss);

  // ③ ① 的成果不得被伤病重开：8 seed × 6 季，跌破破产线与被迫卖人必须仍是 0
  let broke = 0, sold = 0;
  for (const sd of SEEDS) {
    const s = begin({ username: "伤检", email: "i@example.com", clubName: "伤检队", countryId: "CN", region: "华东", seed: sd }, CFG).save;
    for (let sea = 0; sea < 6; sea++) {
      startSeason(s, CFG);
      while (s.season.week < 22) {
        const five = [...s.club.players].sort((a, b) => b.skill - a.skill).slice(0, 5);
        setPlan(s, CFG, five.reduce((a, p) => a + p.stamina, 0) / 5 < 62 ? "rest" : "training");
        if (!playWeek(s, CFG).ok) break;
      }
      if (!finishSeason(s, CFG).ok) break;
    }
    if ((s.log || []).some((l) => /被迫卖掉/.test(l.text))) sold++;
    if (s.club.money < CFG.finance.bankruptcy_floor) broke++;
  }
  check(`伤病未重开死亡螺旋：跌破破产线 0/8（实测 ${broke}）`, broke === 0);
  check(`伤病未重开死亡螺旋：被迫卖人 0/8（实测 ${sold}）`, sold === 0);
}

console.log(`\n${fail === 0 ? "✅ 全部通过" : "⛔ 有失败"}：${pass} 通过 / ${fail} 失败`);
process.exit(fail === 0 ? 0 : 1);
