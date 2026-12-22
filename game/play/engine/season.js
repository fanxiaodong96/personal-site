/**
 * 联赛：赛程、积分、排名、升降级、附加赛
 *
 * 规则实现严格对应 docs/GAME-DESIGN.md 第二节（用户 2026-12-20 澄清版）：
 *   每个上级联赛 U（tier N-1）对应两个次级联赛 A、B（tier N）
 *   1. A、B 的第 1 名 替代 U 的第 11、12 名 → 进入 tier N-1
 *   2. A 的第 2 名、B 的第 2 名、U 的第 10 名 中立场单循环：
 *      小组第一 → 留在 tier N-1；第二、三名 → 留在 tier N
 *   3. 各级自己的第 11、12 名降到下一级（第 7 级无下级，保级）
 *
 * 数据结构约定：本文件所有升降级函数都吃「扁平列表」
 *   flat = [{ tier, league, table }]
 * 不要传嵌套结构，那是上一版留下的坑（会静默算错）。
 */

import { resolveMatch, resolveQuick, applyAftermath } from "./match.js";
import { CLUBS_PER_LEAGUE, leaguesAt } from "./world.js";

export const WIN_POINTS = 2;
export const LOSS_POINTS = 1;

/* ---------------- 赛程 ---------------- */

/**
 * 单循环赛程（模运算轮转法）：n 队（偶数）→ n-1 轮，每轮 n/2 场。
 *
 * 0 号固定，其余 m=n-1 支在环上：第 r 轮让 0 号对 rest[r]，
 * 其余按 (r+i) 与 (r+m-i) 对称配对，i=1..m/2 取整。
 * 轮次全靠偏移量生成，不去变异数组 —— 上一版靠 shift 旋转又算偏移，
 * 两边叠加导致 rest[m] 越界拿到 undefined，多出 11 组幽灵配对。
 */
export function roundRobin(ids) {
  const n = ids.length;
  if (n % 2 !== 0) throw new Error(`roundRobin 需要偶数支队伍，实际 ${n}`);

  const rest = ids.slice(1);
  const m = rest.length;
  const rounds = [];

  for (let r = 0; r < m; r++) {
    const pairs = [[ids[0], rest[r]]];
    // rest 有 m=n-1（奇数）支，除去 rest[r] 后还剩 m-1 支，对称配 (m-1)/2 组。
    // 上一版写成 floor((m-1)/2)+1，多走一步会把 i=5 那组以交换序重复生成一次。
    for (let i = 1; i <= Math.floor((m - 1) / 2); i++) {
      const a = rest[(r + i) % m];
      const b = rest[(r + m - i) % m];
      if (a !== b) pairs.push([a, b]);
    }
    // 主客交替：偶数轮前者为主，奇数轮后者为主，避免某队连打主场
    rounds.push(pairs.map(([x, y], idx) => ((r + idx) % 2 === 0 ? { homeId: x, awayId: y } : { homeId: y, awayId: x })));
  }
  return rounds;
}

/** 双循环 = 单循环 + 主客互换。12 队 → 22 轮。 */
export function doubleRoundRobin(ids) {
  const first = roundRobin(ids);
  const second = first.map((round) => round.map((m) => ({ homeId: m.awayId, awayId: m.homeId })));
  return first.concat(second);
}

/* ---------------- 积分榜 ---------------- */

/**
 * 从已赛场次算积分表。
 *
 * 排名依据（依次）：积分 → 净胜分 → 相互战绩 → 总得分 → id 字典序
 * 最后的 id 兜底是必需的：没有它，同分同净胜分的两队顺序依赖排序算法稳定性，
 * 跨设备可能不同，附加赛名额就会漂。
 */
