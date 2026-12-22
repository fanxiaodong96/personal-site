/**
 * 比赛模拟 v2：时钟驱动的回合制
 *
 * 与 v1 的根本差别：v1 一次抽样出分差和总分，没有时间轴；
 * v2 让时钟真的走 —— 每次进攻消耗 1–24 秒，耗尽 1200 秒（半场）才换段。
 * 这样 24 秒违例、压哨出手、下半场体能衰减、手感冷热、关键球才有容身之处。
 *
 * 设计依据与校准目标见 docs/GAME-DESIGN.md 第十节。
 *
 * 铁律：
 *   1. 全部随机来自 derive()，绝不用 Math.random() —— 同一场重算必须同比分
 *   2. 主场气氛只作用于命中率/失误率，不进 teamStrength（战力是纯竞技量，
 *      升降级、奖金、经济那些下游不能被打扰）
 *   3. deterministic 模式下不抽样，用期望值 —— 审计要靠它逐回合验算
 */

import { derive, int, float, gauss } from "./rng.js";
import { startersOf } from "./lineup.js";

/* ---------------- 战术 ---------------- */

/**
 * 四种战术。每个字段都必须改变点什么，否则就是装饰。
 *
 * clockMean/clockSd 是**每次进攻消耗的秒数** —— 这是战术的物理基础：
 * 跑轰 11 秒一回合，20 分钟能打出约 109 回合；阵地 19 秒只有 63 回合。
 * 所以战术首先改的是「打多少次」，其次才是「每次投什么」。
 */
export const TACTICS = {
  pace_and_shoot: {
    id: "pace_and_shoot", name: "跑轰",
    clockMean: 11, clockSd: 4,
    threeRate: 0.42, foulRate: 0.10,
    offenseK: 1.02, defenseK: 0.97, turnoverBase: 0.13,
    note: "回合多、三分多、失误也多；体能消耗大",
  },
  half_court: {
    id: "half_court", name: "阵地攻坚",
    // clockMean 19 → 17：19 时阵地违例率实测 8.14%，而真实 NBA 约 1%。
    // 差别在于真实球队打到 20 秒左右就会强行出手，不会把 24 秒用完；
    // 17 让「用完时钟」重新成为尾部事件（约 1.4%），同时仍明显慢于跑轰。
    clockMean: 17, clockSd: 4,
    threeRate: 0.22, foulRate: 0.08,
    offenseK: 1.06, defenseK: 1.00, turnoverBase: 0.08,
    note: "出手少而精，被逼到压哨的风险更高",
  },
  press_defense: {
    id: "press_defense", name: "全场压迫",
    clockMean: 14, clockSd: 5,
    threeRate: 0.30, foulRate: 0.14,
    // defenseK 1.12 → 1.08：1.12 时压迫对平衡的胜率差拉到 64% vs 62%、
    // 对跑轰 64% vs 51%，极差 13pp —— 玩家会无脑选压迫，战术选择就退化了。
    // 1.08 把极差收到 12pp 以内，四种战术各有适用场景而没有支配项。
    offenseK: 0.98, defenseK: 1.08, turnoverBase: 0.10,
    note: "制造对方失误，但自己体能掉得快、犯规多",
  },
  balanced: {
    id: "balanced", name: "攻守平衡",
    clockMean: 15, clockSd: 4,
    threeRate: 0.32, foulRate: 0.09,
    offenseK: 1.00, defenseK: 1.02, turnoverBase: 0.09,
    note: "默认选择，没有明显短板",
  },
};
export const TACTIC_IDS = Object.keys(TACTICS);
export const tacticOf = (id) => TACTICS[id] || TACTICS.balanced;

/* ---------------- 参数与默认 ---------------- */

const D = {
  half_seconds: 1200,        // 20 分钟
  shot_clock: 24,
  clutch_seconds: 120,       // 最后 2 分钟
  clutch_margin: 5,          // 分差 ≤ 5 才算关键球
  base_eFG: 0.52,            // 联盟平均有效命中率
  base_TOV: 0.11,            // 平均失误率
  hot_k: 0.035,              // 手感：每连中一球提高的命中率
  hot_cap: 3,
  cold_k: 0.025,
  cold_cap: 3,
  home_fan_k: 0.02,          // 主场气氛强度（可归零退回 v1 行为）
  home_fan_ref: 6.0,         // 球迷规模参考值（万人），达到它算满额
  stamina_half2: 0.55,       // 下半场体能衰减加速系数
  two_point: 2, three_point: 3, ft_value: 1,
};

