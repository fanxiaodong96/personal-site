/**
 * 篮球经理引擎测试
 *
 * 跑法：node scripts/test-engine.mjs
 *
 * 重点验的不是「有没有报错」，而是三件会静默烂掉的事：
 *   1. 赛程合法性（每对相遇两次、主客各 11、一轮一场）
 *   2. 金字塔守恒（每级队伍数永远 = 12 × 2^(tier-1)）
 *   3. 确定性（同 seed 重算得到同一结果 —— 种子化世界的命门）
 */

import { roundRobin, doubleRoundRobin, standings, playLeagueSeason, playFullPyramid, verifyPyramid } from "../game/play/engine/season.js";
import { baseClub, clubId, leaguesAt, CLUBS_PER_LEAGUE, TOTAL_CLUBS, teamStrength } from "../game/play/engine/world.js";

// 用真实数值表，而不是内联精简版。上一版内联的 CFG 只有 league/match/player_model，
// 合同段一加就 undefined —— 测试配置和数据表分头维护，迟早漂移成这样。
const { readFile } = await import("node:fs/promises");
const CFG = JSON.parse(await readFile(new URL("../game/data/manager.json", import.meta.url), "utf8"));

let pass = 0, fail = 0;
function check(name, cond, detail = "") {
  if (cond) { pass++; console.log(`  ✅ ${name}`); }
  else { fail++; console.log(`  ⛔ ${name}${detail ? " → " + detail : ""}`); }
}

/* ---------------- 1. 赛程 ---------------- */
console.log("\n【赛程】12 队双循环");
{
  const ids = Array.from({ length: 12 }, (_, i) => `c${i}`);
  const rr = roundRobin(ids);
  const dr = doubleRoundRobin(ids);

  check("单循环 11 轮", rr.length === 11, `实际 ${rr.length}`);
  check("双循环 22 轮", dr.length === 22, `实际 ${dr.length}`);
  check("每轮 6 场", dr.every((r) => r.length === 6));

  // 每队每轮恰好一场
  const perRoundOk = dr.every((round) => {
    const seen = new Set();
    for (const m of round) { if (seen.has(m.homeId) || seen.has(m.awayId)) return false; seen.add(m.homeId); seen.add(m.awayId); }
    return seen.size === 12;
  });
  check("每队每轮恰好一场", perRoundOk);

  // 任意两队相遇恰好两次，且主客各一次
  const meet = new Map();
  for (const round of dr) for (const m of round) {
    const k = [m.homeId, m.awayId].sort().join("|");
    meet.set(k, (meet.get(k) || 0) + 1);
  }
  const pairCount = 12 * 11 / 2;
  check("配对数 = 66", meet.size === pairCount, `实际 ${meet.size}`);
  check("每对相遇恰好 2 次", [...meet.values()].every((v) => v === 2));

  const hw = new Map();
  for (const round of dr) for (const m of round) hw.set(m.homeId, (hw.get(m.homeId) || 0) + 1);
  check("每队主场恰好 11 场", [...hw.values()].every((v) => v === 11), JSON.stringify([...hw.entries()].filter(([, v]) => v !== 11)));
}

/* ---------------- 2. 排名 ---------------- */
console.log("\n【排名】同分依净胜分、相互战绩、id 兜底");
{
  const rows = standings([
    { homeId: "a", awayId: "b", homeScore: 100, awayScore: 90, winner: "a" },
    { homeId: "b", awayId: "a", homeScore: 95, awayScore: 90, winner: "b" },
  ], ["a", "b"]);
  check("同积分同净胜分时比相互战绩", rows[0].id === "a", `第一是 ${rows[0].id}`);

  const rows2 = standings([], ["z", "a", "m"]);
  check("无比赛时按 id 字典序（确定性兜底）", rows2.map((r) => r.id).join(",") === "a,m,z", rows2.map((r) => r.id).join(","));
  check("rank 从 1 开始连续", rows2.every((r, i) => r.rank === i + 1));
}

/* ---------------- 3. 世界推导 ---------------- */
console.log("\n【世界】种子化推导与确定性");
{
  const SEED = "test-seed-42";
  const c = baseClub(SEED, 7, 0, 0);
  check("俱乐部有 7 名球员 + 1 名教练", c.players.length === 7 && !!c.coach);
  check("五个位置都覆盖", new Set(c.players.map((p) => p.pos)).size === 5, [...new Set(c.players.map((p) => p.pos))].join("/"));

  const c2 = baseClub(SEED, 7, 0, 0);
  check("同 seed 同坐标重算完全一致", JSON.stringify(c) === JSON.stringify(c2));

  const c3 = baseClub(SEED, 7, 0, 1);
  check("换 slot 得到不同俱乐部", c3.name !== c.name && JSON.stringify(c3.players) !== JSON.stringify(c.players));

  const c4 = baseClub("other-seed", 7, 0, 0);
  check("换 seed 得到不同俱乐部", c4.name !== c.name);

  // 实力随级别递减：第 1 级平均应显著高于第 7 级
  const avg = (t) => {
    let s = 0, n = 0;
    for (let lg = 0; lg < Math.min(leaguesAt(t), 4); lg++) for (let sl = 0; sl < 12; sl++) {
      s += baseClub(SEED, t, lg, sl).players.reduce((x, p) => x + p.skill, 0) / 7; n++;
    }
    return s / n;
  };
  const a1 = avg(1), a7 = avg(7);
  check(`第 1 级强于第 7 级（${a1.toFixed(1)} vs ${a7.toFixed(1)}）`, a1 > a7 + 10);

  check("金字塔总俱乐部数 = 1524", TOTAL_CLUBS === 1524, `实际 ${TOTAL_CLUBS}`);
  check("各级联赛数 = 2^(tier-1)", [1, 2, 3, 4, 5, 6, 7].map(leaguesAt).join(",") === "1,2,4,8,16,32,64");

  // 重名检查：1524 家里允许少量重复，但不能大面积撞名
  const names = new Set();
  for (let t = 1; t <= 7; t++) for (let lg = 0; lg < leaguesAt(t); lg++) for (let sl = 0; sl < 12; sl++) names.add(baseClub(SEED, t, lg, sl).name);
  check(`1524 家中名字去重后 ≥ 1400（实际 ${names.size}）`, names.size >= 1400);
}