export function standings(results, clubIds) {
  const tab = new Map();
  for (const id of clubIds) tab.set(id, { id, played: 0, won: 0, lost: 0, pf: 0, pa: 0, pts: 0 });

  for (const m of results) {
    const h = tab.get(m.homeId);
    const a = tab.get(m.awayId);
    if (!h || !a) continue; // 附加赛结果会混进来，这里只统计本联赛的
    h.played++; a.played++;
    h.pf += m.homeScore; h.pa += m.awayScore;
    a.pf += m.awayScore; a.pa += m.homeScore;
    if (m.winner === m.homeId) { h.won++; h.pts += WIN_POINTS; a.lost++; a.pts += LOSS_POINTS; }
    else { a.won++; a.pts += WIN_POINTS; h.lost++; h.pts += LOSS_POINTS; }
  }

  const rows = [...tab.values()].map((r) => ({ ...r, net: r.pf - r.pa }));

  const h2h = (x, y) => {
    const between = results.filter((m) => (m.homeId === x && m.awayId === y) || (m.homeId === y && m.awayId === x));
    let sx = 0, sy = 0;
    for (const m of between) {
      const xIsHome = m.homeId === x;
      if (m.winner === x) { sx += xIsHome ? m.homeScore : m.awayScore; sy += xIsHome ? m.awayScore : m.homeScore; }
      else { sy += xIsHome ? m.awayScore : m.homeScore; sx += xIsHome ? m.homeScore : m.awayScore; }
    }
    return sx - sy;
  };

  rows.sort((p, q) => {
    if (q.pts !== p.pts) return q.pts - p.pts;
    if (q.net !== p.net) return q.net - p.net;
    const hh = h2h(p.id, q.id);
    if (hh !== 0) return -hh;
    if (q.pf !== p.pf) return q.pf - p.pf;
    return p.id < q.id ? -1 : 1;
  });

  return rows.map((r, i) => ({ ...r, rank: i + 1 }));
}

/* ---------------- 一个联赛的赛季 ---------------- */

/**
 * detailed=true 逐场模拟并返回比分（玩家所在联赛）；
 * false 走快速路径（其他 126 个联赛），只要积分不要过程。
 * 两边共用 teamStrength，保证玩家看到的和别处发生的可比。
 */
export function playLeagueSeason(clubs, opts = {}) {
  const { seed = 0, key = "s", round = 0, detailed = false, cfg } = opts;
  // 只透传影响结果模式的字段，不让 seed/key 被覆盖
  // engine 一起透传，否则 v1 退路在 126 个联赛里接不上
  const pass = { deterministic: opts.deterministic, scores: opts.scores, engine: opts.engine };
  const ids = clubs.map((c) => c.id);
  const byId = new Map(clubs.map((c) => [c.id, c]));
  const schedule = doubleRoundRobin(ids);

  const results = [];
  for (let r = 0; r < schedule.length; r++) {
    for (const fx of schedule[r]) {
      const home = byId.get(fx.homeId);
      const away = byId.get(fx.awayId);
      if (!home || !away) continue;
      // 把调用方的 opts 整体透传：deterministic / scores 若在这里漏掉，
      // 无随机模式就只影响玩家联赛、其余 126 个联赛仍走模拟，积分榜会混入抽样噪声。
      const m = detailed
        ? resolveMatch(home, away, { seed, cfg, key: `${key}-r${round}`, round: r, ...pass })
        : resolveQuick(home, away, { seed, cfg, key: `${key}-r${round}`, round: r, ...pass });
      results.push(m);
      if (detailed) { applyAftermath(home, m, opts); applyAftermath(away, m, opts); }
    }
  }

  return { results, table: standings(results, ids), schedule };
}

/* ---------------- 直接升降级 ---------------- */

/**
 * @param {Array<{tier:number,league:number,table:Array}>} flat
 * @returns {Array<{id:string, to:number|null, why:string}>} to=null 表示待附加赛改写
 */
export function directMoves(flat, cfg) {
  const TIERS = cfg?.league?.tiers ?? 7;
  const moves = [];
  for (const { tier, table } of flat) {
    const byRank = new Map(table.map((r) => [r.rank, r]));

    const champ = byRank.get(1);
    // 第 1 级冠军已经是顶点，原地保留（上一版给它的 to=null，
    // 而附加赛永远不会改写冠军，rebuildPyramid 就死在「目标级别未定」）
    if (champ) moves.push({ id: champ.id, to: tier > 1 ? tier - 1 : tier, why: tier > 1 ? "直接升级" : "联赛冠军（已是顶级）" });

    // 第 10 名交给附加赛决定。参赛的是 tier 1–6（作为 U 提供第 10 名），
    // 因为附加赛在第 N 级举行、吃的是 tier N-1 的第 10 名，而 N 最大到 7。
    // 第 7 级的第 10 名没有上级可争、也没有下级赛事，原地保留（走「留级」）。
    // 上一版条件写成 tier > 1，把方向搞反：既漏了 tier 1 的参赛队，
    // 又给 tier 7 的第 10 名标了永远不会被改写的 null。
    const tenth = byRank.get(10);
    if (tenth && tier < TIERS) moves.push({ id: tenth.id, to: null, why: "待附加赛" });

    for (const rk of [11, 12]) {
      const r = byRank.get(rk);
      if (!r) continue;
      if (tier >= TIERS) { moves.push({ id: r.id, to: tier, why: "底部保级" }); continue; }
      moves.push({ id: r.id, to: tier + 1, why: "直接降级" });
    }
  }
  return moves;
}

