/**
 * 俱乐部财政：球迷驱动的三源收入
 *
 * 三源：赞助（每周，按球迷数 × 级别曝光）、门票（主场比赛，按实际上座）、
 * 联赛奖金（季末，按名次与级别）。设计取舍见 docs/GAME-DESIGN.md 第八节。
 *
 * 两条铁律：
 *   1. 球迷不影响战力。比赛平衡已用实测校准过（同实力主队 64.5% = Φ(3.5/9)），
 *      把 fanbase 接进主场加成会牵动胜率，而胜率是升降级、奖金、涨粉的共同上游。
 *   2. 全部纯函数、确定性。增长带饱和阻尼，否则「赢球→涨粉→增收→买人→更赢」
 *      会滚成马太效应，三季后第 7 级球队再也买不起人。
 */

const K = (cfg) => cfg?.finance || {};
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

/** 级别乘数：第 7 级 = 1.0，每升一级 ×(1 + step)。第 1 级约 4.0 */
export function tierMult(tier, cfg) {
  const step = K(cfg).tier_income_step ?? 0.5;
  return 1 + (7 - (tier ?? 7)) * step;
}

/* ---------------- 上座热情 ---------------- */

/**
 * interest：近期战绩决定的上座热情。
 *
 * 用 club.form（-3..+3 的势头）而不是当场结果，因为它要同时服务于
 * 「本周门票」和「下周预期」两处；也让连败的主场不至于空得突兀。
 */
export function interestOf(club, cfg) {
  const k = K(cfg);
  const base = k.interest_base ?? 0.75;
  const form = Number(club.form) || 0;
  return clamp(base + form * (k.interest_form_k ?? 0.05), k.interest_min ?? 0.45, k.interest_max ?? 1.0);
}

/* ---------------- 门票 ---------------- */

/**
 * 实际上座（万人）：受球迷与容量双重约束。
 *
 * 两个方向的张力都是真决策：
 *   fans > capacity → 溢出浪费，该扩建
 *   fans < capacity → 空场，上座受 interest 拖累
 */
export function attendanceOf(club, cfg) {
  const k = K(cfg);
  const fans = Number(club.fans) || 0;
  const cap = Number(club.capacity) || fans;   // 没设容量时退化为「球迷全来」
  return Math.min(fans * interestOf(club, cfg), cap);
}

/** 主场比赛的门票收入（万元）。客场为 0 —— 客队球迷不贡献我方票房。 */
export function ticketRevenue(club, cfg, { isHome = true } = {}) {
  if (!isHome) return 0;
  const k = K(cfg);
  const price = (k.ticket_price_base ?? 9) * tierMult(club.tier, cfg);
  return Math.round(attendanceOf(club, cfg) * price);
}

/* ---------------- 赞助 ---------------- */

/**
 * 每周赞助收入（万元）。赞助商买的是曝光，所以按球迷规模 × 级别计价。
 * 每周发放而不是季末一次性，是为了让现金流对「扩建、买人」这类决策有即时反馈。
 */
export function sponsorRevenue(club, cfg) {
  const k = K(cfg);
  const fans = Number(club.fans) || 0;
  return Math.round(fans * (k.sponsor_rate ?? 3.8) * tierMult(club.tier, cfg));
}

/* ---------------- 每周合计与球迷动态 ---------------- */

/**
 * 本周收入明细。fixture 描述本周我那场球的性质。
 * @returns {{sponsor:number, ticket:number, total:number, attendance:number, overflow:number}}
 *   overflow = 想看但装不下的人数（扩建决策的依据）
 */
export function weeklyIncome(club, cfg, { isHome = true } = {}) {
  const sponsor = sponsorRevenue(club, cfg);
  const ticket = ticketRevenue(club, cfg, { isHome });
  const broadcast = broadcastWeekly(club, cfg);
  const att = isHome ? attendanceOf(club, cfg) : 0;
  const want = isHome ? (Number(club.fans) || 0) * interestOf(club, cfg) : 0;
  return {
    sponsor,
    ticket,
    broadcast,
    total: sponsor + ticket + broadcast,
    attendance: +att.toFixed(2),
    overflow: +(Math.max(0, want - att)).toFixed(2),
  };
}

