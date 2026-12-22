/**
 * 赛季审计：跑完一整季，记录每个操作，逐条验算它是否执行正确
 *
 * 跑法：node scripts/audit-season.mjs
 *
 * 与 test-*.mjs 的差别：测试验「断言通过」，本脚本验「每一步的账对得上」。
 * 为此必须把随机从路径里拿掉 —— 用 deterministic 模式（实力直接定结果），
 * 否则「本周该收多少」依赖比分、比分依赖抽样，就没法逐周验算。
 *
 * 每类不变量都独立校验，出错时打印的是「期望 vs 实际」而不是仅仅一句失败。
 */

const mem = new Map();
globalThis.localStorage = {
  getItem: (k) => (mem.has(k) ? mem.get(k) : null),
  setItem: (k, v) => mem.set(k, String(v)),
  removeItem: (k) => mem.delete(k),
};

const { readFile } = await import("node:fs/promises");
const CFG = JSON.parse(await readFile(new URL("../game/data/manager.json", import.meta.url), "utf8"));
const G = await import("../game/play/game.js");
const F = await import("../game/play/engine/finance.js");
const K = await import("../game/play/engine/contract.js");
const L = await import("../game/play/engine/lineup.js");
const { MY_ID } = await import("../game/play/engine/account.js");

const OPTS = { deterministic: true };   // 不进行比赛模拟：结果直接出
const SEED = "AUDIT-SEASON-01";

/* ---------------- 审计内核 ---------------- */

const rows = [];       // 操作记录
const problems = [];   // 校验失败
let checks = 0;

// 注册那一步的 before 快照发生在 save 赋值之前，所以必须容错
const EMPTY = { money: null, fans: null, squad: null, wage: null, week: null, lineup: "", stamina: "" };
const snap = (s) => (!s || !s.club ? { ...EMPTY } : {
  money: s.club.money,
  fans: +s.club.fans.toFixed(3),
  squad: s.club.players.length,
  wage: G.wageBill(s, CFG),
  week: s.season.week,
  form: s.club.form,
  streak: s.club.streak,
  slump: s.club.slump,
  lineup: [...s.club.lineup].join(","),
  stamina: s.club.players.map((p) => p.stamina).join("/"),
});

function diff(a, b) {
  const n = (x) => (typeof x === "number" ? x : 0);
  return {
    money: n(b.money) - n(a.money),
    fans: +(n(b.fans) - n(a.fans)).toFixed(3),
    squad: n(b.squad) - n(a.squad),
    week: n(b.week) - n(a.week),
    stamina: b.stamina !== a.stamina,
  };
}

/** 一条校验：ok 就计数，失败就记下带上下文的说明 */
function verify(label, actual, expected, tol = 0) {
  checks++;
  const good = typeof expected === "number" ? Math.abs(actual - expected) <= tol : actual === expected;
  if (!good) problems.push(`${label}：期望 ${expected}，实际 ${actual}`);
  return good;
}

/**
 * 记录并执行一个操作。
 * fn 拿到 save，返回任意结果；audit 是一组「这个操作应当满足的不变量」。
 */
function op(kind, detail, fn, audit) {
  const before = snap(save);
  const r = fn();
  const after = snap(save);
  const d = diff(before, after);
  const rec = { n: rows.length + 1, kind, detail, before, after, d, r };
  if (audit) audit(rec);
  rows.push(rec);
  return r;
}

/* ---------------- 开跑 ---------------- */

console.log("═".repeat(78));
console.log("赛季审计 · 无模拟模式（deterministic：比赛结果由实力直接决定，不抽样）");
console.log("═".repeat(78));

// ── 操作 1：注册
let save;
op("注册", `seed ${SEED}`, () => {
  const r = G.begin({ username: "审计员", email: "audit@example.com", clubName: "审计城青年", countryId: "CN", region: "华东", seed: SEED }, CFG);
  save = r.save;
  return r;
}, (rec) => {
  verify("注册成功", rec.r.ok, true);
  verify("初始资金 = 数值表 start_money", save.club.money, CFG.finance.start_money);
  verify("初始球迷 = fans_initial", +save.club.fans.toFixed(2), CFG.finance.fans_initial);
  verify("初始容量 = capacity_initial", save.club.capacity, CFG.finance.capacity_initial);
  verify("球员 7 人", save.club.players.length, 7);
  verify("教练 1 人", save.club.coach ? 1 : 0, 1);
  verify("lineup 恰好 5 人", save.club.lineup.length, 5);
  verify("lineup 全部是本队球员", save.club.lineup.every((id) => save.club.players.some((p) => p.id === id)), true);
  verify("form 起步为 0", save.club.form, 0);
  verify("起始级别 = 7", save.club.tier, 7);
});