/* ---------------- 附加赛 ---------------- */

/**
 * tier N 的联赛按序号两两配对（0&1、2&3…），每组配 tier N-1 的第 g 个联赛。
 * 恒等式 L(N)/2 === L(N-1) 保证名额刚好用完，不会有多余的组或缺额的上级。
 *
 * @returns {Array<{tier:number,group:string,entries:Array,results:Array,ranking:string[],winners:string[],others:string[]}>}
 */
export function playoffGroups(flat, opts = {}) {
  const { seed = 0, cfg, clubById } = opts;
  const TIERS = cfg?.league?.tiers ?? 7;

  const byTier = new Map();
  for (const t of flat) {
    if (!byTier.has(t.tier)) byTier.set(t.tier, []);
    byTier.get(t.tier).push(t);
  }
  for (const arr of byTier.values()) arr.sort((a, b) => a.league - b.league);

  const groups = [];
  for (let tier = 2; tier <= TIERS; tier++) {
    const lower = byTier.get(tier);
    const upper = byTier.get(tier - 1);
    if (!lower || !upper) continue;

    for (let g = 0; g < Math.floor(lower.length / 2); g++) {
      const la = lower[g * 2], lb = lower[g * 2 + 1], ua = upper[g];
      if (!la || !lb || !ua) continue;

      const secondA = la.table.find((r) => r.rank === 2);
      const secondB = lb.table.find((r) => r.rank === 2);
      const tenthU = ua.table.find((r) => r.rank === 10);
      if (!secondA || !secondB || !tenthU) continue;

      const entries = [
        { id: secondA.id, tier, from: "second" },
        { id: secondB.id, tier, from: "second" },
        { id: tenthU.id, tier: tier - 1, from: "tenth" },
      ];
      const clubs = entries.map((e) => clubById.get(e.id)).filter(Boolean);
      if (clubs.length !== 3) continue;

      // 中立场：三队轮流当名义主队，谁也不占主场之利
      const fx = [[0, 1], [1, 2], [2, 0]];
      const results = fx.map(([i, j], idx) =>
        resolveMatch(clubs[i], clubs[j], { seed, cfg, key: `po-${tier}-${g}`, round: idx, deterministic: opts.deterministic, scores: opts.scores, engine: opts.engine })
      );
      const table = standings(results, clubs.map((c) => c.id));

      groups.push({
        tier,
        group: `T${tier} 附加赛 ${g + 1}`,
        entries,
        results,
        ranking: table.map((r) => r.id),
        winners: table[0] ? [table[0].id] : [],
        others: table.slice(1).map((r) => r.id),
      });
    }
  }
  return groups;
}

/* ---------------- 重组金字塔 ---------------- */

/**
 * 把一季的升降级结果落成下赛季的坐标表。
 * @returns {{next:Map<string,{tier,league,slot}>, moves:Map}}
 */
export function rebuildPyramid(flat, playoffResults, cfg) {
  const TIERS = cfg?.league?.tiers ?? 7;
  const moves = new Map();

  // 1) 直接升降级（to=null 的等待附加赛改写）
  for (const mv of directMoves(flat, cfg)) moves.set(mv.id, { tier: mv.to, why: mv.why });

  // 2) 附加赛改写：第一进 tier-1，其余两名进 tier
  //    A/B 的第 2 名输了原地不动，U 的第 10 名输了降一级，两者落点都是 tier N
  for (const g of playoffResults || []) {
    for (const id of g.winners) moves.set(id, { tier: Math.max(1, g.tier - 1), why: "附加赛晋级" });
    for (const id of g.others) moves.set(id, { tier: g.tier, why: "附加赛未晋级（留在次级联赛）" });
  }

  // 3) 其余队伍原地保留，带原联赛号先占位
  for (const { tier, league, table } of flat) {
    for (const row of table) {
      if (!moves.has(row.id)) moves.set(row.id, { tier, league, why: "留级" });
    }
  }

  // 4) 填坑：留级的占原联赛，流动的按 id 字典序填空位（保证确定性）
  const slots = new Map();
  for (let tier = 1; tier <= TIERS; tier++) {
    for (let lg = 0; lg < leaguesAt(tier); lg++) slots.set(`${tier}-${lg}`, []);
  }

  const flowing = [];
  for (const [id, mv] of moves) {
    if (mv.tier == null) throw new Error(`队伍 ${id} 目标级别未定（附加赛漏改写？）`);
    if (mv.why === "留级" && mv.league != null) {
      const arr = slots.get(`${mv.tier}-${mv.league}`);
      if (arr && arr.length < CLUBS_PER_LEAGUE) { arr.push(id); continue; }
    }
    flowing.push([id, mv]);
  }

  flowing.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  for (const [id, mv] of flowing) {
    let placed = false;
    for (let lg = 0; lg < leaguesAt(mv.tier); lg++) {
      const arr = slots.get(`${mv.tier}-${lg}`);
      if (arr && arr.length < CLUBS_PER_LEAGUE) { arr.push(id); placed = true; break; }
    }
    if (!placed) throw new Error(`第 ${mv.tier} 级塞不下 ${id}：守恒被破坏`);
  }

  const next = new Map();
  for (const [key, arr] of slots) {
    const [tier, lg] = key.split("-").map(Number);
    arr.forEach((id, i) => next.set(id, { tier, league: lg, slot: i }));
  }
  return { next, moves };
}