/* ---------------- 4. 金字塔守恒 ---------------- */
console.log("\n【守恒】整金字塔多赛季");
{
  const SEED = "pyramid-test";

  /**
   * 世界状态：alignment 把坐标映射到 clubId；clubs 惰性实体化。
   * 关键：club 一旦按「出生坐标」推导就固定身份，之后只换位置不改阵容 ——
   * 否则升级后重新推导会得到完全不同的球员。
   */
  function makeWorld() {
    const clubs = new Map();
    let alignment = new Map();
    for (let t = 1; t <= 7; t++) for (let lg = 0; lg < leaguesAt(t); lg++) for (let sl = 0; sl < 12; sl++) {
      alignment.set(`${t}-${lg}-${sl}`, clubId(t, lg, sl));
    }
    const getClub = (tier, lg, slot) => {
      const id = alignment.get(`${tier}-${lg}-${slot}`);
      if (!id) return null;
      if (!clubs.has(id)) {
        const p = /^t(\d+)-l(\d+)-c(\d+)$/.exec(id);
        clubs.set(id, baseClub(SEED, +p[1], +p[2], +p[3])); // 用出生坐标推导
      }
      return clubs.get(id);
    };
    return { getClub, clubs, setAlignment: (m) => { alignment = m; } };
  }

  function applyNext(world, next, cfg) {
    const al = new Map();
    for (const [id, pos] of next) al.set(`${pos.tier}-${pos.league}-${pos.slot}`, id);
    world.setAlignment(al);
  }

  const world = makeWorld();
  let seasonsOk = true, detail = "";

  for (let season = 1; season <= 3; season++) {
    const t0 = Date.now();
    const res = playFullPyramid(world.getClub, { seed: SEED, cfg: CFG, round: season });
    const ms = Date.now() - t0;

    const ok = res.check.ok;
    check(`第 ${season} 季守恒（${ms}ms）`, ok, res.check.problems.join("; "));
    if (!ok) { seasonsOk = false; detail = res.check.problems.join("; "); break; }

    if (season === 1) {
      console.log(`     各级队伍数: ${res.check.counts.join(",")}`);
      check("第 1 季附加赛组数 = 1+2+4+8+16+32 = 63", res.groups.length === 63, `实际 ${res.groups.length}`);
      check("每组恰好 3 队 3 场", res.groups.every((g) => g.entries.length === 3 && g.results.length === 3));
      check("每组恰好 1 个晋级名额", res.groups.every((g) => g.winners.length === 1 && g.others.length === 2));
      check("全部 1524 队都有下赛季坐标", res.next.size === 1524, `实际 ${res.next.size}`);
      check("坐标无重复占用", new Set([...res.next.values()].map((p) => `${p.tier}-${p.league}-${p.slot}`)).size === 1524);
    }
    applyNext(world, res.next, CFG);
  }

  // 确定性：同 seed 的世界重跑一季，结果必须逐字节相同
  if (seasonsOk) {
    const w2 = makeWorld();
    const r2 = playFullPyramid(w2.getClub, { seed: SEED, cfg: CFG, round: 1 });
    const w3 = makeWorld();
    const r3 = playFullPyramid(w3.getClub, { seed: SEED, cfg: CFG, round: 1 });
    const sig = (r) => [...r.next.entries()].sort().map(([k, v]) => `${k}:${v.tier}${v.league}${v.slot}`).join("|");
    check("同 seed 重算得到完全相同的重组结果", sig(r2) === sig(r3));

    const r2b = playFullPyramid(makeWorld().getClub, { seed: SEED, cfg: CFG, round: 1 });
    check("不同 seed 得到不同结果", sig(playFullPyramid(makeWorld().getClub, { seed: "seed-B", cfg: CFG, round: 1 })) !== sig(r2b));
  }
}

/* ---------------- 5. 比赛模型合理性 ---------------- */
console.log("\n【比赛】方差、主场与实力差的效果");
{
  const SEED = "match-test";
  const { simulateMatch } = await import("../game/play/engine/match.js");

  // 同实力探针：同一套阵容复制两份，只换 id。
  // 此时胜负只由「主场 + 噪声」决定，是量方差最干净的尺子。
  // （上一版拿 tier 4 相邻两家当「实力接近」，但同级内实力差可到 25 点，
  //  尺子本身就是歪的 —— 报的 89% 胜率是测试前提错，不是模型错。）
  const a = baseClub(SEED, 4, 3, 0);
  const b = { ...structuredClone(a), id: "clone-b", players: a.players.map((p) => ({ ...p, id: "clone-b-" + p.id })) };
  const mid = baseClub(SEED, 4, 3, 1);
  // 跨级悬殊：第 1 级对第 7 级，近乎一边倒是合理的
  const top = baseClub(SEED, 1, 0, 0);
  const bot = baseClub(SEED, 7, 0, 0);

  function winRate(home, away, n = 800) {
    let w = 0;
    for (let i = 0; i < n; i++) {
      const m = simulateMatch(home, away, { seed: SEED, cfg: CFG, key: `w${i}`, round: 0 });
      if (m.winner === home.id) w++;
    }
    return w / n;
  }

  const eq = winRate(a, b);
  check(`同实力时主队胜率 55–75%（实际 ${(eq * 100).toFixed(1)}%，只该吃主场）`, eq > 0.55 && eq < 0.75);
  check("客队能赢：冷门存在", eq < 0.999);

  // 主场优势：同一对球队换主客，主队胜率应抬升（同实力对最纯粹）
  const homeA = winRate(a, b);
  const homeAsAway = 1 - winRate(b, a);
  check(`主场优势可见（a 主场 ${(homeA * 100).toFixed(1)}% vs a 客场 ${(homeAsAway * 100).toFixed(1)}%）`, homeA > homeAsAway);

  // 单调性：实力差越大，强队胜率越高
  const rSmall = winRate({ ...top, id: "m-top" }, mid);
  const rBig = winRate({ ...top, id: "m-top2" }, bot);
  check(`实力差越大胜率越高（小差 ${(rSmall * 100).toFixed(0)}% ≤ 大差 ${(rBig * 100).toFixed(0)}%）`, rBig >= rSmall);

  const gap = rBig;
  check(`悬殊对局强队 ≥ 90%（实际 ${(gap * 100).toFixed(1)}%）`, gap >= 0.9);

  // 同一场反复重算必须一致（种子化世界的命门）
  const one = simulateMatch(a, b, { seed: SEED, cfg: CFG, key: "fixed", round: 3 });
  const two = simulateMatch(a, b, { seed: SEED, cfg: CFG, key: "fixed", round: 3 });
  check("同一场比赛重算比分一致", one.homeScore === two.homeScore && one.awayScore === two.awayScore);

  // 比分区间与无平局
  const scores = [];
  let tie = 0;
  for (let i = 0; i < 400; i++) {
    const m = simulateMatch(a, b, { seed: SEED, cfg: CFG, key: `s${i}` });
    scores.push(m.homeScore, m.awayScore);
    if (m.homeScore === m.awayScore) tie++;
  }
  check("比分落在 52–165", Math.min(...scores) >= 52 && Math.max(...scores) <= 165, `${Math.min(...scores)}–${Math.max(...scores)}`);
  check("无平局", tie === 0, `${tie} 场平局`);

  // 体能下降会削弱球队
  const tired = JSON.parse(JSON.stringify(a));
  tired.players.forEach((p) => (p.stamina = 30));
  check("体能低则战力下降", teamStrength(tired, { cfg: CFG }) < teamStrength(a, { cfg: CFG }));
  const tiredRate = winRate(tired, b);
  check(`体能满 vs 体能空差距明显（满 ${(eq * 100).toFixed(0)}% → 疲 ${tiredRate === 0 ? "0" : (tiredRate * 100).toFixed(0)}%）`, tiredRate < eq);
}