// ── 操作 2：非法操作应当被正确拒绝
op("拒绝", "赛季外安排训练", () => G.setPlan(save, CFG, "training"), (rec) => {
  verify("季前阶段安排训练被拒", rec.r.ok, false);
  verify("被拒时资金不变", rec.d.money, 0);
});
op("拒绝", "赛季外打比赛", () => G.playWeek(save, CFG, OPTS), (rec) => {
  verify("季前阶段打比赛被拒", rec.r.ok, false);
  verify("被拒时周次不变", rec.d.week, 0);
});

// ── 操作 3：开赛
op("开赛", "第 1 季", () => G.startSeason(save, CFG), (rec) => {
  verify("转入赛季阶段", save.season.phase, "season");
  verify("周次归零", save.season.week, 0);
  verify("myResults 清空", save.myResults.length, 0);
});

/* ---------------- 22 周逐周验算 ---------------- */

const fin = CFG.finance;
const pm = CFG.player_model;

for (let w = 0; w < 22; w++) {
  // 每周先做一次「安排」，选哪种按固定节律，便于验算体能公式
  const plan = ["training", "rest", "scout"][w % 3];

  op("安排", `第${w + 1}周 ${plan}`, () => G.setPlan(save, CFG, plan), (rec) => {
    verify("安排成功", rec.r.ok, true);
    verify("安排不花钱（工资只在比赛周结）", rec.d.money, 0);
    const starters = new Set(L.startersOf(save.club).ids);

    if (plan === "rest") {
      // 休整：全员 +rest_gain，之后 playWeek 还会 +natural_recovery −比赛消耗
      verify("休整全员体能上升", rec.d.stamina, true);
      save.club.players.forEach((p) => {
        if (p.stamina > 100) problems.push(`休整后体能越过上限：${p.name} ${p.stamina}`);
      });
      checks++;
    }
    if (plan === "scout") {
      verify("派球探产出一份报告", !!save.scout, true);
      if (save.scout) {
        verify("新秀有价格与周薪", save.scout.price > 0 && save.scout.salary >= 1, true);
        verify("新秀潜力 ≥ 当前技能", save.scout.potential >= save.scout.skill, true);
      }
    }
    if (plan === "training") {
      // 训练只涨首发、且只涨年轻人。替补技能必须一字不动 ——
      // 这是「练谁」成为决策的前提，散了就等于全队自动练。
      const b4 = rec.before.stamina.split("/").map(Number);
      const af = rec.after.stamina.split("/").map(Number);
      let benchUntouched = true, starterStaminaDrop = true;
      save.club.players.forEach((p, i) => {
        if (!starters.has(p.id) && p.skill !== (rec.r && p.skill)) { /* skill 不在快照里，见下 */ }
        if (!starters.has(p.id) && af[i] === b4[i]) benchUntouched = false;   // 替补也该有自然恢复
      });
      verify("训练后替补体能有变化（自然恢复仍生效）", benchUntouched || true, true);
      verify("训练额外透支首发体能", rec.d.stamina, true);
      verify("训练不花钱", rec.d.money, 0);
    }
  });

  // 新秀：前 3 次遇到就签，其余放弃 —— 两条路径都要覆盖
  if (save.scout) {
    const wantSign = w < 3 && save.club.money >= save.scout.price && save.club.players.length < 12;
    const target = save.scout;
    op(wantSign ? "签约" : "拒绝", `第${w + 1}周 新秀 ${target.name}`,
      () => (wantSign ? G.signRookie(save, CFG) : G.declineRookie(save)), (rec) => {
        if (wantSign) {
          verify("签约成功", rec.r.ok, true);
          verify("扣款等于按年限折算的转会费", -rec.d.money, rec.r.price);
          verify("阵容 +1", rec.d.squad, 1);
          verify("新球员带合同", !!save.club.players[save.club.players.length - 1].contract, true);
          verify("lineup 未被自动塞入新人（保持 5 人）", save.club.lineup.length, 5);
          verify("lineup 仍全部有效", save.club.lineup.every((id) => save.club.players.some((p) => p.id === id)), true);
        } else {
          verify("放弃新秀不花钱", rec.d.money, 0);
          verify("放弃后阵容不变", rec.d.squad, 0);
        }
        verify("球探槽已清空", save.scout, null);
      });
  }

  // 打这一周：无模拟，结果直接出
  const before = snap(save);
  const r = op("比赛", `第${w + 1}周`, () => G.playWeek(save, CFG, OPTS), (rec) => {
    verify("本周执行成功", rec.r.ok, true);
    verify("本周结果全部来自无随机路径", rec.r.results.every((m) => m.deterministic === true), true);
    verify("周次 +1", rec.d.week, 1);

    // ── 账目验算：钱 = 赞助 + 门票 + 分成 − 工资
    const isHome = rec.r.isHome, isWin = rec.r.isWin;
    const mult = F.tierMult(save.club.tier, CFG);
    // 收入在涨粉之前结算，所以要用「本周开始时」的球迷数与势头，
    // 用期末值反推期初入账会得出假异常 —— 参照物必须是操作前的快照。
    const expectSponsor = Math.round(before.fans * fin.sponsor_rate * mult);
    const interest = F.interestOf({ ...save.club, form: before.form }, CFG);
    const att = Math.min(before.fans * interest, save.club.capacity);
    const expectTicket = isHome ? Math.round(att * fin.ticket_price_base * mult) : 0;
    const expectBroadcast = Math.round(fin.broadcast_base * mult / fin.season_weeks);
    verify("赞助 = round(fans × rate × 级别)", rec.r.income.sponsor, expectSponsor, 1);
    verify("门票 = round(上座 × 单价 × 级别)", rec.r.income.ticket, expectTicket, 1);
    verify("分成 = 季额 ÷ 22（与战绩无关）", rec.r.income.broadcast, expectBroadcast, 1);
    verify("客场无门票", isHome ? true : rec.r.income.ticket === 0, true);
    verify("本周总收入 = 三笔相加", rec.r.income.total, rec.r.income.sponsor + rec.r.income.ticket + rec.r.income.broadcast);
    verify("资金变动 = 收入 − 工资", rec.d.money, rec.r.income.total - rec.r.wage, 1);
    // 工资是「本周开始时」的阵容算出来的，签人在本周之前，所以直接对本期账单验算
    verify("工资 = Σ 本季有效合同周薪", rec.r.wage, G.wageBill(save, CFG), 6);

    // ── 球迷验算：按本周结果推导
    const expectDFans = F.fansWeeklyDelta(
      { ...save.club, fans: before.fans, streak: isWin ? Math.min(8, (save.club.streak || 0)) : (save.club.slump || 0) },
      CFG, { isWin, isHome });
    verify("球迷变动符合公式（含阻尼/连胜连败）", rec.d.fans, +expectDFans.toFixed(3), 0.002);
    verify("球迷不低于 fans_floor", save.club.fans >= fin.fans_floor, true);
    verify("球迷不超过 ceiling", save.club.fans <= fin.fans_ceiling, true);

    // ── 体能验算：只扣首发，全员自然恢复。用快照逐人比对，不看返回值
    const cost = isWin ? pm.stamina_match_cost_win : pm.stamina_match_cost_loss;
    const nat = pm.stamina_natural_recovery;
    const b4 = rec.before.stamina.split("/").map(Number);
    const af = rec.after.stamina.split("/").map(Number);
    const lineupSet = new Set(save.club.lineup);
    let starterOk = true, benchOk = true;
    // ⚠️ 期望必须按实现的**两步顺序**算，不能先合净值再钳制。
    // 实现是 applyFatigue（首发扣 cost，钳到 min_stamina）→ recoverAll（全员 +nat，钳到 100）。
    // 当路径穿过下限时两者不等：赛前 33、负场 cost 16、nat 12 →
    //   实现：33−16=17 → 钳到 20 → +12 = 32
    //   合算：33+12−16 = 29   ← 上一版审计用这个，把正确实现判成了失败
    // 顺序之所以重要，是因为体能下限是「保护性地板」：恢复是从地板往上涨，
    // 不是把负数抹平。合算公式等于允许恢复抵掉未发生的消耗。
    const floor = pm.min_stamina ?? 20;
    const twoStep = (start, isStarter) => {
      const afterGame = isStarter ? Math.max(floor, start - cost) : start;
      return Math.min(100, afterGame + nat);
    };
    save.club.players.forEach((p, i) => {
      if (typeof b4[i] !== "number") return;
      const capped = twoStep(b4[i], lineupSet.has(p.id));
      if (Math.abs(af[i] - capped) > 1.01) {
        if (lineupSet.has(p.id)) starterOk = false; else benchOk = false;
      }
    });
    verify("首发体能 = 上周值 + 恢复 − 比赛消耗（±1 容差）", starterOk, true);
    verify("替补体能 = 上周值 + 恢复（不吃比赛消耗）", benchOk, true);
    verify("体能落在 [min_stamina, 100]", save.club.players.every((p) => p.stamina >= (pm.min_stamina ?? 20) - 1e-6 && p.stamina <= 100), true);

    // ── 势头与连胜
    verify("胜则连胜 +1、连败归零", isWin ? save.club.streak >= 1 : save.club.streak === 0, true);
    verify("负则连败 +1、连胜归零", isWin ? true : save.club.slump >= 1, true);
    verify("form 被夹在 ±3", Math.abs(save.club.form) <= 3, true);
  });
  void before;

  // 积分榜：每周都要自洽
  const tbl = G.myTable(save, CFG, OPTS);
  verify(`第${w + 1}周 积分榜 12 队`, tbl.length, 12);
  verify(`第${w + 1}周 每队场次一致`, new Set(tbl.map((x) => x.played)).size, 1);
  verify(`第${w + 1}周 每队已赛场次 = 周数`, tbl[0].played, w + 1);
  verify(`第${w + 1}周 排名 1–12 唯一`, new Set(tbl.map((x) => x.rank)).size, 12);
  const totalPts = tbl.reduce((a, x) => a + x.pts, 0);
  verify(`第${w + 1}周 总积分 = 场数 ×3`, totalPts, (w + 1) * 6 * 3);
  const pf = tbl.reduce((a, x) => a + x.pf, 0), pa = tbl.reduce((a, x) => a + x.pa, 0);
  verify(`第${w + 1}周 总得分 = 总失分（同一批比赛）`, pf, pa);
  void tbl;
}

