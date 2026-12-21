/**
 * 合同与转会谈判
 *
 * 上一版签约是「一次性买断 + 永久周薪」，于是三件事不存在：
 *   1. 年限 —— 球员永远不会离开，阵容只增不减
 *   2. 谈判 —— 标多少付多少，没有「省一笔」或「错过人」的张力
 *   3. 长约/短约的取舍 —— 而这正是经营游戏的核心决策之一
 *
 * 现在的取舍结构：
 *   长约 → 转会费打折（对方愿意锁定人）+ 周薪溢价（球员要保障）
 *          风险：他长歪了、老了，你还得养几年
 *   短约 → 转会费贵 + 周薪低
 *          风险：刚练好就自由身走人，一分钱收不回
 *
 * 确定性铁律：谈判结果必须由 (seed, 球员, 出价, 第几轮) 派生。
 * 用 Math.random() 就意味着「读档重试能刷结果」，种子化世界的可信度会塌。
 */

import { derive } from "./rng.js";

/** 夹紧到区间。定义放在顶部：const 不提升，写在末尾就是「先调用后定义」的隐患。 */
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

export const DEFAULT_YEARS = 2;
export const YEARS_OPTIONS = [1, 2, 3, 4];

/* ---------------- 合同构造 ---------------- */

/**
 * 建一份合同。
 *
 * @param {object} base 球员/教练的基准周薪（由能力推导，不含年限因素）
 * @param {number} years 年限
 * @param {number} seasonYear 签于第几季
 * @param {object} cfg 数值表
 */
export function makeContract(baseWage, years, seasonYear, entity, cfg) {
  const k = cfg?.contract || {};
  const wagePrem = k.long_wage_premium ?? 0.08;
  const dealDisc = k.long_deal_discount ?? 0.12;

  const extra = Math.max(0, years - DEFAULT_YEARS);      // 相对「标准两年约」的偏移
  const short = Math.max(0, DEFAULT_YEARS - years);

  // 周薪：长约要保障，短约给折扣（球员接受短期换高薪率）
  const wageMul = 1 + wagePrem * extra - (k.short_wage_discount ?? 0.04) * short;
  // 转会费：长约让对方愿意放人（他们省了后续续约风险），短约要溢价
  const feeMul = 1 - dealDisc * extra + (k.short_fee_premium ?? 0.15) * short;

  const wage = Math.max(1, Math.round(baseWage * clamp(wageMul, 0.6, 1.6)));
  const feeMulClamped = clamp(feeMul, 0.45, 1.8);

  return {
    years,
    wage,
    baseWage,
    signedSeason: seasonYear,
    // 到期于「第 expiresSeason 季结束时」。years=1 且签于第 1 季 → 第 1 季末就走人。
    expiresSeason: seasonYear + years - 1,
    feeMul: feeMulClamped,
  };
}

/** 合同剩余整季数（含本季）；0 表示本季末到期 */
export function seasonsLeft(contract, currentYear) {
  if (!contract) return 0;
  return Math.max(0, contract.expiresSeason - currentYear + 1);
}

/**
 * 第 currentYear 季结束后此人是否不在队里。
 *
 * 用 <= 而不是 ===，是为了顺带清掉「已过期却没被移除」的遗留者
 * （存档被手改、或版本升级字段错位都可能出现）。用 === 的话他会变成
 * 既不领薪水（isActive 为 false）又继续打比赛的僵尸 —— 那比多留一季更难查。
 */
export function leavesAfterSeason(contract, currentYear) {
  return !!contract && contract.expiresSeason <= currentYear;
}

/** 恰好本季末到期（界面提示「他今年打完就走」用这个，别用上一个） */
export function expiresExactlyIn(contract, currentYear) {
  return !!contract && contract.expiresSeason === currentYear;
}

/**
 * 该球员本季是否还在队（用于 wageBill 与出场资格）。
 * 到期处理在赛季结算里做，但「季中」不能出现已走的人。
 */
export function isActive(contract, currentYear) {
  return !contract || contract.expiresSeason >= currentYear;
}

