/**
 * 种子化世界
 *
 * 1524 家俱乐部、10668 名球员 + 1524 名教练。全部实体化会撑爆 localStorage，
 * 而且绝大多数玩家一辈子不会碰到。所以这里只写「推导」：
 *
 *   任何实体 = f(seed, 坐标)
 *
 * 坐标用 tier(1-7) / league(0..) / slot(0-11) 三元组唯一确定一家俱乐部。
 * 需要改动时（转会、成长、受伤），把变化写进 overlay 持久化，推导时叠加。
 * 详见 docs/GAME-DESIGN.md 第三节。
 *
 * 铁律：本文件里所有随机都必须来自 derive(seed, ...) 开出的独立流。
 * 出现 Math.random() 就意味着「重算结果不同」，存档立刻作废。
 */

import { derive, int, float, pick, weighted, sample, hash32 } from "./rng.js";
import { COUNTRIES, COUNTRY_BY_ID, TEAM_WORDS } from "./names.js";
import { startersOf, POSITIONS } from "./lineup.js";

/* ---------------- 俱乐部坐标 ---------------- */

/** 联赛数 = 2^(tier-1)；每联赛 12 队。 */
export const CLUBS_PER_LEAGUE = 12;
export const leaguesAt = (tier) => 1 << (tier - 1);
export const clubId = (tier, league, slot) => `t${tier}-l${league}-c${slot}`;

/** 解析坐标字符串 → { tier, league, slot } */
export function parseClubId(id) {
  const m = /^t(\d+)-l(\d+)-c(\d+)$/.exec(id);
  if (!m) return null;
  return { tier: +m[1], league: +m[2], slot: +m[3] };
}

/* ---------------- 实力随级别递减 ---------------- */

/**
 * 金字塔的含义：越高级别平均能力越高。
 * tier 1 均值 ≈ 82，tier 7 均值 ≈ 40，线性递减。
 */
function tierSkillBase(tier) {
  return 82 - (tier - 1) * 7;
}

/** 俱乐部内部的强弱离散度：高级别更集中（都是高手），低级别差距更大。 */
function tierSpread(tier) {
  return 6 + tier * 1.6;
}

/* ---------------- 国籍与地名 ---------------- */

/**
 * 高级别更多篮球强国，低级别更多小众国家。
 * 做法：强国 weight 乘以 tier 修正因子，tier 越大强国权重越被压低。
 */
function countryWeights(tier) {
  const bias = 1 / (1 + (tier - 1) * 0.28);
  return COUNTRIES.map((c) => c.weight * (0.35 + 0.65 * bias) + 0.35 * (1 - bias));
}

/**
 * 队名 = 地名 + 分区词 + 队名词。
 *
 * 1524 家要尽量不重名，但每个国家只有 8–15 个地名，
 * 光靠「地名 × 队名词」（≈12 × 40 = 480）在大国就会撞。
 * 所以插入一个分区词把空间撑到 ≈2880/国，且全部由坐标哈希决定 ——
 * 无状态、可重推导，不依赖「看看别人叫什么」这种全局信息。
 */
const DISTRICTS = ["", "城东", "城西", "江北", "港区", "山地", "新城"];

function clubName(seed, tier, league, slot) {
  const next = derive(seed, "name", tier, league, slot);
  const country = weighted(next, COUNTRIES, countryWeights(tier));
  const places = country.places;
  const region = pick(next, country.regions);

  // 队名词按坐标偏移取，保证同联赛内 12 家不会撞词
  const h = hash32(`${tier}|${league}|${slot}`);
  const word = TEAM_WORDS[(h + slot) % TEAM_WORDS.length];

  const placeIdx = hash32(`${seed}|${tier}|${league}|${slot}|place`) % places.length;
  const base = places[placeIdx];
  const district = DISTRICTS[hash32(`${seed}|${tier}|${league}|${slot}|dist`) % DISTRICTS.length];

  return {
    name: `${base}${district} ${word}`,
    countryId: country.id,
    countryName: country.name,
    region,
  };
}