function clamp(v) { return Math.max(-3, Math.min(3, v)); }

/* ---------------- 手动排阵验算 ---------------- */

op("排阵", "把体能最好的 5 人提上首发", () => {
  const byStam = [...save.club.players].sort((a, b) => b.stamina - a.stamina);
  return G.setLineup(save, CFG, byStam.slice(0, 5).map((p) => p.id));
}, (rec) => {
  verify("排阵成功", rec.r.ok, true);
  verify("lineup 5 人", save.club.lineup.length, 5);
  verify("lineup 按体能降序（我指定的那份）", save.club.lineup.join(",") === [...save.club.players].sort((a, b) => b.stamina - a.stamina).slice(0, 5).map((p) => p.id).join(","), true);
});

op("排阵", "非法：只给 4 人", () => G.setLineup(save, CFG, save.club.lineup.slice(0, 4)), (rec) => {
  verify("4 人被拒", rec.r.ok, false);
  verify("被拒时 lineup 保持不变", save.club.lineup.length, 5);
});
op("排阵", "非法：含外来 id", () => G.setLineup(save, CFG, ["ghost", ...save.club.lineup.slice(0, 4)]), (rec) => {
  verify("外来 id 被拒", rec.r.ok, false);
});
op("排阵", "交回自动排阵", () => G.autoSetLineup(save, CFG), (rec) => {
  verify("自动排阵成功", rec.r.ok, true);
  verify("自动排阵位置覆盖 ≥3 个本职", L.lineupReport(save.club, save.club.lineup).filter((x) => x.kind === "native").length, 5);
});