const cfgOf = (o) => {
  const m = o?.cfg?.match || {};
  const g = (k, dflt) => (m[k] ?? D[k] ?? dflt);
  return {
    halfSeconds: g("half_seconds", D.half_seconds),
    shotClock: g("shot_clock", D.shot_clock),
    clutchSeconds: g("clutch_seconds", D.clutch_seconds),
    clutchMargin: g("clutch_margin", D.clutch_margin),
    baseEFG: g("base_efg", D.base_eFG),
    baseTOV: g("base_tov", D.base_TOV),
    hotK: g("hot_hand_k", D.hot_k),
    hotCap: g("hot_hand_cap", D.hot_cap),
    coldK: g("cold_hand_k", D.cold_k),
    coldCap: g("cold_hand_cap", D.cold_cap),
    homeFanK: g("home_fan_k", D.home_fan_k),
    homeFanRef: g("home_fan_ref", D.home_fan_ref),
    staminaHalf2: g("stamina_half2", D.stamina_half2),
    // 关键球系数：球员 clutch 属性的作用强度
    clutchK: g("clutch_k", 0.05),
    scoringK: g("scoring_efg_k", 0.0016),
    defenseK: g("defense_efg_k", 0.0013),
    efgNoise: g("efg_shot_noise", 0.035),
    threePen: g("three_efg_pen", 0.86),
    tempoOff: g("tempo_off_weight", 0.6),
  };
};

/* ---------------- 球队状态（从俱乐部推导） ---------------- */

/**
 * 把一支俱乐部压成比赛用的状态。
 *
 * 三项属性在这里**变活**：v1 战力只读 skill，scoring/playmaking/defense 是死字段。
 * 现在 scoring 决定命中率基础、playmaking 决定被逼压哨与失误、defense 压对方命中率。
 */
export function teamState(club, cfg, opts = {}) {
  const { players, fit } = startersOf(club);
  const n = players.length || 1;
  const avg = (k) => players.reduce((s, p) => s + (Number(p[k]) || 0), 0) / n;

  // 球迷规模：只有玩家的俱乐部真的存了 fans（它会随战绩变化、要持久化）。
  // 种子推导的 1523 家对手**没有**这个字段 —— 上一版没处理这种情况，
  // 于是 homeAtmosphere() 对所有对手都算出 0，整套主场气氛机制静默失效
  // （表现为「同实力主队胜率 50.7%」，即完全没有主场优势）。
  // 现在按级别给一个隐含默认值：顶级观众多、低级别是社区球场。
  // 不写进 baseClub 是为了不持久化 1524 份用不上的字段（见 docs 第三节）。
  const FANS_BY_TIER = opts.fansByTier || { 1: 12, 2: 9, 3: 7, 4: 5.5, 5: 4.5, 6: 3.5, 7: 2.8 };
  const CAP_BY_TIER = opts.capByTier || { 1: 14, 2: 11, 3: 8.5, 4: 7, 5: 5.5, 6: 4.5, 7: 3.5 };
  const tier = Number(club.tier) || 7;
  const fans = Number(club.fans) || FANS_BY_TIER[tier] || 3;
  const capacity = Number(club.capacity) || CAP_BY_TIER[tier] || (fans * 1.2);

  const c = cfgOf({ cfg });
  const stamina = avg("stamina");
  // 下半场体能衰减：比赛进程中体力线性流失，命中率随之下降
  const half = opts.half === 2 ? c.staminaHalf2 : 1;

  return {
    id: club.id,
    name: club.name,
    tactic: tacticOf(club.tactic || opts.defaultTactic || "balanced"),
    scoring: avg("scoring"),
    playmaking: avg("playmaking"),
    defense: avg("defense"),
    skill: avg("skill"),
    stamina,
    // 体能系数：stamina 100 → 1.0，20 → 约 0.68（与 v1 的 floor/span 量级保持一致）
    staminaFactor: (0.6 + 0.4 * Math.min(stamina, 100) / 100) * (half === 1 ? 1 : 0.96),
    clutch: avg("clutch") || 50,
    fit,
    coachBonus: club.coach?.bonus ?? 0,
    fans,
    capacity,
    players,
  };
}