/* ---------------- 球员 ---------------- */

/**
 * 关键球能力：技能为基础，年龄给一个 28–33 岁的峰。
 * 确定性推导（同一球员永远同一个值），所以对手球队不需要持久化它。
 */
function clutchOf(next, skill, age) {
  const peak = 1 - Math.abs(age - 30.5) / 12;          // 30.5 岁最高，两端递减
  const base = skill * 0.55 + 22 * Math.max(0, peak);
  return Math.max(20, Math.min(95, Math.round(base + int(next, -6, 6))));
}

/**
 * 7 人阵容的位置分配：先保证 5 个位置各有一人（否则阵容不合理），
 * 剩下 2 人随机补位（常见双后卫或双内线）。
 * 顺序固定，保证确定性。
 */
function squadPositions(next) {
  const base = POSITIONS.slice();
  const extra = sample(next, POSITIONS, 2);
  return base.concat(extra);
}

/**
 * 三项属性围绕总能力分布：位置决定侧重。
 * PG 偏组织、C 偏防守、SF 均衡。这让「换谁上场」有意义的差别。
 */
function attributes(next, skill, pos) {
  const bias = {
    PG: { scoring: -6, playmaking: 10, defense: -2 },
    SG: { scoring: 8, playmaking: -2, defense: -3 },
    SF: { scoring: 3, playmaking: 2, defense: 2 },
    PF: { scoring: 2, playmaking: -4, defense: 7 },
    C: { scoring: -2, playmaking: -6, defense: 10 },
  }[pos];
  const jitter = () => int(next, -3, 3);
  const cl = (v) => Math.max(15, Math.min(99, Math.round(v)));
  return {
    scoring: cl(skill + bias.scoring + jitter()),
    playmaking: cl(skill + bias.playmaking + jitter()),
    defense: cl(skill + bias.defense + jitter()),
  };
}

function makePlayer(seed, cid, idx, tier, countryId) {
  const next = derive(seed, "player", cid, idx);
  const c = COUNTRY_BY_ID[countryId] || COUNTRIES[0];

  const skill = Math.max(20, Math.min(95, Math.round(tierSkillBase(tier) + float(next, -tierSpread(tier), tierSpread(tier)))));
  const age = int(next, 19, 36);
  const pos = squadPositions(next)[idx];

  // 潜力：年轻人上限更高；上限 = 当前 + 跨度，随年龄递减
  const young = Math.max(0, 30 - age);
  const potential = Math.min(99, skill + Math.round(young * float(next, 0.25, 0.9)));

  return {
    id: `${cid}-p${idx}`,
    name: `${pick(next, c.surname)} · ${pick(next, c.given)}`,
    countryId,
    pos,
    age,
    skill,
    ...attributes(next, skill, pos),
    // 关键球能力：最后 2 分钟、分差 ≤5 时接管命中率与失误（见 possession.js 的 clutch 分支）。
    // 由年龄与技能推导 —— 老将的经验是真的加成，但不是万能：
    // 28–33 岁最高，年轻人靠潜力、老将靠衰退前的积累。
    clutch: clutchOf(next, skill, age),
    stamina: int(next, 68, 100),
    potential,
    // 薪水：能力的平方/60，让高薪球员真正成为负担
    salary: Math.max(1, Math.round((skill * skill) / 600)),
  };
}

/* ---------------- 教练 ---------------- */

const SPECIALTIES = ["offense", "defense", "development", "fitness"];

function makeCoach(seed, cid, tier, countryId) {
  const next = derive(seed, "coach", cid);
  const c = COUNTRY_BY_ID[countryId] || COUNTRIES[0];
  // 教练加成 2-14，高级别俱乐部平均更高
  const bonus = Math.max(1, Math.min(16, Math.round(float(next, 2, 10) + (8 - tier) * 0.8)));
  return {
    id: `${cid}-coach`,
    name: `${pick(next, c.surname)} 教练`,
    countryId,
    bonus,
    specialty: pick(next, SPECIALTIES),
    age: int(next, 34, 62),
    salary: Math.max(1, Math.round((bonus * bonus) / 24)),
  };
}