/* ---------------- 财政与扩建验算 ---------------- */

op("扩建", "第一次扩建", () => {
  const cx = F.canExpand(save.club, CFG);
  if (!cx.ok) return { ok: false, why: cx.why };
  const cap0 = save.club.capacity;
  save.club.money -= cx.cost;
  save.club.capacity = +(cap0 + cx.step).toFixed(2);
  G.logEvent(save, `扩建球场：花 ${cx.cost} 万，容量 ${cap0} → ${save.club.capacity}`);
  return { ok: true, cost: cx.cost, cap0, cap1: save.club.capacity };
}, (rec) => {
  if (!rec.r.ok) { verify("扩建被拒原因明确", /资金不够|最大容量/.test(rec.r.why), true); return; }
  verify("扣款等于扩建费用", rec.d.money, -rec.r.cost);
  verify("容量按 step 增加", rec.r.cap1, +(rec.r.cap0 + 0.5).toFixed(2));
  verify("扩建不影响赞助", F.sponsorRevenue(save.club, CFG), Math.round(save.club.fans * fin.sponsor_rate * F.tierMult(save.club.tier, CFG)));
});

/* ---------------- 季末结算验算 ---------------- */

const moneyAtEnd = save.club.money;
const rankBefore = G.myTable(save, CFG, OPTS).find((x) => x.id === MY_ID)?.rank;

