/**
 * 比赛模拟
 *
 * 两条精度不同的路径：
 *   simulateMatch()  —— 逐场、有比分、给玩家联赛用（要能看过程）
 *   quickResult()    —— 只出胜负和期望分差、给其他 126 个联赛批量算积分
 *
 * 两者共用同一个实力模型，保证「玩家看到的」和「别处发生的」可比。
 */

import { derive, gauss } from "./rng.js";
import { teamStrength } from "./world.js";
import { simulatePossessionGame, possessionOutcome } from "./possession.js";

const DEFAULTS = {
  home_boost: 3.5,
  possession_base: 100,
  noise_sd: 9.0,
  margin_scale: 0.9,
};

/** 合并配置：数值表缺项时用内置默认，避免 NaN 悄悄流进比分。 */
function cfgOf(opts) {
  const m = opts?.cfg?.match || {};
  return {
    home_boost: m.home_boost ?? DEFAULTS.home_boost,
    possession_base: m.possession_base ?? DEFAULTS.possession_base,
    noise_sd: m.noise_sd ?? DEFAULTS.noise_sd,
    // 上一版这里错取了 strength_weight_skill（语义是战力权重，不是分差换算），
    // 导致改战力权重会静默改变比赛方差，两个调参杆被焊在一起。
    margin_scale: m.margin_scale ?? DEFAULTS.margin_scale,
  };
}

/**
 * 生成一场比分。
 *
 * 模型：期望分差 = 实力差 × 换算系数 + 主场优势，再叠一份噪声。
 * 噪声必须加在分差上 —— 上一版只给总分采样，分差完全由期望值决定，
 * 于是实力相当的球队永远由主场取胜，零冷门。篮球的好看就在弱队偶尔赢。
 *
 * 总分单独采样，与分差独立，才不会出现「强队必高分」这种失真。
 *
 * 随机流从 (seed, 赛事标识, 轮次, 主队, 客队) 派生 —— 同一场比赛在任何设备上
 * 重算都得到同一比分，这是种子化世界的要求。
 */
export function simulateMatch(home, away, opts = {}) {
  const c = cfgOf(opts);
  const seed = opts.seed ?? 0;
  const key = opts.key ?? "m";
  const round = opts.round ?? 0;

  const next = derive(seed, "match", key, round, home.id, away.id);

  const sh = teamStrength(home, opts);
  const sa = teamStrength(away, opts);

  const expMargin = (sh - sa) * c.margin_scale + c.home_boost;
  const margin = expMargin + gauss(next) * c.noise_sd;
  const total = c.possession_base * 2 + gauss(next) * 6;

  let hs = Math.round((total + margin) / 2);
  let as = Math.round((total - margin) / 2);

  // 夹到合理区间：篮球比分不该出现负数或 200+
  hs = Math.max(52, Math.min(165, hs));
  as = Math.max(52, Math.min(165, as));

  let ot = false;
  if (hs === as) {
    // 加时：再采一次，直到分出胜负（最多 3 次后强制 +2，防死循环）
    for (let i = 0; i < 3 && hs === as; i++) {
      const bump = Math.round(gauss(next) * 2.2);
      hs += bump > 0 ? bump : 1;
      as += bump > 0 ? 0 : -bump;
    }
    if (hs === as) hs = as + 2;
    ot = true;
  }

  return {
    homeId: home.id,
    awayId: away.id,
    homeScore: hs,
    awayScore: as,
    overtime: ot,
    winner: hs > as ? home.id : away.id,
    // 记录战力快照，方便日后调平衡时解释「为什么这个比分」
    strengths: { home: +sh.toFixed(1), away: +sa.toFixed(1) },
  };
}

/**
 * 快速结果：只判胜负，不算具体比分。
 * 胜率用实力差的 logistic 函数，比「比大小」更合理——强者偶尔输才有意思。
 */
export function quickResult(home, away, opts = {}) {
  const c = cfgOf(opts);
  const seed = opts.seed ?? 0;
  const key = opts.key ?? "q";
  const round = opts.round ?? 0;

  const next = derive(seed, "quick", key, round, home.id, away.id);
  const sh = teamStrength(home, opts);
  const sa = teamStrength(away, opts);

  // logistic：分差 0 → 胜率 50%，差 10 点 → 约 85%
  const z = ((sh - sa) * c.margin_scale + c.home_boost) / (c.noise_sd * 0.9);
  const pHome = 1 / (1 + Math.pow(10, -z));

  const homeWins = next() < pHome;
  // 给一个粗略分差用于净胜分统计（不追求真实比分）
  const margin = Math.max(1, Math.round(Math.abs(z) * 3.2 + 2 + next() * 6));

  return {
    homeId: home.id,
    awayId: away.id,
    homeScore: homeWins ? 100 + Math.round(margin / 2) : 100 - Math.ceil(margin / 2),
    awayScore: homeWins ? 100 - Math.ceil(margin / 2) : 100 + Math.round(margin / 2),
    winner: homeWins ? home.id : away.id,
    quick: true,
  };
}