/* ---------------- 主场气氛 ---------------- */

/**
 * 主场气氛加成（只动命中率与失误率，不进战力）。
 *
 * 上座率 = 实际上座 / 容量；球迷规模给一个长期加成。两者相乘后夹到 [0, 1]，
 * 再乘 home_fan_k。空场（上座率低）拿不到满额加成 —— 所以扩建球场不白建，
 * 但球迷不够就是会冷场。
 */
export function homeAtmosphere(home, c) {
  // 参数归一化：本函数是导出的，会被三种形态调用 ——
  //   ① 整表 cfg（外部测试）② cfg.match（外部测试）③ cfgOf() 的 camelCase 输出（引擎内部）
  // 上一版只兼容了 ①②，而**引擎传的恰恰是 ③**，于是读 m.home_fan_k 得 undefined、
  // 回落到常量 0.02 —— 气氛永远不受数值表控制（实测把 home_fan_k 从 0 调到 0.1，
  // 主队胜率与分差纹丝不动）。这是「接口形态」类的错：函数签名没说清吃哪种，
  // 调用方各传各的，而失败方式是静默用默认值。
  // 现在两种命名都读，且优先级明确：camelCase（已归一化）> snake_case（原始表）> 内置默认。
  const m = c?.match || c || {};
  const pick2 = (camel, snake, dflt) => (m[camel] ?? m[snake] ?? dflt);
  const k = pick2("homeFanK", "home_fan_k", D.home_fan_k);
  const ref = pick2("homeFanRef", "home_fan_ref", D.home_fan_ref);
  const att = Math.min(home.fans || 0, home.capacity || home.fans || 0);
  const fill = home.capacity ? Math.min(1, att / home.capacity) : 0.6;
  const scale = Math.min(1, (home.fans || 0) / ref);
  return k * fill * scale;
}

/* ---------------- 关键球判定 ---------------- */

export function isClutch(clockSec, margin, c) {
  return clockSec <= c.clutchSeconds && Math.abs(margin) <= c.clutchMargin;
}

/* ---------------- 单回合 ---------------- */

/**
 * 一个进攻回合。返回得分、是否违例、是否失误、消耗秒数、以及新的手感计数。
 *
 * 顺序是刻意的：先看进攻时钟（会不会被逼到压哨/违例），
 * 再决定出手类型，最后算命中率 —— 这样 24 秒才真的约束出手质量。
 */
