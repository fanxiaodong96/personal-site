/**
 * 首发阵容与位置适配
 *
 * 上一版「自动取技能前 5」有三个问题，手动排阵要一并解决：
 *   1. 可能排出两个中锋、零控卫 —— 位置形同虚设
 *   2. 玩家无法让「体能高但技能略低」的球员首发，于是体能那条资源永远用不上
 *   3. 训练只涨自动前 5，玩家想练谁也不行
 *
 * 设计要点：
 *   - 阵容不足或位置冲突时不报错卡死，而是按「适配度」折减战力 ——
 *     惩罚是连续的，玩家能看到代价而不是被弹回去
 *   - 对手俱乐部没有 lineup 字段，一律走 autoLineup（在满足位置覆盖前提下取最强）
 *   - 一切选择必须确定性：排序带 id 兜底，否则重算会得到不同首发、存档作废
 */

import { isInjured, injuryWeeksLeft } from "./injury.js";

export const POSITIONS = ["PG", "SG", "SF", "PF", "C"];
export const STARTERS = 5;

/** 位置间的距离：0 = 本职，越大越别扭 */
export function posDistance(a, b) {
  const ia = POSITIONS.indexOf(a);
  const ib = POSITIONS.indexOf(b);
  if (ia < 0 || ib < 0) return 4;          // 未知位置按最远算
  return Math.abs(ia - ib);
}

/**
 * 适配度：该球员打这个位置的折扣。
 * 隔一位还能凑合（分卫顶小前），隔三位就是硬伤（控卫去打中锋）。
 */
export function fitOf(playerPos, slotPos) {
  const d = posDistance(playerPos, slotPos);
  return [1.0, 0.88, 0.75, 0.62, 0.55][d] ?? 0.55;
}