/* ---------------- 俱乐部聚合 ---------------- */

/**
 * 推导一家俱乐部的完整初始状态（不含 overlay）。
 * 调用成本低（几条随机流），所以可以放心按需调用，不必预先全量生成。
 */
export function baseClub(seed, tier, league, slot, cfg) {
  const cid = clubId(tier, league, slot);
  const nm = clubName(seed, tier, league, slot);
  const players = [];
  for (let i = 0; i < 7; i++) players.push(makePlayer(seed, cid, i, tier, nm.countryId));
  const coach = makeCoach(seed, cid, tier, nm.countryId);

  // 战术由种子推导（每队稳定一个，不持久化）：跑轰/阵地/压迫/平衡各有性格，
  // 所以同一支对手球队每季都用同一套打法 —— 玩家可以针对性准备
  const TACTICS_LIST = ["pace_and_shoot", "half_court", "press_defense", "balanced"];
  const tactic = TACTICS_LIST[hash32(`${seed}|tactic|${cid}`) % TACTICS_LIST.length];

  return {
    id: cid,
    tier, league, slot,
    tactic,
    name: nm.name,
    countryId: nm.countryId,
    countryName: nm.countryName,
    region: nm.region,
    players,
    coach,
    // 初始资金：以数值表的 start_money 为基准，高级别给得多（转播收入），
    // 但薪水负担也更重，net 未必更宽裕。
    // 上一版这里写死 60 + (8-tier)*40，和表里的 start_money=120 是两套口径 ——
    // 改数值表只会影响玩家开局、不影响对手的推导，属于隐性漂移。
    money: Math.round((cfg?.finance?.start_money ?? 120) * (1 + (7 - tier) * 0.33)),
  };
}

/**
 * 球队战力：首发 5 人的加权能力 × 教练加成 × 体能系数 × 位置适配度。
 *
 * 首发来自 lineup（玩家排的）或 autoLineup（对手），不再是笼统的「技能前 5」——
 * 后者会排出两个中锋、零控卫，让位置形同虚设。
 * 适配度作为乘数：让分卫去打中锋会实打实地削弱球队，而不是被系统默默避开。
 */
export function teamStrength(club, opts = {}) {
  const cfg = opts.cfg;
  const { players: starters, fit } = startersOf(club);
  if (!starters.length) return 0;

  const avgSkill = starters.reduce((s, p) => s + p.skill, 0) / starters.length;
  let avgStam = starters.reduce((s, p) => s + p.stamina, 0) / starters.length;

  // 状态波动：只有「每周都变」的球队才靠存档维持体能，而绝大多数对手是
  // 按需重新推导的 —— 它们的体能永远停在初始值，于是玩家只要每周休息
  // 就能白拿一条体能曲线（实测这是首季 18 胜的真正来源）。
  // 这里给所有球队叠一份对称波动，均值不变、有起伏，且完全确定性可重算。
  const fn = cfg?.match?.form_noise ?? 0;
  if (fn > 0 && opts?.seed != null && opts?.round != null) {
    avgStam = Math.max(20, Math.min(100, avgStam + int(derive(opts.seed, "form", club.id, opts.round), -fn, fn)));
  }

  const floor = cfg?.match?.stamina_floor ?? 0.6;
  const span = cfg?.match?.stamina_span ?? 0.4;
  const staminaFactor = floor + span * Math.min(avgStam, 100) / 100;

  const ws = cfg?.match?.strength_weight_skill ?? 0.75;
  const wc = cfg?.match?.strength_weight_coach ?? 0.25;
  // 教练可能为 null（合同到期未续聘）。此时教练项归零而不是抛错 ——
  // 「无帅可支」是真实状态，战力掉 25% 权重那部分，正是租短约名帅的代价。
  const coachBonus = club.coach?.bonus ?? 0;
  return (avgSkill * ws + coachBonus * wc) * staminaFactor * fit;
}