/* ---------------- 转会费与要价 ---------------- */

/**
 * 我方应付的转会费 = 基准价 × 年限系数。
 * 基准价由市场/球探给定（体现球员价值），年限系数体现合同长短的取舍。
 */
export function dealPrice(entity, contract) {
  const base = entity.price ?? 0;
  return Math.max(1, Math.round(base * (contract.feeMul ?? 1)));
}

/**
 * 对方要价。
 *
 * 自由球员与新秀的「要价」就是挂牌价；从别的俱乐部挖人时还要考虑
 * 对方剩余合同（合同越短，对方越急着变现，要价越低）。
 */
export function askingPrice(entity, cfg) {
  const base = entity.price ?? 0;
  // 剩余合同越短 → 对方越怕他免费走人 → 要价越低（降价求售）。
  // 上一版写成 1 - 0.08*(left-1)，方向恰好反了：剩余三年最便宜、剩一年不打折，
  // 等于把「急售折价」做成了「长约折价」。
  const urgency = entity.contractLeft != null
    ? clamp(1 + 0.08 * (entity.contractLeft - 1), 0.85, 1.35)
    : 1;
  return Math.max(1, Math.round(base * urgency));
}

/* ---------------- 谈判 ---------------- */

/**
 * 接受率曲线：出价/要价的比值 → 概率。
 *
 * 用分段表而不是连续函数，两个原因：
 *   1. 测试可以逐档断言单调性，不会因为浮点噪声飘过边界
 *   2. 界面上能直接告诉玩家「这个出价大约几成把握」，而不是一个黑箱
 *
 * 低于最低档直接拒（不消耗还价次数）—— 让明显离谱的出价立刻得到反馈，
 * 而不是让玩家以为「再试一次也许行」。
 */
export const ACCEPT_CURVE = [
  { minRatio: 1.0, p: 1.0 },
  { minRatio: 0.9, p: 0.85 },
  { minRatio: 0.8, p: 0.6 },
  { minRatio: 0.7, p: 0.35 },
  { minRatio: 0.6, p: 0.15 },
];

export function acceptProb(ratio, cfg) {
  const curve = cfg?.contract?.negotiation?.accept_curve || ACCEPT_CURVE;
  for (const step of curve) if (ratio >= step.minRatio) return step.p;
  return 0;
}

/**
 * 判定一轮报价。
 *
 * @param {number} attempt 第几轮（1 基）。参与随机派生，
 *   所以「同一出价再试一次」结果会不同 —— 但也因此必须记 attempt 数，
 *   否则玩家可以靠刷新刷出想要的结果。
 * @returns {{verdict:'accepted'|'rejected'|'hopeless', prob:number, counter:number|null, ratio:number}}
 *   hopeless = 低于最低档，不消耗还价次数（给玩家明确反馈）
 */
export function judgeOffer({ seed, entityId, offer, asking, attempt, years, seasonYear, week, cfg }) {
  const neg = cfg?.contract?.negotiation || {};
  const ratio = asking > 0 ? offer / asking : 1;
  const p = acceptProb(ratio, cfg);

  if (p === 0) {
    return { verdict: "hopeless", prob: 0, counter: null, ratio, attemptsUsed: 0 };
  }

  // 年限影响耐心：长约对对方更有利（他们锁定得更久），所以略微抬高接受率
  const yearsBonus = 1 + (neg.years_patience ?? 0.03) * Math.max(0, years - DEFAULT_YEARS);
  const effP = Math.min(1, p * yearsBonus);

  // 确定性派生：同一 (seed, 球员, 出价, 轮次, 周) 永远同一结果
  const next = derive(seed, "neg", entityId, offer, attempt, week, seasonYear);
  const roll = next();
  const accepted = roll < effP;

  // 还价：被拒时对方给一个新价。只在还有还价次数时给，否则等于关门。
  const maxAttempts = neg.max_attempts ?? 3;
  const left = maxAttempts - attempt;
  const counter = !accepted && left > 0
    ? Math.max(1, Math.round(asking * (neg.counter_ratio ?? 0.94)))
    : null;

  return {
    verdict: accepted ? "accepted" : "rejected",
    prob: +effP.toFixed(3),
    counter,
    ratio: +ratio.toFixed(3),
    attemptsUsed: 1,
    attemptsLeft: Math.max(0, left),
  };
}

