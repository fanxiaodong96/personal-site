/**
 * 伤病系统：只玩家联赛（docs/DESIGN-injury.md v1 定稿 · 2026-09-26）
 *
 * 三根实测支柱（数字与语境见规格第一节）：
 *   1. 体能已是战绩最大杠杆（钉 90 → 12 胜 / 钉 50 → 6 胜 / 钉 30 → 4 胜，6 seed）
 *      但把主力用到地板没有任何跨周后果 —— 伤病就是那个后果。
 *   2. 首发赛后瞬时体能天然落在受伤区（死操队中位 20、83% 人次 <40；
 *      轮换队中位 45、34% 人次 <40）—— 阈值 40 不用新参数就造出 2.4× 暴露差。
 *   3. 深度缺回报是 ③⑤ 的共同病根 —— 伤员剔除让替补变成「保险」。
 *
 * 范围边界（用户 2026-09-26 选定）：只玩家联赛。126 个联赛走 v1 快模拟，
 * 没有在册球员状态，天然无伤病 —— ② 的两套模型问题不会被牵进来。
 *
 * 四条定稿参数：阈值 40 · 复出体能 55 · 养伤全薪 · 伤员可卖且价格不变。
 */

import { derive, weighted, int } from "./rng.js";

const D = {
  thr: 40,                    // 触发阈值（暴露率分界：死操 83% vs 轮换 34%）
  p_base: 0.035,              // 阈值处的基础概率
  p_cap_mult: 2.0,            // 地板处封顶（×p_base）
  p_depth_span: 20,           // 深度加成跨度：p = p_base × (1 + (thr−st)/span)
  weeks: [2, 3, 4, 5],        // 缺席周数
  weeks_weights: [30, 30, 25, 15],
  return_stamina: 55,         // 复出体能（丢比赛节奏，不是满血 100）
  forced_play_prob: 0.35,     // 带伤出战恶化概率（防死局规则 2.3）
  forced_play_extend: [1, 2], // 恶化增加的缺席周数
};

const K = (cfg) => ({ ...D, ...(cfg?.injury || {}) });

/** 是否在养伤（weeksLeft > 0 才算；0 是复出瞬间，已由 tick 清理） */
export function isInjured(pl) {
  return !!(pl && pl.injury && pl.injury.weeksLeft > 0);
}

/** 剩余缺席周数（非伤员返回 0） */
export function injuryWeeksLeft(pl) {
  return isInjured(pl) ? pl.injury.weeksLeft : 0;
}

/**
 * 赛后触发判定：只本场打过的、原本健康的首发。
 * 采样点是 applyFatigue 之后、recoverAll 之前 —— 赛后瞬时值是唯一诚实的风险窗口
 * （在恢复之后采样会得出「首发常年 84–100、阈值打不着人」的错结论，规格 1.2 的 ⚠️）。
 *
 * @returns {{player:object, weeks:number}[]} 本周新受伤事件
 */
export function rollInjuries(club, cfg, { seed, year, week, starterIds }) {
  const k = K(cfg);
  const events = [];
  for (const pl of club.players) {
    if (!starterIds.has(pl.id) || isInjured(pl)) continue;
    const st = Number(pl.stamina) || 0;
    if (st >= k.thr) continue;
    const p = Math.min(k.p_base * k.p_cap_mult, k.p_base * (1 + (k.thr - st) / k.p_depth_span));
    const nx = derive(seed, "injury", year, week, pl.id);
    if (nx() < p) {
      pl.injury = { weeksLeft: weighted(nx, k.weeks, k.weeks_weights), since: week };
      events.push({ player: pl, weeks: pl.injury.weeksLeft });
    }
  }
  return events;
}

/**
 * 带伤出战恶化：被顶进首发的伤员（健康 <5 的防死局路径），35% 概率 +1–2 周。
 * 这让「缩编到 5 人」在伤病季成为真正的赌博，而不是死锁。
 */
export function forcedPlayWorsen(club, cfg, { seed, year, week, starterIds }) {
  const k = K(cfg);
  const events = [];
  for (const pl of club.players) {
    if (!starterIds.has(pl.id) || !isInjured(pl)) continue;
    const nx = derive(seed, "injury-forced", year, week, pl.id);
    if (nx() < k.forced_play_prob) {
      const add = int(nx, k.forced_play_extend[0], k.forced_play_extend[1]);
      pl.injury.weeksLeft += add;
      events.push({ player: pl, add });
    }
  }
  return events;
}

/**
 * 周尾 tick：倒数（本周新伤的不倒，since 守卫）；归零 → 复出，体能设 return_stamina。
 * 放在 recoverAll 之后调用：养伤期间体能冻结，复出瞬间拿 55 而不是 55+14。
 */
export function tickInjuries(club, cfg, { week }) {
  const k = K(cfg);
  const events = [];
  for (const pl of club.players) {
    if (!isInjured(pl)) continue;
    if (pl.injury.since === week) continue;   // 本周新伤，下场周才开始倒数
    pl.injury.weeksLeft -= 1;
    if (pl.injury.weeksLeft <= 0) {
      pl.stamina = k.return_stamina;
      delete pl.injury;
      events.push({ player: pl });
    }
  }
  return events;
}