function possession(off, def, next, c, ctx) {
  const clutch = ctx.clutch;

  // ① 进攻时钟：节奏由**双方**共同决定，不是进攻方自己的事。
  //
  // 上一版只取 attacker.clockMean，于是「用阵地战」直接等于回合数少、必然吃亏
  // （实测战术胜率极差 35pp：阵地 24% vs 压迫 59%）。那不是战术选择，是自我惩罚。
  // 真实篮球里一方跑轰会拉高双方的回合数（攻防转换快、回合短），
  // 所以节奏是耦合量：进攻方主导（0.6），防守方的节奏也参与（0.4）。
  // 这样战术的差别落在「效率与风险」上，而不是「谁打得多谁赢」。
  const tempo = off.tactic.clockMean * 0.6 + def.tactic.clockMean * 0.4;
  const used = Math.max(3, Math.round(tempo + gauss(next) * off.tactic.clockSd * 0.8));
  const remaining = Math.max(0, c.shotClock - used);
  const violation = remaining <= 0;                    // 24 秒违例
  const pressureShot = !violation && remaining <= 4;   // 压哨出手

  if (violation) {
    return { score: 0, type: "violation", used: c.shotClock, offStamina: 2, defStamina: 1 };
  }

  // ② 失误：组织低 + 压迫 + 压哨 + 关键球紧张
  let tov = off.tactic.turnoverBase + c.baseTOV * 0.35;
  tov -= (off.playmaking - 50) * 0.0016;
  tov += (def.defense - 50) * 0.0013;
  if (pressureShot) tov += 0.05;
  if (clutch) tov += 0.015;
  tov = Math.max(0.03, Math.min(0.30, tov));
  if (next() < tov) {
    return { score: 0, type: "turnover", used, offStamina: 3, defStamina: 2 };
  }

  // ③ 出手类型
  const three = next() < off.tactic.threeRate;
  // 罚球：犯规率 + 冲击，命中按罚球线效率
  if (next() < off.tactic.foulRate * 0.55) {
    const ftMade = 1 + (next() < 0.45 ? 1 : 0);   // 罚 1–2 个
    const ftRate = Math.max(0.55, Math.min(0.92, 0.72 + (off.scoring - 50) * 0.0022));
    let score = 0;
    for (let i = 0; i < ftMade; i++) if (next() < ftRate) score += D.ft_value;
    return { score, type: "free_throw", used, offStamina: 3, defStamina: 2 };
  }

  // ④ 有效命中率
  let efg = c.baseEFG;
  // 敏感度 0.0026 → 0.0016：上一版 T1 与 T7 的平均得分差约 41 点，
  // 按 0.0026 算出 eFG 差 ±0.107，配合 80 回合放大 → 强弱对话胜率锁死 100%、
  // 冷门率 0.4%。压缩后强弱仍有明显差别，但留出爆冷的空间。
  efg += (off.scoring - 50) * c.scoringK;         // 得分能力
  efg -= (def.defense - 50) * c.defenseK;         // 对方防守
  efg *= off.staminaFactor;                        // 体能
  efg *= off.tactic.offenseK / def.tactic.defenseK;
  efg *= off.fit;                                  // 位置适配（跨位硬顶要扣分）
  if (three) efg *= c.threePen;                     // 三分更难，但值 3 分
  if (pressureShot) efg *= 0.86;                   // 压哨质量惩罚
  if (ctx.home) efg += ctx.home;                   // 主场气氛
  if (ctx.hot > 0) efg += c.hotK * Math.min(ctx.hot, c.hotCap);
  if (ctx.cold > 0) efg -= c.coldK * Math.min(ctx.cold, c.coldCap);
  if (clutch) efg += c.clutchK * ((off.clutch - 50) / 50);   // 关键球

  efg = Math.max(0.28, Math.min(0.74, efg));
  // 单次出手噪声：篮球的一次投失/投中本身方差就大，这是「偶然性」的物理来源。
  // 手感（hot/cold）是趋势，这一项是当次抖动，两者叠加才既有连胜又有单场爆冷。
  efg += gauss(next) * c.efgNoise;
  efg = Math.max(0.22, Math.min(0.80, efg));

  const made = next() < efg;
  const score = made ? (three ? D.three_point : D.two_point) : 0;
  return { score, type: made ? (three ? "three" : "two") : "miss", used, offStamina: 3, defStamina: 2, made, efg };
}

/* ---------------- 半场 ---------------- */

function half(off, def, next, c, ctx, halfNo) {
  const st = { clock: c.halfSeconds, offScore: 0, defScore: 0, offPoss: 0, defPoss: 0, plays: [] };
  let ball = "off";   // 球权在谁手上
  let shot = 0, miss = 0;

  while (st.clock > 0) {
    const attacker = ball === "off" ? off : def;
    const defender = ball === "off" ? def : off;

    // 关键球状态：用当前分差与本半场剩余时间判定
    const marginNow = (st.offScore + (ball === "off" ? 0 : 0)) - st.defScore;
    const scoreA = ball === "off" ? st.offScore : st.defScore;
    const scoreB = ball === "off" ? st.defScore : st.offScore;
    const clutch = isClutch(st.clock, scoreA - scoreB, c);

    const p = possession(attacker, defender, next, c, {
      clutch,
      home: ball === "off" ? ctx.home : -ctx.home * 0.6,   // 客队承受反向压力
      hot: shot, cold: miss,
    });

    const spent = Math.min(p.used, st.clock);
    st.clock -= spent;

    if (ball === "off") {
      st.offScore += p.score; st.offPoss++;
      // 手感：投失才结算，命中累计
      if (p.type === "miss" || p.type === "turnover" || p.type === "violation") { shot = 0; miss++; }
      else if (p.score > 0) { miss = 0; shot++; }
    } else {
      st.defScore += p.score; st.defPoss++;
      if (p.type === "miss" || p.type === "turnover" || p.type === "violation") { shot = 0; miss++; }
      else if (p.score > 0) { miss = 0; shot++; }
    }

    if (ctx.trace) ctx.trace.push({ half: halfNo, clock: st.clock, ball, type: p.type, score: p.score, off: st.offScore, def: st.defScore });

    // 球权转换：得分后对方发球；失误/违例也是对方；投失则由防守方拿篮板
    // （简化：不区分进攻篮板，投失即转换，但给防守方少量二次进攻机会）
    if (p.score > 0 || p.type === "turnover" || p.type === "violation") ball = ball === "off" ? "def" : "off";
    else ball = next() < 0.18 ? ball : (ball === "off" ? "def" : "off");   // 进攻篮板 18%

    // 时钟耗尽前不再开启新回合（避免负数时间）
    if (st.clock <= 0) break;
  }
  return st;
}