/**
 * 每周球迷变动（万人）。
 *
 * 饱和阻尼是这里的关键：没有它正反馈环路会失控。
 * 主场胜利额外加成（本地球市效应），连胜有势头加成。
 */
export function fansWeeklyDelta(club, cfg, { isWin = false, isHome = true } = {}) {
  const k = K(cfg);
  const fans = Number(club.fans) || 0;
  const ceiling = k.fans_ceiling ?? 26;
  const floor = k.fans_floor ?? 1.2;
  // 已在地板上时不再掉粉（本地球市基本盘）。涨粉不受地板影响。
  if (!isWin && fans <= floor + 1e-9) return 0;
  // 阻尼：越接近天花板，增益越小（掉粉不受阻尼影响 —— 下跌不该被「保护」）
  const damp = clamp(1 - fans / ceiling, 0, 1);

  if (isWin) {
    const base = isHome ? (k.fans_win_home ?? 0.11) : (k.fans_win_away ?? 0.07);
    const streak = (Number(club.streak) || 0) > 0 ? (k.fans_streak_k ?? 0.02) * Math.min(5, club.streak) : 0;
    return +((base + streak) * damp).toFixed(3);
  }
  // 输球：固定掉粉，且连败加重。
  // 加重这一项是堵套利的关键：缩编到 5 个青训的队伍战绩必然差，
  // 如果掉粉不加速，它的收入只掉一点而工资暴跌 —— 「摆烂 + 缩编」就成了最优解。
  const loseStreak = Math.min(k.fans_slump_max ?? 4, Math.abs(Number(club.slump) || 0));
  return +((k.fans_loss ?? -0.06) - (k.fans_slump_k ?? 0.04) * loseStreak).toFixed(3);
}

/* ---------------- 季末奖金 ---------------- */

/**
 * 联赛奖金（万元）= 参与保底 + 名次奖励。
 *
 * 参与保底是必要的：没有它，中游队（11 胜 11 负）一季只有赞助和门票，
 * 会结构性亏损 —— 那会让「不打不赢」成为最优策略，是坏设计。
 */
/**
 * 转播分成（每周）。联赛统一分配、与战绩无关，按级别浮动。
 *
 * 它是「联赛给的钱」这一源的地板，作用不是发钱而是**切断死亡螺旋**：
 * 弱队如果只有赞助和门票，球迷一跌收入就跟着跌，跌到买不起人、于是更输球。
 * 实测 4 季后正规经营的队伍全线破产、球迷跌到 0.4 下限，就是这个螺旋。
 *
 * ⚠️ 必须按周发，不能攒到季末：工资是每周支付的，而分成若季末才到账，
 * 季中现金流低谷会更深 —— 实测把 100 万放季末时「被迫卖人」从 0/10 涨到 6/10，
 * 分摊到每周后归零。总额一样，时序决定它救不救得下球队。
 */
export function broadcastWeekly(club, cfg) {
  const k = K(cfg);
  const weeks = k.season_weeks ?? 22;
  return Math.round((k.broadcast_base ?? 100) * tierMult(club.tier ?? 7, cfg) / weeks);
}

/**
 * 名次奖金（季末）。转播分成已按周发，见 broadcastWeekly。
 * 第 1 名 ×(1+11step)，第 12 名 ×1 —— 垫底也有保底，否则「摆烂」成为最优解。
 */
export function seasonPrize(rank, tier, cfg) {
  const k = K(cfg);
  const base = (k.prize_base ?? 28) * tierMult(tier, cfg);
  const step = k.prize_rank_step ?? 0.07;
  return Math.round(base * (1 + (12 - (rank ?? 12)) * step));
}

/**
 * 升级/附加赛/夺冠的一次性奖励。
 * 附加赛晋级与联赛第 1 名不同额：前者是三场定生死的额外风险补偿。
 */
export function milestoneBonus({ promoted, viaPlayoff, champion }, cfg) {
  const k = K(cfg);
  let sum = 0;
  if (promoted && !viaPlayoff) sum += k.promotion_bonus ?? 120;
  if (viaPlayoff) sum += k.playoff_bonus ?? 45;
  if (champion) sum += k.champion_bonus ?? 400;
  return sum;
}