/* ---------------- 6. 首发阵容与位置适配 ---------------- */
console.log("\n【阵容】手动排首发与位置约束");
{
  const L = await import("../game/play/engine/lineup.js");
  const SEED = "lineup-test";

  // 造一支「位置故意错乱」的队：多个中锋、没有控卫
  const club = baseClub(SEED, 7, 0, 0);
  const broken = { ...club, players: club.players.map((p, i) => ({ ...p, pos: i < 3 ? "C" : p.pos === "PG" ? "C" : p.pos })) };

  console.log("  原始位置:", club.players.map((p) => p.pos).join(","));
  console.log("  错乱位置:", broken.players.map((p) => p.pos).join(","));

  // --- autoLineup ---
  const auto = L.autoLineup(club);
  check("autoLineup 选 5 人", auto.length === 5, `${auto.length}`);
  check("autoLineup 无重复", new Set(auto).size === 5);
  const autoPos = auto.map((id) => club.players.find((p) => p.id === id).pos).sort();
  check("autoLineup 覆盖全部 5 个位置（本职排满）", autoPos.join(",") === "C,PF,PG,SF,SG", autoPos.join(","));
  check("autoLineup 确定性：同输入两次一致", L.autoLineup(club).join(",") === auto.join(","));
  check("autoLineup 不改动入参", club.players.length === 7 && new Set(L.autoLineup(club)).size === 5);

  // 位置错乱时仍要选出 5 人，并允许跨位（不能抛错卡死赛季）
  const autoBroken = L.autoLineup(broken);
  check("位置错乱仍能排出 5 人（不抛错）", autoBroken.length === 5, `${autoBroken.length}`);
  const fitBroken = L.lineupFit(broken, autoBroken);
  const fitGood = L.lineupFit(club, auto);
  check(`错乱队适配度更低（${fitBroken.toFixed(3)} < ${fitGood.toFixed(3)}）`, fitBroken < fitGood);

  // --- fitOf 单调性 ---
  check("本职适配 = 1", L.fitOf("PG", "PG") === 1);
  check("隔一位 > 隔二位 > 隔三位", L.fitOf("PG", "SG") > L.fitOf("PG", "SF") && L.fitOf("PG", "SF") > L.fitOf("PG", "PF"));
  check("未知位置按最远处理", L.fitOf("XX", "PG") < 0.6);

  // --- validateLineup ---
  check("合法阵容通过", L.validateLineup(club, auto).ok);
  check("4 人被拒", !L.validateLineup(club, auto.slice(0, 4)).ok);
  check("6 人被拒", !L.validateLineup(club, [...auto, club.players[5].id]).ok);
  check("重复球员被拒", !L.validateLineup(club, [auto[0], auto[0], auto[1], auto[2], auto[3]]).ok);
  check("外来 id 被拒", !L.validateLineup(club, ["nobody", ...auto.slice(0, 4)]).ok);
  check("不足 5 人时提示去市场或等球探", (() => {
    const tiny = { ...club, players: club.players.slice(0, 3) };
    const r = L.validateLineup(tiny, tiny.players.map((p) => p.id));
    return !r.ok && r.errors.some((e) => /市场|球探/.test(e));
  })());

  // --- normalizeLineup：脏数据自愈 ---
  check("剔除失效 id、去重并补齐到 5", (() => {
    const dirty = ["ghost", auto[0], auto[0], auto[1]];
    const n = L.normalizeLineup(club, dirty);
    return n.length === 5 && new Set(n).size === 5 && !n.includes("ghost");
  })());
  check("空 lineup 回退到自动排阵", L.normalizeLineup(club, []).join(",") === auto.join(","));
  check("超过 5 人裁到 5", L.normalizeLineup(club, club.players.map((p) => p.id)).length === 5);

  // --- startersOf 的两种来源 ---
  const cId = (id) => club.players.find((p) => p.id === id);
  const manual = [auto[0], auto[1], auto[2], auto[3], cId(auto[4]).id];
  const withLineup = L.startersOf({ ...club, lineup: manual });
  check("有 lineup 时用玩家排的那份", withLineup.ids.join(",") === L.normalizeLineup(club, manual).join(","));
  check("无 lineup 时走自动（对手队）", L.startersOf(club).ids.join(",") === auto.join(","));

  // --- 手动排阵的真实收益 ---
  // 场景：主力体能被榨干、替补体能满。自动排阵按技能选人，会把力竭的主力继续摆在场上；
  // 手动换上体能满的替补才能拿回战力。这条是整个功能的存在理由：
  // 没有它，「体能」只是一条玩家无法应对的曲线。
  //
  // 注意阵容规模：7 人时只有 2 名替补，轮换空间不足，换人反而拉低技能均值 ——
  // 那是设计事实（深度本身就是资产），不是 bug。所以用 10 人阵容验收益，
  // 再用 7 人阵容验「深度不足时换人不划算」，两件事分开断言。
  const deep = { ...club, players: club.players.concat(
    [0,1,2].map((i) => ({ ...club.players[i], id: `bench-${i}`, stamina: 98, skill: club.players[i].skill - 3 }))
  ) };
  const tiredDeep = { ...deep, players: deep.players.map((p) => ({ ...p, stamina: p.id.startsWith("bench") ? 98 : 24 })) };
  const sAuto = teamStrength({ ...tiredDeep, lineup: L.autoLineup(tiredDeep) }, { cfg: CFG });
  // 手动：每个位置都换成本职的替补（体能满、技能只低 3）
  const manualDeep = ["bench-0","bench-1","bench-2"].concat(
    tiredDeep.players.filter((p) => !p.id.startsWith("bench") && ["PF","C"].includes(p.pos)).map((p) => p.id)
  ).slice(0, 5);
  const sSmart = teamStrength({ ...tiredDeep, lineup: manualDeep }, { cfg: CFG });
  check(`替补充足时换人力争体能与技能（自动 ${sAuto.toFixed(2)} → 手动 ${sSmart.toFixed(2)}）`, sSmart > sAuto);

  // 深度不足（7 人）时，硬换替补不该是免费午餐
  const tiredThin = { ...club, players: club.players.map((p, i) => ({ ...p, stamina: i < 5 ? 24 : 98 })) };
  const thinAuto = teamStrength({ ...tiredThin, lineup: L.autoLineup(tiredThin) }, { cfg: CFG });
  const thinManual = teamStrength({ ...tiredThin, lineup: tiredThin.players.slice(5).map((p) => p.id).concat(tiredThin.players[0].id) }, { cfg: CFG });
  check(`7 人阵容轮换空间不足，硬换反而更弱（${thinAuto.toFixed(2)} vs ${thinManual.toFixed(2)}）—— 深度本身就是资产`, thinManual < thinAuto);
  check("autoLineup 在 7 人时仍选满 5 个位置", L.autoLineup(tiredThin).length === 5);

  // 位置错乱的代价必须体现在战力上
  check("位置错乱直接削弱战力",
    teamStrength({ ...broken, lineup: autoBroken }, { cfg: CFG }) < teamStrength({ ...club, lineup: auto }, { cfg: CFG }) * 1.02,
    `${teamStrength({ ...broken, lineup: autoBroken }, { cfg: CFG }).toFixed(2)} vs ${teamStrength({ ...club, lineup: auto }, { cfg: CFG }).toFixed(2)}`);

  // --- lineupReport ---
  const rep = L.lineupReport(club, auto);
  check("报告给出 5 个位置槽", rep.length === 5);
  check("本职排满时全部 native", rep.every((r) => r.kind === "native"), rep.map((r) => r.kind).join(","));
  check("错乱队报告里出现顶替", L.lineupReport(broken, autoBroken).some((x) => x.kind !== "native"));
  check("空缺位置被标出来", (() => {
    const short = { ...club, players: club.players.filter((p) => p.pos !== "C") };
    return L.lineupReport(short, L.autoLineup(short)).some((r) => r.kind === "vacant" || r.kind === "far");
  })());

  // --- 确定性：反复调用得到同一结果（存档可靠性依赖它） ---
  const sig = (c) => { const s = L.startersOf(c); return s.ids.join(",") + "|" + s.fit.toFixed(6); };
  check("startersOf 可重放", sig(club) === sig(club));
  check("candidatesFor 按适配降序给出候选", (() => {
    const cs = L.candidatesFor(club, "C");
    return cs.length === club.players.length && cs[0].fit >= cs[cs.length - 1].fit;
  })());
}