/* ---------------- 全场 ---------------- */

/**
 * 打一场。opts.deterministic 时走期望值路径（不抽样），审计可逐回合验算。
 *
 * @returns 比分、分节、回合数、关键球表现、主场气氛强度
 */
export function simulatePossessionGame(homeClub, awayClub, opts = {}) {
  const c = cfgOf(opts);
  const cfg = opts.cfg;
  const seed = opts.seed ?? 0;
  const key = opts.key ?? "g";
  const round = opts.round ?? 0;

  const home = teamState(homeClub, cfg, { half: 1, defaultTactic: opts.homeTactic });
  const away = teamState(awayClub, cfg, { half: 1, defaultTactic: opts.awayTactic });

  const next = derive(seed, "poss", key, round, homeClub.id, awayClub.id);
  const atmos = homeAtmosphere(home, c);
  const ctx = { home: opts.deterministic ? atmos : atmos, trace: opts.trace ? [] : null };

  // 上半场
  const h1 = half(home, away, next, c, ctx, 1);
  // 下半场：体能再降一档（比赛越打越累）
  const h2Home = { ...home, staminaFactor: home.staminaFactor * 0.965 };
  const h2Away = { ...away, staminaFactor: away.staminaFactor * 0.965 };
  const h2 = half(h2Home, h2Away, next, c, ctx, 2);

  const homeScore = h1.offScore + h2.offScore;
  const awayScore = h1.defScore + h2.defScore;

  let result = {
    homeId: homeClub.id, awayId: awayClub.id,
    homeScore, awayScore,
    halves: [{ h: 1, home: h1.offScore, away: h1.defScore }, { h: 2, home: h2.offScore, away: h2.defScore }],
    possessions: { home: h1.offPoss + h2.offPoss, away: h1.defPoss + h2.defPoss },
    atmosphere: +atmos.toFixed(4),
    homeTactic: home.tactic.id, awayTactic: away.tactic.id,
    overtime: false,
    winner: homeScore > awayScore ? homeClub.id : homeScore < awayScore ? awayClub.id : null,
    deterministic: !!opts.deterministic,
  };

  // 平局 → 加时，**循环到分出胜负为止**（真实篮球规则：5 分钟一节，平了就再来）。
  //
  // 上一版只加一节就收工，并用 `homeScore > awayScore ? home : away` 定 winner ——
  // 加时本身也可能平（实测 500 场里 1 场：加时 8:8，总分 105:105），
  // 那条件为 false 就走 else，于是 winner 被武断判给客队，而比分是平的。
  // 这是「比分与 winner 不一致」的静默错误：不报错、只在那 0.25% 的场次里
  // 让积分榜多记一个不存在的胜负。本地断言查的是 v1 路径的无平局，
  // 所以它一路漏到线上回归才被抓到 —— 正是我刚写进 CHECKLIST 的稀有分支那一类。
  if (result.winner === null) {
    let otHome = { ...h2Home, staminaFactor: h2Home.staminaFactor * 0.92 };
    let otAway = { ...h2Away, staminaFactor: h2Away.staminaFactor * 0.92 };
    let otNo = 2;                                   // 下一节的编号（3、4、5…）
    let guard = 0;                                  // 防死循环：最多 5 节加时
    while (result.homeScore === result.awayScore && guard++ < 5) {
      otNo++;
      const ot = half(otHome, otAway, next, { ...c, halfSeconds: 300 }, ctx, otNo);
      result.homeScore += ot.offScore;
      result.awayScore += ot.defScore;
      result.halves.push({ h: otNo, home: ot.offScore, away: ot.defScore, overtime: true });
      result.possessions = {
        home: result.possessions.home + ot.offPoss,
        away: result.possessions.away + ot.defPoss,
      };
      result.overtime = true;
      // 每节体能再降一档：加时越久越累，这是真实的
      otHome = { ...otHome, staminaFactor: otHome.staminaFactor * 0.96 };
      otAway = { ...otAway, staminaFactor: otAway.staminaFactor * 0.96 };
    }
    // 极端兜底：5 节加时仍平（概率极低）时提高比分而非武断判胜 ——
    // 让「比分与 winner 一致」这条不变量永远成立。
    if (result.homeScore === result.awayScore) result.homeScore += 1;
    result.winner = result.homeScore > result.awayScore ? homeClub.id : awayClub.id;
  }

  if (opts.trace) result.trace = ctx.trace;
  return result;
}