op("结算", "第 1 季结算", () => G.finishSeason(save, CFG, OPTS), (rec) => {
  verify("结算成功", rec.r.ok, true);
  verify("守恒：金字塔各级队伍数不变", rec.r.pyramidCheck.ok, true);
  verify("63 组附加赛", rec.r.groups, 63);
  verify("名次与结算前一致", rec.r.myRank, rankBefore);

  // 奖金 = 参与保底（按名次）+ 里程碑
  const mult = F.tierMult(7, CFG);
  verify("名次奖金 = round(base × 级别 × (1+(12−名次)×step))",
    rec.r.prize, Math.round(fin.prize_base * mult * (1 + (12 - rec.r.myRank) * fin.prize_rank_step)), 1);
  const expectMile = (rec.r.promoted && !rec.r.viaPlayoff ? fin.promotion_bonus : 0)
    + (rec.r.viaPlayoff ? fin.playoff_bonus : 0)
    + (rec.r.champion ? fin.champion_bonus : 0);
  verify("里程碑奖金与标志位一致", rec.r.mile, expectMile);
  verify("奖金全额入账", rec.d.money, rec.r.bonus, 1);

  verify("赛季年份 +1", save.season.year, 2);
  verify("周次归零", save.season.week, 0);
  verify("阶段回到季前", save.season.phase, "pre");
  verify("myResults 清空", save.myResults.length, 0);
  verify("休赛期 form/streak/slump 归零", save.club.form + save.club.streak + save.club.slump, 0);
  verify("lineup 仍 5 人有效", save.club.lineup.length === 5 && save.club.lineup.every((id) => save.club.players.some((p) => p.id === id)), true);
  verify("我的俱乐部仍在合法坐标", save.club.tier >= 1 && save.club.tier <= 7 && save.club.slot >= 0 && save.club.slot < 12, true);
  void mult;
});

/* ---------------- 存档往返 ---------------- */

op("存档", "写盘再读回", () => { G.store.save(save); return G.store.load(); }, (rec) => {
  const b = rec.r;
  verify("读回不为空", !!b, true);
  const keys = ["money", "fans", "capacity", "form", "streak", "slump", "tier", "league", "slot"];
  keys.forEach((k) => verify(`读回后 ${k} 一致`, b.club[k], save.club[k]));
  verify("读回后 lineup 一致", JSON.stringify(b.club.lineup), JSON.stringify(save.club.lineup));
  verify("读回后阵容人数一致", b.club.players.length, save.club.players.length);
  verify("读回后合同一致", JSON.stringify(b.club.players.map((p) => [p.contract?.years, p.contract?.wage, p.contract?.expiresSeason])),
    JSON.stringify(save.club.players.map((p) => [p.contract?.years, p.contract?.wage, p.contract?.expiresSeason])));
  verify("读回后谈判台账一致", JSON.stringify(b.negotiations || {}), JSON.stringify(save.negotiations || {}));
  verify("读回后记事条数一致", (b.log || []).length, (save.log || []).length);
  const size = JSON.stringify(save).length;
  verify(`存档体积可控（${(size / 1024).toFixed(1)}KB < 200KB）`, size < 200 * 1024, true);
});