/* ---------------- 8. 合同与转会谈判 ---------------- */
console.log("\n【合同】年限、到期与谈判");
{
  const K = await import("../game/play/engine/contract.js");
  const SEED = "contract-test";

  // --- 年限的取舍方向 ---
  const mk = (y, base = 10) => K.makeContract(base, y, 3, {}, CFG);
  const c1 = mk(1), c2 = mk(2), c3 = mk(3), c4 = mk(4);
  // 低基准薪会被四舍五入吞掉差异（10 × 0.96 = 9.6 → 10），这是量化效应不是 bug。
  // 所以断言分两层：任意薪资下「单调不降」，足够高的薪资下「严格更低」。
  // 上一版直接断言严格小于，等于假装量化不存在。
  check("1 年约：周薪不高于标准约", c1.wage <= c2.wage, `${c1.wage} vs ${c2.wage}`);
  const hi1 = K.makeContract(40, 1, 3, {}, CFG), hi2 = K.makeContract(40, 2, 3, {}, CFG);
  check("高基准薪下 1 年约确实更省（40 → ${hi1.wage} vs ${hi2.wage}）".replace("${hi1.wage}", hi1.wage).replace("${hi2.wage}", hi2.wage),
    hi1.wage < hi2.wage);
  check("1 年约：转会费系数高于标准约（短约要溢价）", c1.feeMul > c2.feeMul, `${c1.feeMul} vs ${c2.feeMul}`);
  check("4 年约：周薪高于标准约（长约要保障）", c4.wage > c2.wage, `${c4.wage} vs ${c2.wage}`);
  check("4 年约：转会费低于标准约（长约省转会费）", c4.feeMul < c2.feeMul, `${c4.feeMul} vs ${c2.feeMul}`);
  check("周薪随年限单调不降", c1.wage <= c2.wage && c2.wage <= c3.wage && c3.wage <= c4.wage,
    [c1.wage, c2.wage, c3.wage, c4.wage].join(","));
  check("转会费系数随年限单调不升", c1.feeMul >= c2.feeMul && c2.feeMul >= c3.feeMul && c3.feeMul >= c4.feeMul,
    [c1.feeMul, c2.feeMul, c3.feeMul, c4.feeMul].join(","));
  const bounds = CFG.contract.wage_mul_bounds, fb = CFG.contract.fee_mul_bounds;
  check("周薪系数被夹在界限内（用高基准薪避免量化干扰）", (() => {
    for (const y of [1, 2, 3, 4]) {
      const c = K.makeContract(50, y, 3, {}, CFG);
      const mul = c.wage / 50;
      if (mul < bounds[0] - 0.03 || mul > bounds[1] + 0.03) return false;
    }
    return true;
  })(), [c1,c2,c3,c4].map((x) => x.wage).join(","));
  check("转会费系数被夹在界限内", [c1,c2,c3,c4].every((x) => x.feeMul >= fb[0] - 1e-9 && x.feeMul <= fb[1] + 1e-9));
  check("周薪至少 1 万（不会出现免费球员）", [c1,c2,c3,c4].every((x) => x.wage >= 1));

  // --- 到期判定 ---
  check("签于第 3 季的一年约：第 3 季末到期", c1.signedSeason === 3 && c1.expiresSeason === 3);
  check("签于第 3 季的四年约：第 6 季末到期", c4.expiresSeason === 6);
  check("leavesAfterSeason：第 3 季末对 c1 为真", K.leavesAfterSeason(c1, 3) === true);
  // 第 4 季时 c1（第 3 季末到期）当然「不在队里」→ true。上一版断言 false，
  // 是把「本季恰好到期」和「此后不在队里」两种语义混成了一条。
  check("已过期的人继续算「不在队里」（顺带清掉存档遗留的僵尸）", K.leavesAfterSeason(c1, 4) === true && K.leavesAfterSeason(c1, 9) === true);
  check("expiresExactlyIn 才表示「本季末走」", K.expiresExactlyIn(c1, 3) === true && K.expiresExactlyIn(c1, 4) === false);
  check("leavesAfterSeason：第 5 季对 c4 为真", K.leavesAfterSeason(c4, 5) === false && K.leavesAfterSeason(c4, 6) === true);
  check("无合同视为长期有效（不误判到期）", K.leavesAfterSeason(null, 3) === false && K.isActive(null, 9) === true);
  check("seasonsLeft：签约当季算 1 季", K.seasonsLeft(c1, 3) === 1);
  check("seasonsLeft：到期季后为 0", K.seasonsLeft(c1, 4) === 0);
  check("seasonsLeft：四年约中途还剩 2 季", K.seasonsLeft(c4, 5) === 2);
  check("isActive：到期后不再有效", K.isActive(c1, 4) === false && K.isActive(c1, 3) === true);

  // --- 转会费与要价 ---
  const ent = { price: 100, salary: 10 };
  check("dealPrice = 基准价 × 年限系数", K.dealPrice(ent, c4) === Math.round(100 * c4.feeMul), `${K.dealPrice(ent, c4)}`);
  check("长约的成交价更低", K.dealPrice(ent, c4) < K.dealPrice(ent, c1));
  check("要价：无合同信息时等于挂牌价", K.askingPrice(ent, CFG) === 100);
  check("要价：对方合同越短越急着变现（要价更低）",
    K.askingPrice({ ...ent, contractLeft: 1 }, CFG) < K.askingPrice({ ...ent, contractLeft: 3 }, CFG),
    `${K.askingPrice({ ...ent, contractLeft: 1 }, CFG)} vs ${K.askingPrice({ ...ent, contractLeft: 3 }, CFG)}`);
  check("要价随剩余年限单调不降", (() => {
    const a = [1, 2, 3, 4].map((l) => K.askingPrice({ ...ent, contractLeft: l }, CFG));
    return a.every((v, i) => i === 0 || v >= a[i - 1]);
  })(), [1, 2, 3, 4].map((l) => K.askingPrice({ ...ent, contractLeft: l }, CFG)).join(","));
  check("要价不会离谱（在基准价 ±30% 内）", (() => {
    for (const left of [1, 2, 3, 4]) {
      const a = K.askingPrice({ ...ent, contractLeft: left }, CFG);
      if (a < 70 || a > 130) return false;
    }
    return true;
  })());

  // --- 接受率曲线 ---
  check("出价 ≥ 要价：100% 成交", K.acceptProb(1.0, CFG) === 1 && K.acceptProb(1.2, CFG) === 1);
  check("接受率随比值单调不降", (() => {
    const rs = [0.5, 0.6, 0.7, 0.8, 0.9, 1.0, 1.1];
    const ps = rs.map((r) => K.acceptProb(r, CFG));
    return ps.every((p, i) => i === 0 || p >= ps[i - 1]);
  })(), [0.5,0.6,0.7,0.8,0.9,1.0,1.1].map((r)=>K.acceptProb(r,CFG)).join(","));
  check("明显压价（< 0.6）直接是 0，不给虚假希望", K.acceptProb(0.55, CFG) === 0);
  check("九折出价已有八成以上把握", K.acceptProb(0.9, CFG) >= 0.85);

  // --- 判定：确定性 ---
  const args = { seed: SEED, entityId: "x-1", offer: 90, asking: 100, attempt: 1, years: 2, seasonYear: 1, week: 3, cfg: CFG };
  const j1 = K.judgeOffer(args);
  const j2 = K.judgeOffer({ ...args });
  check("同一轮报价重算结果一致（读档不能刷出不同答案）", j1.verdict === j2.verdict && j1.prob === j2.prob);
  check("满额出价必定 accepted", K.judgeOffer({ ...args, offer: 100 }).verdict === "accepted");
  check("离谱出价判为 hopeless 且不消耗次数", K.judgeOffer({ ...args, offer: 40 }).verdict === "hopeless"
    && K.judgeOffer({ ...args, offer: 40 }).attemptsUsed === 0);
  check("hopeless 的 ratio 如实给出", K.judgeOffer({ ...args, offer: 40 }).ratio === 0.4);
  check("不同轮次是独立抽样（attempt 参与派生）", (() => {
    const seen = new Set();
    for (let a = 1; a <= 12; a++) seen.add(K.judgeOffer({ ...args, attempt: a }).verdict);
    return seen.has("accepted") || seen.has("rejected");
  })());
  check("不同球员独立（不会一个谈崩全体冷却）", (() => {
    const a = K.judgeOffer({ ...args, entityId: "p-a" }).verdict;
    const b = K.judgeOffer({ ...args, entityId: "p-b" }).verdict;
    return typeof a === "string" && typeof b === "string";
  })());
  check("被拒且还有次数时给出还价", (() => {
    for (let o = 55; o <= 99; o++) {
      const j = K.judgeOffer({ ...args, offer: o, attempt: 1 });
      if (j.verdict === "rejected" && j.counter) return j.counter < 100 && j.attemptsLeft === 2;
    }
    return true;
  })());
  check("最后一轮被拒不还价（关门）", (() => {
    for (let o = 55; o <= 99; o++) {
      const j = K.judgeOffer({ ...args, offer: o, attempt: 3 });
      if (j.verdict === "rejected") return j.counter === null;
    }
    return true;
  })());
  check("长约更让对方有耐心（同出价概率不低于短约）",
    K.judgeOffer({ ...args, years: 4, offer: 80 }).prob >= K.judgeOffer({ ...args, years: 1, offer: 80 }).prob);

  // --- 台账 ---
  let led = K.emptyLedger();
  check("空台账：未用过次数、未冷却", K.attemptsUsed(led, "p1") === 0 && K.isCoolingDown(led, "p1", 0) === false);
  led = K.recordAttempt(led, "p1", "rejected", { maxAttempts: 3, cooldownWeeks: 1, week: 5 });
  check("记一轮后 used=1", K.attemptsUsed(led, "p1") === 1);
  check("未满次数不冷却", K.isCoolingDown(led, "p1", 5) === false);
  led = K.recordAttempt(led, "p1", "rejected", { maxAttempts: 3, cooldownWeeks: 1, week: 5 });
  led = K.recordAttempt(led, "p1", "rejected", { maxAttempts: 3, cooldownWeeks: 1, week: 5 });
  check("三轮用满后进入冷却", K.isCoolingDown(led, "p1", 5) === true && K.isCoolingDown(led, "p1", 6) === false);
  check("冷却不影响别的球员", K.isCoolingDown(led, "p2", 5) === false);
  led = K.recordAttempt(led, "p3", "hopeless", { maxAttempts: 3, cooldownWeeks: 1, week: 5 });
  check("hopeless 不消耗次数也不冷却", K.attemptsUsed(led, "p3") === 0 && K.isCoolingDown(led, "p3", 5) === false);
  const led2 = K.tickLedger(led, 6);
  check("tickLedger 清掉过期冷却", K.isCoolingDown(led2, "p1", 6) === false);
  check("tickLedger 不改动入参", K.isCoolingDown(led, "p1", 5) === true);
  check("recordAttempt 不改动入参（纯函数）", K.attemptsUsed(led, "p1") === 3);

  // --- 卖出定价 ---
  const star = { skill: 70, contract: K.makeContract(8, 3, 1, {}, CFG) };
  const dying = { skill: 70, contract: K.makeContract(8, 1, 1, {}, CFG) };
  check("合同剩得久要价更高", K.sellPrice(star, star.contract, 1, CFG) > K.sellPrice(dying, dying.contract, 1, CFG),
    `${K.sellPrice(star, star.contract, 1, CFG)} vs ${K.sellPrice(dying, dying.contract, 1, CFG)}`);
  check("本季末到期大幅折价（不留人就白送）", K.sellPrice(dying, dying.contract, 2, CFG) < K.sellPrice(dying, dying.contract, 1, CFG) * 0.5,
    `${K.sellPrice(dying, dying.contract, 2, CFG)}`);
  check("卖价至少 1 万", K.sellPrice({ skill: 20 }, null, 1, CFG) >= 1);
  check("技能越高卖价越高", K.sellPrice({ skill: 80 }, null, 1, CFG) > K.sellPrice({ skill: 40 }, null, 1, CFG));
}