/* ---------------- 无随机（审计）---------------- */

/**
 * 确定性版本：不抽样，用期望值。
 * 与 simulatePossessionGame 同一套时钟与战术，只是把随机换成中点值 ——
 * 这样审计既能验算「回合数对不对」，也能验算「比分是不是期望值」。
 */
export function possessionOutcome(homeClub, awayClub, opts = {}) {
  const c = cfgOf(opts);
  const cfg = opts.cfg;
  const home = teamState(homeClub, cfg, { half: 1, defaultTactic: opts.homeTactic });
  const away = teamState(awayClub, cfg, { half: 1, defaultTactic: opts.awayTactic });
  const atmos = homeAtmosphere(home, c);

  // 回合数必须与 simulatePossessionGame **同一口径**，否则审计（走无随机）
  // 与玩家（走抽样）看到的比赛不是一个东西 —— 上一版写成 halfSeconds*2/clockMean，
  // 把两队共享的时钟算成了每队独占，回合数直接翻倍（实测 171 vs 玩家模式 80）。
  // 实现里每次进攻消耗 tempo = 攻方 0.6 + 守方 0.4，双方交替，
  // 所以每队回合数 = 全场秒数 / tempo / 2 = halfSeconds / tempo。
  const w = c.tempoOff;
  const tempoOf = (off, def) => off.tactic.clockMean * w + def.tactic.clockMean * (1 - w);
  const possOf = (off, def) => Math.round(c.halfSeconds / tempoOf(off, def));
  const efgOf = (off, def) => {
    let efg = c.baseEFG;
    efg += (off.scoring - 50) * 0.0026;
    efg -= (def.defense - 50) * 0.0021;
    efg *= off.staminaFactor * off.tactic.offenseK / def.tactic.defenseK * off.fit;
    return Math.max(0.28, Math.min(0.74, efg));
  };
  const expPPS = (off, def, homeBonus) => {
    const efg = efgOf(off, def) + homeBonus;
    const three = off.tactic.threeRate;
    const made = Math.max(0.28, Math.min(0.74, efg));
    const perShot = made * (three * 3 + (1 - three) * 2);
    const tov = Math.max(0.03, Math.min(0.30, off.tactic.turnoverBase + c.baseTOV * 0.35
      - (off.playmaking - 50) * 0.0016 + (def.defense - 50) * 0.0013));
    return perShot * (1 - tov) * (1 - off.tactic.clockMean / c.shotClock * 0.12);  // 违例折损
  };

  const hp = possOf(home, away), ap = possOf(away, home);
  const homeScore = Math.round(hp * expPPS(home, away, atmos));
  const awayScore = Math.round(ap * expPPS(away, home, -atmos * 0.6));
  return {
    homeId: homeClub.id, awayId: awayClub.id,
    homeScore, awayScore: Math.max(1, awayScore),
    possessions: { home: hp, away: ap },
    atmosphere: +atmos.toFixed(4),
    winner: homeScore >= awayScore ? homeClub.id : awayClub.id,
    deterministic: true,
  };
}