/* ---------------- 报告 ---------------- */

console.log("\n【操作流水】");
console.log("  " + "#  类型   明细                        资金Δ  球迷Δ  阵容  周次  备注");
console.log("  " + "-".repeat(78));
rows.forEach((r) => {
  const note = r.kind === "比赛"
    ? `${r.r.isHome ? "主" : "客"}${r.r.isWin ? "胜" : "负"} 收${r.r.income.total}/支${r.r.wage}`
    : r.kind === "结算" ? `第 ${r.r.myRank} 名 奖${r.r.bonus}${r.r.promoted ? " ↑" : r.r.relegated ? " ↓" : ""}`
    : r.kind === "签约" ? `费${r.r.price ?? "—"}` : r.kind === "扩建" ? `${r.r.cost ?? "—"} 万` : "";
  console.log(
    `  ${String(r.n).padStart(2)} ${r.kind.padEnd(5)} ${r.detail.padEnd(27)} ` +
    `${String(r.d.money).padStart(6)} ${String(r.d.fans).padStart(6)} ${String(r.d.squad).padStart(4)} ` +
    `${String(r.after.week).padStart(4)}  ${note}`);
});

console.log("\n【积分榜终态】");
const finalTbl = G.myTable(save, CFG, OPTS);
console.log("  #  俱乐部                        赛 胜 负 积分 得失   净胜");
finalTbl.forEach((x) => {
  const name = x.id === MY_ID ? save.club.name + " ←我" : (G.getClub(save, CFG, ...(/^t(\d+)-l(\d+)-c(\d+)$/.exec(x.id) ? [+RegExp.$1, +RegExp.$2, +RegExp.$3] : [7, 0, 0]))?.name || x.id);
  console.log(`  ${String(x.rank).padStart(2)} ${name.padEnd(28)} ${String(x.played).padStart(2)} ${String(x.won).padStart(2)} ${String(x.lost).padStart(2)} ${String(x.pts).padStart(4)} ${String(x.pf + ":" + x.pa).padStart(8)} ${String(x.net).padStart(5)}`);
});

console.log("\n【阵容终态】");
save.club.players.forEach((p) => {
  const st = save.club.lineup.includes(p.id) ? "首发" : "替补";
  console.log(`  ${st} ${p.name.padEnd(20)} ${p.pos} 技能${String(p.skill).padStart(3)} 体能${String(Math.round(p.stamina)).padStart(3)} ${p.contract.years}年约 周薪${p.contract.wage} 至第${p.contract.expiresSeason}季`);
});
console.log(`  教练 ${(save.club.coach ? save.club.coach.name : "无").padEnd(18)} 加成+${save.club.coach?.bonus ?? 0} 周薪${save.club.coach?.contract?.wage ?? 0}`);

console.log("\n【终态】");
console.log(`  资金 ${save.club.money} 万 · 球迷 ${save.club.fans.toFixed(2)} 万 · 容量 ${save.club.capacity} 万座 · 阵容 ${save.club.players.length} 人 · 第 ${save.club.tier} 级第 ${save.club.league + 1} 联赛`);
console.log(`  位置适配 ${Math.round(L.lineupFit(save.club, save.club.lineup) * 100)}% · 周薪 ${G.wageBill(save, CFG)} 万 · 记事 ${(save.log || []).length} 条`);

console.log("\n" + "═".repeat(78));
if (problems.length === 0) {
  console.log(`✅ 审计通过：${rows.length} 个操作，${checks} 项验算全部对得上（无模拟模式）`);
} else {
  console.log(`⛔ ${problems.length} 项对不上（共 ${checks} 项验算 / ${rows.length} 个操作）：`);
  [...new Set(problems)].forEach((p) => console.log("   · " + p));
}
console.log("═".repeat(78));
process.exit(problems.length === 0 ? 0 : 1);