/**
 * 赛后结算：体能消耗与训练成长。
 * 单独成函数，是为了让玩家联赛和其他联赛用同一套身体规律。
 */
export function applyAftermath(club, played, opts) {
  const p = opts?.cfg?.player_model || {};
  const costWin = p.stamina_match_cost_win ?? 12;
  const costLoss = p.stamina_match_cost_loss ?? 16;
  const won = played.winner === club.id;
  const cost = won ? costWin : costLoss;

  for (const pl of club.players) {
    pl.stamina = Math.max(p.min_stamina ?? 20, Math.min(100, pl.stamina - cost));
  }
}

/* ---------------- 无随机模式（审计与回归用） ---------------- */

/**
 * 实力直接决定结果，不消耗任何随机数。
 *
 * 与 simulateMatch 的差别只在**去掉噪声**：分差就是期望分差，
 * 所以强队必胜、同实力必胜主队。这让整季的账目可以逐周精确验算 ——
 * 有噪声时「本周该收多少」依赖比分，而比分依赖抽样。
 *
 * 平局处理：无噪声下同实力同体能会正好打平，直接 +1 判主队胜
 * （模拟模式走加时抽样，这里不需要，因为不产生随机）。
 */
export function outcomeOf(home, away, opts = {}) {
  const c = cfgOf(opts);
  const sh = teamStrength(home, opts);
  const sa = teamStrength(away, opts);
  const margin = (sh - sa) * c.margin_scale + c.home_boost;
  const total = c.possession_base * 2;

  let hs = Math.round((total + margin) / 2);
  let as = Math.round((total - margin) / 2);
  hs = Math.max(52, Math.min(165, hs));
  as = Math.max(52, Math.min(165, as));
  if (hs === as) hs = as + 1;

  return {
    homeId: home.id, awayId: away.id,
    homeScore: hs, awayScore: as,
    winner: hs > as ? home.id : away.id,
    overtime: false,
    deterministic: true,
    strengths: { home: +sh.toFixed(1), away: +sa.toFixed(1) },
  };
}

/** 无随机的快速判定：只判胜负，比分用期望值。给批量算积分用。 */
function quickOutcome(home, away, opts = {}) {
  const c = cfgOf(opts);
  const sh = teamStrength(home, opts);
  const sa = teamStrength(away, opts);
  const margin = (sh - sa) * c.margin_scale + c.home_boost;
  const homeWins = margin >= 0;
  const m = Math.max(1, Math.round(Math.abs(margin)));
  return {
    homeId: home.id, awayId: away.id,
    homeScore: homeWins ? 100 + Math.ceil(m / 2) : 100 - Math.round(m / 2),
    awayScore: homeWins ? 100 - Math.round(m / 2) : 100 + Math.ceil(m / 2),
    winner: homeWins ? home.id : away.id,
    quick: true,
    deterministic: true,
  };
}

/* ---------------- 唯一分发点 ---------------- */

/**
 * 按 opts 选模式。`opts.deterministic` 为真时走无随机路径，
 * 并可被 `opts.scores["homeId|awayId"] = [hs, as]` 逐场覆盖。
 *
 * 覆盖钩子存在的理由：审计要验「已知比分下的账目」，
 * 而 outcomeOf 的比分由实力推导，某些边界（加时、极端分差）需要手工指定。
 */
/**
 * v2 分发：默认走回合制（有时钟、有战术、有关键球）。
 *
 * 保留 v1 的 simulateMatch 作为 `engine: "v1"` 的退路 —— 不是舍不得删，
 * 而是校准对不上时需要一个可对照的基线（上一轮 form_noise 就是靠对照发现的）。
 * 审计用的 deterministic 两条都支持，验算口径不变。
 */
export function resolveMatch(home, away, opts = {}) {
  const forced = opts.scores && opts.scores[`${home.id}|${away.id}`];
  if (forced) {
    const [hs, as] = forced;
    return {
      homeId: home.id, awayId: away.id, homeScore: hs, awayScore: as,
      winner: hs > as ? home.id : away.id,
      overtime: false, forced: true, deterministic: true,
    };
  }
  if (opts.engine === "v1") return opts.deterministic ? outcomeOf(home, away, opts) : simulateMatch(home, away, opts);
  return opts.deterministic ? possessionOutcome(home, away, opts) : simulatePossessionGame(home, away, opts);
}

export function resolveQuick(home, away, opts = {}) {
  const forced = opts.scores && opts.scores[`${home.id}|${away.id}`];
  if (forced) {
    const [hs, as] = forced;
    return {
      homeId: home.id, awayId: away.id, homeScore: hs, awayScore: as,
      winner: hs > as ? home.id : away.id,
      quick: true, forced: true, deterministic: true,
    };
  }
  return opts.deterministic ? quickOutcome(home, away, opts) : quickResult(home, away, opts);
}