/** 稳定排序：技能降序，同技能按 id 字典序 —— 保证重算得到同一个结果 */
function bySkillDesc(a, b) {
  if (b.skill !== a.skill) return b.skill - a.skill;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * 自动排阵：先保证五个位置各由最合适的人占住，再把剩下的坑用最强者填满。
 *
 * 为什么不是「技能前 5」：那会排出两个中锋、零控卫，位置约束等于没有。
 * 这里优先覆盖位置，只有在某位置无人可用时才允许跨位顶替 ——
 * 于是「阵容深度」和「位置齐全」成为两种不同的资产。
 */
export function autoLineup(club) {
  // 伤员不进池子 —— 这是「深度有回报」的机制起点（docs/DESIGN-injury.md 1.3）：
  // 没有伤病时替补是纯成本，有伤病时替补是保险。
  const pool = club.players.filter((p) => !isInjured(p)).sort(bySkillDesc);
  const taken = new Set();
  const lineup = [];

  // 第一轮：每个位置找「能打这个位置的人里最强的、还没被选走的」
  for (const slot of POSITIONS) {
    const cand = pool.find((p) => !taken.has(p.id) && p.pos === slot);
    if (cand) { lineup.push(cand.id); taken.add(cand.id); }
  }

  // 第二轮：缺的位置用最强的剩余球员顶（会被 fitOf 扣分）
  for (const p of pool) {
    if (lineup.length >= STARTERS) break;
    if (taken.has(p.id)) continue;
    lineup.push(p.id);
    taken.add(p.id);
  }

  // 第三轮（防死局，规格 2.3）：健康球员不足 5 人时按伤情最轻顶上，
  // 保证「任何情况下赛季不卡死」—— ⑤ 裁决时确立的不变量。
  // 带伤出战的恶化在 game.js 里掷，不在这儿（lineup 是纯函数）。
  if (lineup.length < STARTERS) {
    const hurt = club.players
      .filter((p) => isInjured(p) && !taken.has(p.id))
      .sort((a, b) => injuryWeeksLeft(a) - injuryWeeksLeft(b) || b.skill - a.skill);
    for (const p of hurt) {
      if (lineup.length >= STARTERS) break;
      lineup.push(p.id); taken.add(p.id);
    }
  }

  return lineup;
}

/**
 * 把任意 lineup 收拾成合法形状：去重、剔除已不存在的球员、不足 5 人则补、超过 5 人则裁。
 *
 * 必要性：卖掉、退役、签新秀、跨季都会让存档里的 lineup 失效；
 * 而 lineup 失效不该让比赛算不出来 —— 那会让整个赛季卡住。
 */
export function normalizeLineup(club, ids) {
  const byId = new Map(club.players.map((p) => [p.id, p]));
  const valid = new Set(byId.keys());
  const seen = new Set();
  const out = [];
  for (const id of ids || []) {
    // 伤员从玩家提交的阵容里剔除（主动换人不能选伤员；被顶上来走 autoLineup 第三轮）
    if (valid.has(id) && !seen.has(id) && !isInjured(byId.get(id))) { out.push(id); seen.add(id); }
  }
  if (out.length < STARTERS) {
    for (const id of autoLineup(club)) {
      if (out.length >= STARTERS) break;
      if (!seen.has(id)) { out.push(id); seen.add(id); }
    }
  }
  return out.slice(0, STARTERS);
}

/**
 * 阵容适配度：0..1，乘在战力上。
 *
 * 按「位置槽」算而不是按「球员」算：第 i 个首发去打 POSITIONS[i]。
 * 这样玩家能直观看到「我的中锋位置空着，由分卫顶替，扣 12%」。
 */
export function lineupFit(club, ids) {
  const byId = new Map(club.players.map((p) => [p.id, p]));
  const lineup = normalizeLineup(club, ids);
  if (lineup.length === 0) return 0;

  let sum = 0;
  for (let i = 0; i < STARTERS; i++) {
    const p = byId.get(lineup[i]);
    if (!p) { sum += 0.4; continue; }        // 极端情况：这个人没了
    sum += fitOf(p.pos, POSITIONS[i]);
  }
  return sum / STARTERS;
}

/**
 * 取首发球员数组。
 *
 * @param {object} club  有 lineup 就用（玩家队），没有就 autoLineup（对手队）
 * @returns {{players:object[], ids:string[], fit:number}}
 */
export function startersOf(club) {
  const ids = normalizeLineup(club, club.lineup);
  const byId = new Map(club.players.map((p) => [p.id, p]));
  const players = ids.map((id) => byId.get(id)).filter(Boolean);
  return { players, ids, fit: lineupFit(club, ids) };
}

/**
 * 逐位置说明，给界面用：谁在打哪个位、是本职还是顶替。
 */
export function lineupReport(club, ids) {
  const byId = new Map(club.players.map((p) => [p.id, p]));
  const lineup = normalizeLineup(club, ids);
  return POSITIONS.map((slot, i) => {
    const p = byId.get(lineup[i]);
    if (!p) return { slot, playerId: null, name: "（空缺）", fit: 0.4, kind: "vacant" };
    const fit = fitOf(p.pos, slot);
    return {
      slot,
      playerId: p.id,
      name: p.name,
      from: p.pos,
      fit,
      kind: fit === 1 ? "native" : fit >= 0.88 ? "near" : "far",
    };
  });
}

/**
 * 校验玩家提交的阵容。
 * @returns {{ok:boolean, errors:string[]}}
 */
export function validateLineup(club, ids) {
  const errors = [];
  const byId = new Map(club.players.map((p) => [p.id, p]));
  const valid = new Set(byId.keys());
  const seen = new Set();
  for (const id of ids || []) {
    if (!valid.has(id)) { errors.push("阵容里有不属于本队的球员"); continue; }
    if (seen.has(id)) errors.push("同一名球员被放了两次");
    seen.add(id);
    const p = byId.get(id);
    if (isInjured(p)) errors.push(`${p.name} 正在养伤（缺 ${injuryWeeksLeft(p)} 周），不能进首发`);
  }
  const n = (ids || []).length;
  if (n !== STARTERS) errors.push(`首发必须正好 ${STARTERS} 人（当前 ${n} 人）`);
  if (club.players.length < STARTERS) {
    errors.push(`一线队不足 ${STARTERS} 人，先去市场或等球探`);   // 真员额不足：与伤病无关的死局，指路收购
  } else if (club.players.filter((p) => !isInjured(p)).length < STARTERS) {
    errors.push(`健康的一线队不足 ${STARTERS} 人 —— 伤员会被自动顶上（带伤出战可能恶化）`);
  }
  return { ok: errors.length === 0, errors };
}

/**
 * 某位置上可用的球员，按「适配度 → 技能」降序。给界面选人列表用。
 * 方向必须是适配度降序：上一版写成升序，界面会把最别扭的候选排在最前面。
 */
export function candidatesFor(club, slot) {
  return club.players
    .filter((p) => !isInjured(p))   // 伤员不进选人列表（UI 自然继承）
    .slice()
    .sort((a, b) => fitOf(b.pos, slot) - fitOf(a.pos, slot) || b.skill - a.skill)
    .map((p) => ({ ...p, fit: fitOf(p.pos, slot) }));
}