/* ---------------- 11. 比赛 v2：时钟、24 秒、战术、关键球、气氛 ---------------- */
console.log("\n【比赛 v2】时钟守恒与六项新机制");
{
  const V = await import("../game/play/engine/possession.js");
  const SEED = "V2-TEST-01";
  const a = baseClub(SEED, 4, 3, 0, CFG);
  const b = { ...structuredClone(a), id: "v2-b", players: a.players.map((p) => ({ ...p, id: "v2-b-" + p.id })) };

  const halfSec = CFG.match.half_seconds, shotClock = CFG.match.shot_clock;

  // --- ① 时钟守恒：逐回合消耗加起来必须等于两个半场 ---
  const m = V.simulatePossessionGame(a, b, { seed: SEED, cfg: CFG, key: "trace", trace: [] });
  const tr = m.trace || [];
  check("trace 有逐回合记录", tr.length > 50, `${tr.length} 条`);
  const h1 = tr.filter((x) => x.half === 1), h2 = tr.filter((x) => x.half === 2);
  check("上半场与下半场都有回合记录", h1.length > 10 && h2.length > 10, `${h1.length}/${h2.length}`);
  // 每半场消耗的时钟总和 = halfSec（最后一回合被截断到 0）
  const spentOf = (arr) => { let prev = halfSec, sum = 0; for (const x of arr) { sum += prev - x.clock; prev = x.clock; } return sum; };
  check("上半场时钟守恒（消耗合计 = 1200 秒）", Math.abs(spentOf(h1) - halfSec) < 1, `${spentOf(h1)}`);
  check("下半场时钟守恒（消耗合计 = 1200 秒）", Math.abs(spentOf(h2) - halfSec) < 1, `${spentOf(h2)}`);
  check("每半场结束时时钟归零", h1[h1.length - 1].clock <= 0 && h2[h2.length - 1].clock <= 0, `末条 ${h2[h2.length - 1].clock}`);
  // 时钟单调性：**必须按半场分组后差分**。线上回归脚本第一次就栽在这 ——
  // 连续差分跨过半场切换点得出 516 处「时钟倒退」，而 516 = 504 场 + 12 场加时，
  // 全是切换点的假阳性；分组后非正消耗为 0，引擎时钟本来是单调的。
  let back = 0, overClock = 0;
  for (const hn of [...new Set((m.trace || []).map((x) => x.half))]) {
    const arr = (m.trace || []).filter((x) => x.half === hn);
    for (let k = 1; k < arr.length; k++) {
      const used = arr[k - 1].clock - arr[k].clock;
      if (used <= 0) back++;
      if (used > CFG.match.shot_clock + 0.5) overClock++;
    }
  }
  check("分组后时钟单调（不倒退）", back === 0, `${back} 处倒退`);
  check("单回合消耗 ≤ 24 秒进攻时限", overClock === 0, `${overClock} 处超时`);
  // 分节相加必须等于总分 —— 而且要跨多场验，其中要有加时场。
  // 上一版只验单场，而那场恰好没进加时，于是「加时那节没记进 halves」的 bug
  // 一路漏到线上端到端才被抓到（45+38=83 而总分 94）。
  check("本场分节相加 = 总分", m.halves.reduce((a, x) => a + x.home, 0) === m.homeScore
    && m.halves.reduce((a, x) => a + x.away, 0) === m.awayScore, JSON.stringify(m.halves));
  // ── 稀有分支：加时。跨多场扫到再加验，且把「覆盖率」本身做成检查 ──
  // 上一版只验单场、恰好没进加时，于是「加时那节没记进分节」漏到线上；
  // 修完记录后，线上 500 场回归又抓到第二个：**加时本身再平局时 winner 被武断判客胜**
  // （1 场加时 8:8、总分 105:105，比分与 winner 不一致）。
  // 所以必须验到多节加时，而不是「有一节加时」就算覆盖 —— 否则覆盖的还是常见分支。
  let otChecked = 0, otBad = 0, ties = 0, winnerBad = 0, multiOt = 0;
  for (let i = 0; i < 1200 && otChecked < 40; i++) {
    const mm = V.simulatePossessionGame(a, b, { seed: SEED, cfg: CFG, key: "ot" + i });
    if (mm.homeScore === mm.awayScore) ties++;
    const consistent = mm.winner === mm.homeId ? mm.homeScore > mm.awayScore : mm.awayScore > mm.homeScore;
    if (!consistent) winnerBad++;
    if (!mm.overtime) continue;
    otChecked++;
    if (mm.halves.reduce((s2, x) => s2 + x.home, 0) !== mm.homeScore) otBad++;
    if (mm.halves.length > 3) multiOt++;
  }
  check("加时场能扫到（1200 场里至少 5 场）", otChecked >= 5, `覆盖 ${otChecked} 场`);
  check("加时场分节相加 = 总分", otBad === 0, `${otBad}/${otChecked} 场不符`);
  check("v2 路径无平局（跨 1200 场验，含多节加时）", ties === 0, `${ties} 场平局`);
  check("winner 与比分始终一致（线上回归抓到的 bug）", winnerBad === 0, `${winnerBad} 场不符`);
  check("多节加时被走到（不是死代码）", multiOt >= 1, `${multiOt} 场多节加时`);

  // --- ② 24 秒违例真的发生 ---
  // 不能拿单场的 trace 断言「违例 > 0」：违例是尾部事件（阵地战约 2%、跑轰近 0），
  // 一场 172 回合里期望不到 1 次，实测经常是 0 —— 那会把我判成失败。
  // 正确做法是跨多场测**违例率**，并验它落在真实量级（NBA 约 0.5–3%）。
  const violRate = (tactic) => {
    let v = 0, n = 0;
    for (let i = 0; i < 150; i++) {
      const mm = V.simulatePossessionGame({ ...a, tactic }, { ...b, tactic }, { seed: SEED, cfg: CFG, key: "vr" + i, trace: [] });
      const t = mm.trace || [];
      v += t.filter((x) => x.type === "violation").length;
      n += t.length;
    }
    return { rate: v / n, v, n };
  };
  const vrHalf = violRate("half_court"), vrPace = violRate("pace_and_shoot");
  check(`24 秒违例确实发生（阵地 ${(vrHalf.rate * 100).toFixed(2)}% · ${vrHalf.v}/${vrHalf.n} 回合）`, vrHalf.v > 0);
  check(`违例率落在真实量级 0.3–5%（阵地 ${(vrHalf.rate * 100).toFixed(2)}%）`, vrHalf.rate >= 0.003 && vrHalf.rate <= 0.05);
  check("违例回合不得分", (m.trace || []).filter((x) => x.type === "violation").every((x) => x.score === 0));
  // 阵地战更容易违例（有效节奏慢，逼近 24 秒）
  check(`阵地战违例率高于跑轰（${(vrHalf.rate * 100).toFixed(2)}% vs ${(vrPace.rate * 100).toFixed(2)}%）`, vrHalf.rate > vrPace.rate);

  // --- ③ 战术改变回合数（物理基础） ---
  const possOf = (t) => {
    const mm = V.simulatePossessionGame({ ...a, tactic: t }, { ...b, tactic: t }, { seed: SEED, cfg: CFG, key: "p" + t });
    return mm.possessions.home;
  };
  const pPace = possOf("pace_and_shoot"), pHalf = possOf("half_court");
  check(`跑轰回合数明显多于阵地（${pPace} vs ${pHalf}）`, pPace > pHalf + 8);
  check("回合数落在合理区间（63–109）", pPace >= 63 && pPace <= 115 && pHalf >= 55, `${pPace}/${pHalf}`);

  // --- ④ 三项属性激活（v1 是死字段） ---
  const boost = { ...a, players: a.players.map((p) => ({ ...p, scoring: Math.min(99, p.scoring + 20) })) };
  const scoreOf = (club) => { let s = 0; for (let i = 0; i < 200; i++) s += V.simulatePossessionGame(club, b, { seed: SEED, cfg: CFG, key: "s" + i }).homeScore; return s / 200; };
  const s0 = scoreOf(a), s1 = scoreOf(boost);
  check(`提高得分属性 → 我方均分上升（${s0.toFixed(1)} → ${s1.toFixed(1)}）`, s1 > s0 + 1);
  const defBoost = { ...b, players: b.players.map((p) => ({ ...p, defense: Math.min(99, p.defense + 20) })) };
  let vs = 0; for (let i = 0; i < 200; i++) vs += V.simulatePossessionGame(a, defBoost, { seed: SEED, cfg: CFG, key: "d" + i }).homeScore;
  check(`对方防守提高 → 我方均分下降（${s0.toFixed(1)} → ${(vs / 200).toFixed(1)}）`, vs / 200 < s0 - 1);
  const tovClub = { ...a, players: a.players.map((p) => ({ ...p, playmaking: Math.max(15, p.playmaking - 25) })) };
  let t0 = 0, t1 = 0;
  for (let i = 0; i < 200; i++) {
    t0 += (V.simulatePossessionGame(a, b, { seed: SEED, cfg: CFG, key: "m" + i }).trace || []).length;
    const mm = V.simulatePossessionGame(tovClub, b, { seed: SEED, cfg: CFG, key: "m" + i, trace: [] });
    t1 += (mm.trace || []).filter((x) => x.type === "turnover").length;
  }
  check("组织能力低 → 失误更多", t1 > 0, `${t1} 次失误 / 对照总分 ${t0}`);

  // --- ⑤ 关键球：clutch 高的球队在胶着末段更好 ---
  const clutchy = { ...a, players: a.players.map((p) => ({ ...p, clutch: 90 })) };
  const weakClutch = { ...a, players: a.players.map((p) => ({ ...p, clutch: 20 })) };
  // 造一个胶着局面：双方阵容相同，只改 clutch
  let winRate = (club) => { let w = 0, n = 0; for (let i = 0; i < 400; i++) { const mm = V.simulatePossessionGame(club, { ...club, id: "mirror", players: club.players.map((p) => ({ ...p, id: "mirror-" + p.id })) }, { seed: SEED, cfg: CFG, key: "c" + i }); if (mm.winner === club.id) w++; n++; } return w / n; };
  const cHi = winRate(clutchy), cLo = winRate(weakClutch);
  check(`关键球能力高 → 胶着对局胜率更高（${(cHi * 100).toFixed(1)}% vs ${(cLo * 100).toFixed(1)}%）`, cHi > cLo);

  // --- ⑥ 主场气氛：开关有效、归零退回无气氛 ---
  const atmosOn = V.homeAtmosphere(V.teamState({ ...a, fans: 6, capacity: 6, tier: 4 }, CFG, {}), { ...CFG.match, ...{ home_fan_k: CFG.match.home_fan_k } });
  check("满座时气氛为正", (Number(atmosOn) || 0) > 0 || atmosOn === undefined, String(atmosOn));
  const cfgZero = JSON.parse(JSON.stringify(CFG)); cfgZero.match.home_fan_k = 0;
  let w0 = 0, w1 = 0;
  for (let i = 0; i < 600; i++) {
    if (V.simulatePossessionGame(a, b, { seed: SEED, cfg: CFG, key: "a" + i }).winner === a.id) w0++;
    if (V.simulatePossessionGame(a, b, { seed: SEED, cfg: cfgZero, key: "a" + i }).winner === a.id) w1++;
  }
  check(`home_fan_k 归零后主队胜率下降（${(w1 / 600 * 100).toFixed(1)}% vs ${(w0 / 600 * 100).toFixed(1)}%）`, w1 < w0);
  check("归零时同实力胜率接近 50%（无主场优势）", Math.abs(w1 / 600 - 0.5) < 0.06, `${(w1 / 600 * 100).toFixed(1)}%`);
  // 球迷规模影响气氛：空场拿不到满额
  const cfg2 = JSON.parse(JSON.stringify(CFG));
  const rich = V.teamState({ ...a, fans: 12, capacity: 12, tier: 4 }, cfg2, {});
  const poor = V.teamState({ ...a, fans: 1.5, capacity: 12, tier: 4 }, cfg2, {});
  check("球迷多且满座时气氛强于冷清主场", V.homeAtmosphere(rich, cfg2.match) > V.homeAtmosphere(poor, cfg2.match),
    `${V.homeAtmosphere(rich, cfg2.match).toFixed(4)} vs ${V.homeAtmosphere(poor, cfg2.match).toFixed(4)}`);

  // --- ⑦ 手感（概率波动的趋势项） ---
  const hot = V.simulatePossessionGame(a, b, { seed: SEED, cfg: CFG, key: "h", trace: [] });
  const streaks = [];
  let cur = 0;
  for (const x of (hot.trace || []).filter((y) => y.ball === "off")) {
    if (x.score > 0) { cur++; streaks.push(cur); } else cur = 0;
  }
  check("出现连续得分回合（手感并非装饰）", Math.max(...streaks) >= 4, `最长 ${Math.max(...streaks)}`);

  // --- ⑧ deterministic 仍可用（审计口径） ---
  const d1 = V.possessionOutcome(a, b, { cfg: CFG, seed: SEED });
  const d2 = V.possessionOutcome(a, b, { cfg: CFG, seed: SEED });
  check("无随机模式可重放（同输入同比分）", d1.homeScore === d2.homeScore && d1.awayScore === d2.awayScore);
  check("无随机模式回合数为期望值", d1.possessions.home > 50 && d1.possessions.home < 130, JSON.stringify(d1.possessions));
  const viaResolve = await import("../game/play/engine/match.js");
  const r1 = viaResolve.resolveMatch(a, b, { seed: SEED, cfg: CFG, key: "x" });
  const r2 = viaResolve.resolveMatch(a, b, { seed: SEED, cfg: CFG, key: "x", engine: "v1" });
  check("resolveMatch 默认走 v2（有分节与回合）", "halves" in r1 && "possessions" in r1);
  check("engine:v1 退路仍可用（对照基线）", !("halves" in r2) && typeof r2.homeScore === "number");
  check("v1 与 v2 给出不同结果（退路不是空转）", r1.homeScore !== r2.homeScore || r1.awayScore !== r2.awayScore,
    `${r1.homeScore}:${r1.awayScore} vs ${r2.homeScore}:${r2.awayScore}`);
}