/** 全联盟俱乐部坐标列表（tier/league/slot），用于遍历而不实体化 */
export function allClubCoords() {
  const out = [];
  for (let tier = 1; tier <= 7; tier++) {
    const L = leaguesAt(tier);
    for (let league = 0; league < L; league++) {
      for (let slot = 0; slot < CLUBS_PER_LEAGUE; slot++) out.push({ tier, league, slot });
    }
  }
  return out;
}

/** 金字塔总俱乐部数：12+24+48+96+192+384+768 = 1524 */
export const TOTAL_CLUBS = allClubCoords().length;

/* ---------------- 市场与球探 ---------------- */

/**
 * 自由球员池：由 seed + 周次推导，每周换一批。
 * 用「虚拟 id」而不是真从某队挖人——避免维护 1524 队的真实名册变动。
 */
export function freeAgents(seed, week, count = 6) {
  const next = derive(seed, "fa", week);
  const out = [];
  for (let i = 0; i < count; i++) {
    const c = weighted(next, COUNTRIES, COUNTRIES.map((x) => x.weight));
    const skill = int(next, 34, 88);
    const age = int(next, 19, 37);
    const pos = pick(next, POSITIONS);
    out.push({
      id: `fa-${week}-${i}`,
      kind: "free_agent",
      name: `${pick(next, c.surname)} · ${pick(next, c.given)}`,
      countryId: c.id,
      pos, age, skill,
      ...attributes(next, skill, pos),
      clutch: clutchOf(next, skill, age),
      stamina: int(next, 70, 100),
      potential: Math.min(99, skill + Math.round(Math.max(0, 30 - age) * float(next, 0.2, 0.8))),
      salary: Math.max(1, Math.round((skill * skill) / 600)),
      price: Math.round((skill * skill) / 38 * float(next, 0.85, 1.2)),
    });
  }
  return out;
}

/** 教练市场：同样按周推导 */
export function coachMarket(seed, week, count = 4) {
  const next = derive(seed, "cm", week);
  const out = [];
  for (let i = 0; i < count; i++) {
    const c = weighted(next, COUNTRIES, COUNTRIES.map((x) => x.weight));
    const bonus = int(next, 2, 16);
    out.push({
      id: `cm-${week}-${i}`,
      kind: "coach",
      name: `${pick(next, c.surname)} 教练`,
      countryId: c.id,
      bonus,
      specialty: pick(next, SPECIALTIES),
      age: int(next, 32, 64),
      salary: Math.max(1, Math.round((bonus * bonus) / 24)),
      price: Math.round((bonus * bonus) / 6 * float(next, 0.9, 1.3)),
    });
  }
  return out;
}

/**
 * 每周球探：发掘一名新秀苗子。
 * 年轻、潜力高、即战力低——签约要花当下的钱买未来的可能性，这是取舍点。
 */
export function scoutRookie(seed, week, tier) {
  const next = derive(seed, "rookie", week);
  const c = weighted(next, COUNTRIES, countryWeights(Math.max(1, tier)));
  const age = int(next, 18, 21);
  const skill = int(next, 38, 68);
  const pos = pick(next, POSITIONS);
  const potential = Math.min(99, skill + int(next, 6, 22));
  const ageFactor = { 18: 8, 19: 6, 20: 4, 21: 2 }[age] ?? 4;

  return {
    id: `rk-${week}`,
    kind: "rookie",
    name: `${pick(next, c.surname)} · ${pick(next, c.given)}`,
    countryId: c.id,
    countryName: c.name,
    pos, age, skill,
    ...attributes(next, skill, pos),
    clutch: clutchOf(next, skill, age),
    stamina: int(next, 80, 100),
    potential,
    salary: Math.max(1, Math.round((skill * skill) / 800)),
    price: Math.round((skill * skill) / 45 + ageFactor),
    // 球探报告的置信度：让「放弃」也成为有信息量的决定
    report: float(next, 0.55, 0.95),
  };
}