/* ---------------- 季末球迷变动 ---------------- */

/** 升降级与夺冠对球迷的影响（万人）。降级掉粉比升级涨粉更狠 —— 现实如此。 */
export function fansSeasonDelta(club, cfg, { promoted, relegated, champion }) {
  const k = K(cfg);
  let d = 0;
  if (champion) d += k.fans_champion ?? 2.0;
  if (promoted) d += k.fans_promote ?? 0.55;
  if (relegated) d += k.fans_relegate ?? -0.8;
  return +d.toFixed(2);
}

/** 球迷地板（万人）。本地球市基本盘，掉粉到此为止；涨粉不受影响。 */
export function fansFloorOf(cfg) {
  return K(cfg).fans_floor ?? 1.2;
}

/**
 * 球迷变动的唯一落账入口（万人）。
 *
 * 每周与季末两路都必须走这里 —— 此前季末那路在 game.js 里硬编码
 * Math.max(0.4, …)，绕开了数值表的 fans_floor（双重定义，缺陷记录见
 * docs/DECISION-scout.md 第六节①）。球迷数本身缺失（坏档）时退回
 * fans_initial，而不是某个拍脑袋的常数。
 */
export function applyFansChange(club, cfg, delta) {
  const k = K(cfg);
  const cur = Number(club.fans) || (k.fans_initial ?? 3);
  club.fans = +Math.max(fansFloorOf(cfg), cur + delta).toFixed(3);
  return club.fans;
}

/* ---------------- 球场扩建 ---------------- */

/**
 * 一次扩建的费用（万元）。
 *
 * 成本随现有容量递增：越大的球场越难扩（拆迁、审批、结构），
 * 这让「早早留大容量」和「先用小球场省钱」成为两种真实策略。
 */
export function expandCost(club, cfg) {
  const k = K(cfg);
  const cap = Number(club.capacity) || 0;
  const step = k.expand_step ?? 0.5;
  return Math.round((k.expand_cost_base ?? 190) + cap * (k.expand_cost_per_seat ?? 40) * step);
}

/** 扩建后的容量上限：不能无限扩，和 fans_ceiling 呼应 */
export const CAPACITY_MAX = 30;

export function canExpand(club, cfg) {
  const cap = Number(club.capacity) || 0;
  const step = K(cfg).expand_step ?? 0.5;
  if (cap + step > CAPACITY_MAX) return { ok: false, why: `球场已到最大容量 ${CAPACITY_MAX} 万座。` };
  const cost = expandCost(club, cfg);
  if ((Number(club.money) || 0) < cost) return { ok: false, why: `资金不够（扩建需 ${cost} 万）。`, cost };
  return { ok: true, cost, step: K(cfg).expand_step ?? 0.5 };
}

/* ---------------- 报表（界面与日志共用） ---------------- */

/**
 * 一季的收支预估，用于界面显示「扩建划不划算」。
 * 只算确定项（赞助 × 22 周），门票按当前 interest 估 11 场。
 */
export function seasonForecast(club, cfg) {
  const weeks = 22;
  const homeGames = 11;
  const sponsor = sponsorRevenue(club, cfg) * weeks;
  const ticket = ticketRevenue(club, cfg, { isHome: true }) * homeGames;
  const broadcast = broadcastWeekly(club, cfg) * weeks;
  const att = attendanceOf(club, cfg);
  const want = (Number(club.fans) || 0) * interestOf(club, cfg);
  return {
    sponsor,
    ticket,
    broadcast,
    income: sponsor + ticket + broadcast,
    // 扩建一次每场多赚的门票。赞助不受扩建影响（买的是曝光，不是座位）。
    // 想看的人数是 fans × interest，不是 fans —— 上一版这里漏了 interest，
    // 于是「无溢出」的俱乐部也算出了正增益（fans 3.0 但实际只想来 2.25 万），
    // 界面会谎报「扩建能多赚 5.6 万/场」。
    want: +(want).toFixed(2),
    ticketGainPerGame: +Math.max(0, Math.min(want, (Number(club.capacity) || 0) + (K(cfg).expand_step ?? 0.5)) - att)
      * (K(cfg).ticket_price_base ?? 9) * tierMult(club.tier, cfg).toFixed(2),
  };
}