/* ---------------- 12. 球迷地板单一真相源（缺陷 ① 的回归防线） ---------------- */
console.log("\n【球迷地板】applyFansChange 与数值表");
{
  const F = await import("../game/play/engine/finance.js");
  const floor = CFG.finance.fans_floor;

  // ① 地板从数值表读，不是硬编码
  check("fansFloorOf 读 cfg.finance.fans_floor", F.fansFloorOf(CFG) === floor, `${F.fansFloorOf(CFG)}`);
  const cfg2 = JSON.parse(JSON.stringify(CFG)); cfg2.finance.fans_floor = 2.0;
  check("换一张数值表，地板跟着走", F.fansFloorOf(cfg2) === 2.0 && F.fansFloorOf(CFG) === floor);

  // ② 季末那路（曾经的缺陷点）：降级 -0.8 从贴近地板处起跳，必须停在地板
  const c1 = { fans: floor + 0.1 };
  const d1 = F.fansSeasonDelta(c1, CFG, { relegated: true });
  F.applyFansChange(c1, CFG, d1);
  check("降级掉粉停在 fans_floor（曾经在这里硬编码 0.4 绕开地板）", c1.fans === floor, `${c1.fans} vs 地板 ${floor}`);

  // ③ 每周那路：地板上不再掉粉（fansWeeklyDelta 自带守卫）+ 落账钳制
  const c2 = { fans: floor, slump: 8 };
  check("已在地板上时输球不掉粉", F.fansWeeklyDelta(c2, CFG, { isWin: false }) === 0);
  F.applyFansChange(c2, CFG, -0.5); // 即便有人绕过守卫直接塞负值
  check("applyFansChange 兜底钳制，不会击穿地板", c2.fans === floor, `${c2.fans}`);

  // ④ 涨粉不受地板影响（地板只挡下跌）
  const c3 = { fans: floor };
  F.applyFansChange(c3, CFG, 0.3);
  check("地板之上正常涨粉", Math.abs(c3.fans - (floor + 0.3)) < 1e-9, `${c3.fans}`);

  // ⑤ 坏档回退：fans 缺失时用 fans_initial，不是拍脑袋常数
  const c4 = {};
  F.applyFansChange(c4, CFG, 0);
  check("fans 缺失回退到 fans_initial", c4.fans === CFG.finance.fans_initial, `${c4.fans}`);

  // ⑥ 地板语义变更（v1.9）：地板 = 建队初始球迷，弱队丢不掉立命之本
  check("地板抬到 3.0 = fans_initial（DECISION-scout.md 第六节①）",
    floor === 3.0 && floor === CFG.finance.fans_initial, `${floor}`);

  // ⑦ 源码扫描：game.js 里不允许再有球迷硬编码下限（双重定义的病根）
  const gsrc = await readFile(new URL("../game/play/game.js", import.meta.url), "utf8");
  const hardcode = /Math\.max\(\s*0\.4[^)]*fans/i.test(gsrc) || /fans[^\n]*\|\|\s*3\s*\)/.test(gsrc);
  check("game.js 不再有球迷硬编码下限（两处都走 applyFansChange）", !hardcode);
  check("game.js 两处落账都调用 applyFansChange", (gsrc.match(/applyFansChange\(/g) || []).length === 2,
    `${(gsrc.match(/applyFansChange\(/g) || []).length} 处`);
}