/**
 * 守恒校验：每级队伍数必须等于 12 × 2^(tier-1)。
 * 这是本文件最该被自动检查的地方——不守恒就说明规则或实现坏了。
 */
export function verifyPyramid(nextMap, cfg) {
  const TIERS = cfg?.league?.tiers ?? 7;
  const counts = new Array(TIERS + 1).fill(0);
  for (const [, pos] of nextMap) counts[pos.tier]++;

  const problems = [];
  for (let tier = 1; tier <= TIERS; tier++) {
    const expect = CLUBS_PER_LEAGUE * leaguesAt(tier);
    if (counts[tier] !== expect) problems.push(`第 ${tier} 级应为 ${expect} 队，实际 ${counts[tier]}`);
  }
  return { ok: problems.length === 0, problems, counts: counts.slice(1) };
}

/* ---------------- 整个金字塔一季 ---------------- */

/**
 * 127 个联赛全部打完 → 附加赛 → 重组。
 *
 * @param {(tier:number,league:number,slot:number)=>object|null} getClub 按需推导俱乐部（不要预先全量生成）
 * @param {Set<string>} detailedKeys 玩家关心的联赛（"tier-league"），这些逐场模拟
 */
/**
 * 127 个联赛全部打完 → 附加赛 → 重组。
 *
 * @param {(tier,league,slot)=>object|null} getClub 按需推导（不要预先全量生成）
 * @param {Set<string>} detailedKeys 玩家关心的联赛，这些逐场模拟
 * @param {Map<string,Array>} overrideTables 「历史口径」积分表，键为 "tier-league"
 *
 * ⚠️ overrideTables 是本轮审计逼出来的必要机制：玩家的 22 场已经作为快照存在
 * save.myResults 里，而整个赛季里他的阵容变过（体能下降、签人、卖人、教练到期）。
 * 若结算时把全部 22 场用**期末阵容**重算，等于事后改写玩家已经打完的赛季 ——
 * 审计实测出现「历史口径第 1 名、结算口径第 2 名」的分歧。
 * 对手之间没这个问题：他们整季阵容不变，重算必然等于当时结果。
 */
export function playFullPyramid(getClub, opts = {}) {
  const { seed = 0, cfg, round = 0, detailedKeys = new Set(), overrideTables } = opts;
  const TIERS = cfg?.league?.tiers ?? 7;

  const flat = [];
  const clubById = new Map();
  for (let tier = 1; tier <= TIERS; tier++) {
    for (let lg = 0; lg < leaguesAt(tier); lg++) {
      const clubs = [];
      for (let slot = 0; slot < CLUBS_PER_LEAGUE; slot++) {
        const c = getClub(tier, lg, slot);
        if (c) { clubs.push(c); clubById.set(c.id, c); }
      }
      if (clubs.length !== CLUBS_PER_LEAGUE) continue;
      const key = `${tier}-${lg}`;
      // 有历史快照就用它，不再用期末阵容重算
      const overridden = overrideTables && overrideTables.get(key);
      if (overridden) { flat.push({ tier, league: lg, table: overridden, fromHistory: true }); continue; }
      const detailed = detailedKeys.has(key);
      const { table } = playLeagueSeason(clubs, {
        seed, cfg, round, detailed, key: `py${tier}-${lg}`,
        deterministic: opts.deterministic, scores: opts.scores, engine: opts.engine,
      });
      flat.push({ tier, league: lg, table });
    }
  }

  const groups = playoffGroups(flat, { seed, cfg, clubById });
  const { next, moves } = rebuildPyramid(flat, groups, cfg);
  return { flat, groups, next, moves, clubById, check: verifyPyramid(next, cfg) };
}