/**
 * 谈判台账：记录每个球员已用几轮、是否被冷却。
 *
 * 为什么必须存而不是现算：不存的话玩家可以用「同一出价反复点」穷举出成功，
 * 谈判就变成了免费的抽奖。冷却到下周让「等一等」成为唯一出路。
 */
export function emptyLedger() {
  return { attempts: {}, cooldown: {} };
}

/**
 * 已用还价次数。
 *
 * 必须按「周」判定：上一版只记累计次数，于是和某个球员谈崩一次之后
 * 就永远不能再开口 —— 自由球员 id 每周变化所以没暴露这个洞，
 * 但语义是错的：「等两周再来谈」应该是可行策略。
 *
 * 顺带修掉存档膨胀：旧记录不再永久留存。
 */
export function attemptsUsed(ledger, entityId, currentWeek = null, resetAfterWeeks = 1) {
  const rec = (ledger?.attempts || {})[entityId];
  if (!rec) return 0;
  if (currentWeek != null && typeof rec.week === "number" && currentWeek > rec.week + resetAfterWeeks) return 0;
  return rec.used || 0;
}

export function isCoolingDown(ledger, entityId, week) {
  const until = (ledger?.cooldown || {})[entityId];
  return typeof until === "number" && week < until;
}

/** 记一轮报价；被拒则挂冷却。返回更新后的台账（不改动入参）。 */
export function recordAttempt(ledger, entityId, verdict, { maxAttempts = 3, cooldownWeeks = 1, week = 0 }) {
  const out = { attempts: { ...(ledger?.attempts || {}) }, cooldown: { ...(ledger?.cooldown || {}) } };
  if (verdict === "hopeless") return out;   // 离谱出价不消耗次数

  const cur = out.attempts[entityId] || { used: 0 };
  // 跨周重新计数：本周是第一轮就把 used 重置为 1，而不是累加
  const sameWeek = typeof cur.week === "number" && cur.week === week;
  out.attempts[entityId] = { used: (sameWeek ? cur.used : 0) + 1, lastVerdict: verdict, week };

  if (verdict === "rejected" && out.attempts[entityId].used >= maxAttempts) {
    out.cooldown[entityId] = week + cooldownWeeks;
  }
  return out;
}

/**
 * 周推进时清理台账：过期冷却 + 太久以前的还价记录。
 * 不清的话台账只增不减，玩到第十季会变成存档里的死重。
 */
export function tickLedger(ledger, week, resetAfterWeeks = 1) {
  const out = { attempts: {}, cooldown: {} };
  for (const [id, until] of Object.entries(ledger?.cooldown || {})) if (week < until) out.cooldown[id] = until;
  for (const [id, rec] of Object.entries(ledger?.attempts || {})) {
    if (typeof rec?.week === "number" && week - rec.week <= resetAfterWeeks) out.attempts[id] = rec;
  }
  return out;
}

/* ---------------- 卖出：我方要价 ---------------- */

/**
 * 我方挂牌价。合同剩余年限是资产也是负担：
 *   剩得久 → 我培养了他，对方要付更多（也意味着我放弃未来）
 *   本季末到期 → 不留人就是白送，所以折价求成交
 */
export function sellPrice(entity, contract, currentYear, cfg) {
  const base = (entity.skill || 0) * (entity.skill || 0) / (cfg?.contract?.sell_divisor ?? 42);
  const left = seasonsLeft(contract, currentYear);
  const mul = left <= 0 ? (cfg?.contract?.expiring_mul ?? 0.25) : 1 + 0.1 * (left - 1);
  return Math.max(1, Math.round(base * mul));
}