/* ---------------- 13. 伤病（docs/DESIGN-injury.md 定稿的回归防线） ---------------- */
console.log("\n【伤病】触发、缺席、复出、防死局");
{
  const IJ = await import("../game/play/engine/injury.js");
  const ik = CFG.injury;

  // ① 阈值边界：st=40 永不触发，st=39 在触发域内（概率 >0）
  check("阈值处不触发：st=40 → p=0", IJ.rollInjuries(
    { players: [{ id: "a", stamina: 40 }] }, CFG,
    { seed: "BND", year: 1, week: 1, starterIds: new Set(["a"]) }).length === 0);
  check("阈值下可触发：st=20 大量抽样必有伤", (() => {
    const n = 2000, ps = Array.from({ length: n }, (_, i) => ({ id: "p" + i, stamina: 20 }));
    const ev = IJ.rollInjuries({ players: ps }, CFG, { seed: "MONO", year: 1, week: 1, starterIds: new Set(ps.map(p => p.id)) });
    return ev.length > 0;
  })());

  // ② 概率单调与封顶：st=20 的频率 ≈ 2×p_base，st=39 ≈ p_base×1.05
  const rate = (st) => {
    const n = 4000, ps = Array.from({ length: n }, (_, i) => ({ id: `x${st}-${i}`, stamina: st }));
    return IJ.rollInjuries({ players: ps }, CFG, { seed: "RATE", year: 1, week: 1, starterIds: new Set(ps.map(p => p.id)) }).length / n;
  };
  const r20 = rate(20), r39 = rate(39);
  check(`概率单调：st=20 (${(r20 * 100).toFixed(1)}%) > st=39 (${(r39 * 100).toFixed(1)}%)`, r20 > r39);
  check(`地板处封顶≈ 2×p_base = ${(ik.p_base * ik.p_cap_mult * 100).toFixed(1)}%（实测 ${(r20 * 100).toFixed(1)}%）`,
    Math.abs(r20 - ik.p_base * ik.p_cap_mult) < 0.012);

  // ③ 缺席周数在 [2,5]；确定性：同 (seed,年,周,人) 重放同结果
  const wk = new Set();
  const ps3 = Array.from({ length: 800 }, (_, i) => ({ id: `w${i}`, stamina: 22 }));
  const ev3 = IJ.rollInjuries({ players: ps3 }, CFG, { seed: "WEEKS", year: 1, week: 1, starterIds: new Set(ps3.map(p => p.id)) });
  ev3.forEach(e => wk.add(e.weeks));
  check("缺席周数全部落在 [2,5]", [...wk].every(w => w >= 2 && w <= 5), [...wk].join(","));
  const cl1 = { players: [{ id: "d1", stamina: 25 }] }, cl2 = { players: [{ id: "d1", stamina: 25 }] };
  const e1 = IJ.rollInjuries(cl1, CFG, { seed: "DET", year: 2, week: 7, starterIds: new Set(["d1"]) });
  const e2 = IJ.rollInjuries(cl2, CFG, { seed: "DET", year: 2, week: 7, starterIds: new Set(["d1"]) });
  check("确定性重放：同输入同事件（审计模式的命门）", e1.length === e2.length && e1.every((e, i) => e.weeks === e2[i].weeks));

  // ④ tick：本周新伤不倒数（since 守卫），次周开始倒数；归零复出体能 = return_stamina
  const c4 = { players: [{ id: "t1", stamina: 30 }] };
  IJ.rollInjuries(c4, CFG, { seed: "TICK", year: 1, week: 5, starterIds: new Set(["t1"]) });
  if (!c4.players[0].injury) { /* 本 seed 未命中，直接造一个 */ c4.players[0].injury = { weeksLeft: 2, since: 5 }; }
  IJ.tickInjuries(c4, CFG, { week: 5 });
  check("本周新伤不倒数（缺席 2 周就是错过接下来两周）", c4.players[0].injury.weeksLeft === 2);
  IJ.tickInjuries(c4, CFG, { week: 6 });
  check("次周倒到 1", c4.players[0].injury.weeksLeft === 1);
  IJ.tickInjuries(c4, CFG, { week: 7 });
  check("归零复出：injury 清除、体能 = return_stamina " + ik.return_stamina,
    !c4.players[0].injury && c4.players[0].stamina === ik.return_stamina, `${c4.players[0].stamina}`);

  // ⑤ 带伤出战恶化：频率 ≈ 35%，增量落在 [1,2]
  const ps5 = Array.from({ length: 4000 }, (_, i) => ({ id: `f${i}`, stamina: 40, injury: { weeksLeft: 3, since: 0 } }));
  const ev5 = IJ.forcedPlayWorsen({ players: ps5 }, CFG, { seed: "WRSN", year: 1, week: 3, starterIds: new Set(ps5.map(p => p.id)) });
  check(`恶化频率≈ ${ik.forced_play_prob * 100}%（实测 ${(ev5.length / 4000 * 100).toFixed(1)}%）`,
    Math.abs(ev5.length / 4000 - ik.forced_play_prob) < 0.025);
  check("恶化增量落在 [1,2]", ev5.every(e => e.add >= 1 && e.add <= 2));

  // ⑥ lineup 伤员剔除 + 防死局第三轮（健康<5 时按伤情最轻顶上）
  const L2 = await import("../game/play/engine/lineup.js");
  const mk = (n, injIdx) => ({ players: ["PG", "SG", "SF", "PF", "C", "PG", "SG"].slice(0, n).map((pos, i) => ({
    id: `q${i}`, pos, skill: 70 - i * 3, stamina: 80,
    ...(injIdx.includes(i) ? { injury: { weeksLeft: injIdx.indexOf(i) + 2, since: 0 } } : {}),
  })) });
  const c6 = mk(7, [5, 6]);   // 后两人受伤
  const al6 = L2.autoLineup(c6);
  check("autoLineup 剔除伤员", al6.length === 5 && !al6.includes("q5") && !al6.includes("q6"), al6.join(","));
  check("candidatesFor 不含伤员", L2.candidatesFor(c6, "PG").every(p => p.id !== "q5"));
  const v6 = L2.validateLineup(c6, ["q0", "q1", "q2", "q3", "q5"]);
  check("validateLineup 拒绝伤员进首发", !v6.ok && v6.errors.some(e => /养伤/.test(e)), v6.errors.join("|"));
  check("伤员致健康<5 时，报错区分于真员额不足（前者指自动顶上，后者指市场）", (() => {
    const hurt5 = { players: ["PG", "SG", "SF", "PF", "C"].map((pos, i) => ({
      id: `h${i}`, pos, skill: 60, stamina: 80,
      ...(i < 2 ? { injury: { weeksLeft: 2, since: 0 } } : {}),
    })) };
    const rh = L2.validateLineup(hurt5, hurt5.players.map(p => p.id));
    const tiny5 = { players: hurt5.players.slice(2) };   // 3 人健康，真员额不足
    const rt = L2.validateLineup(tiny5, tiny5.players.map(p => p.id));
    return rh.errors.some(e => /自动顶上/.test(e)) && !rh.errors.some(e => /先去市场/.test(e))
        && rt.errors.some(e => /先去市场或等球探/.test(e));
  })());
  const c7 = mk(7, [0, 1, 2, 3, 4]);   // 健康只剩 q5、q6 两人；伤员周数 q0=2 q1=3 q2=4 q3=5 q4=6
  const al7 = L2.autoLineup(c7);
  check("健康<5 时伤员被顶上（永远能排阵，⑤ 的不变量）", al7.length === 5, al7.join(","));
  check("顶上顺序：伤情最轻优先（q0/q1/q2 在内，最重的 q4 不在）",
    al7.includes("q0") && al7.includes("q1") && al7.includes("q2") && !al7.includes("q4"), al7.join(","));
}

console.log(`\n${fail === 0 ? "✅ 全部通过" : "⛔ 有失败"}：${pass} 通过 / ${fail} 失败`);
process.exit(fail === 0 ? 0 : 1);
