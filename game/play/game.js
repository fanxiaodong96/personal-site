/**
 * 游戏控制器：把引擎能力串成「一周一周过」的会话
 *
 * 职责边界：
 *   engine/*   纯函数，不知道 localStorage，不做 IO
 *   game.js    状态迁移 + 持久化（本文件）
 *   app.js     DOM 渲染与事件
 *
 * 这样拆的用意：引擎可以被 node 脚本直接测试（scripts/test-engine.mjs 就是），
 * 而渲染坏了不影响存档完整性。
 */

import { baseClub, clubId, leaguesAt, CLUBS_PER_LEAGUE, teamStrength, freeAgents, coachMarket, scoutRookie } from "./engine/world.js";
import { startersOf, autoLineup, normalizeLineup, lineupFit, lineupReport, validateLineup, POSITIONS } from "./engine/lineup.js";
import {
  weeklyIncome, fansWeeklyDelta, seasonPrize, milestoneBonus, fansSeasonDelta, applyFansChange,
  expandCost, canExpand, sponsorRevenue, ticketRevenue, attendanceOf, interestOf, tierMult, seasonForecast,
} from "./engine/finance.js";
import {
  makeContract, dealPrice, askingPrice, judgeOffer, recordAttempt, attemptsUsed, isCoolingDown,
  tickLedger, emptyLedger, seasonsLeft, leavesAfterSeason, sellPrice, DEFAULT_YEARS, YEARS_OPTIONS,
} from "./engine/contract.js";
import { playLeagueSeason, playFullPyramid, doubleRoundRobin, standings, WIN_POINTS, LOSS_POINTS } from "./engine/season.js";
import { resolveMatch } from "./engine/match.js";
import { isInjured, injuryWeeksLeft, rollInjuries, forcedPlayWorsen, tickInjuries } from "./engine/injury.js";
import { MY_ID, MY_COORD, START_TIER, clubAt, coordOf, getClub, myLeagueCoords, createGame } from "./engine/account.js";
import { derive, int, float } from "./engine/rng.js";
import { COUNTRY_BY_ID } from "./engine/names.js";

const KEY = "bbclub:save:v1";
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

/* ---------------- 持久化 ---------------- */

export const store = {
  load() {
    try {
      const raw = localStorage.getItem(KEY);
      if (!raw) return null;
      const s = JSON.parse(raw);
      // 读出来一定要验形：用户改过 DevTools、或版本升级字段变了，
      // 拿脏数据跑逻辑比没数据更难查。
      if (!s || s.version !== 1 || !s.club || !s.seed || !s.alignment) return null;
      return s;
    } catch (e) {
      return null;
    }
  },
  save(s) {
    try {
      localStorage.setItem(KEY, JSON.stringify(s));
      return true;
    } catch (e) {
      return false; // 隐私模式或配额满；调用方必须告诉用户「这次没存上」
    }
  },
  clear() { localStorage.removeItem(KEY); },
};

/* ---------------- 开局 ---------------- */

export function begin(form, cfg) {
  const r = createGame(form, form.seed || undefined, cfg);
  if (!r.ok) return r;
  r.save.overlay = {};
  r.save.market = { week: -1 };
  store.save(r.save);
  return { ok: true, save: r.save };
}

/* ---------------- 我的联赛：逐周推进 ---------------- */

/**
 * 玩家联赛的赛程由 (seed, 年份) 决定，11 家对手是种子推导、不可变，
 * 只有「我的」那家会变（训练、转会、体能）。所以：
 *   - 对手之间的比赛可以纯靠重算得到（不占存档）
 *   - 涉及我的比赛必须存下来（我的阵容已改变，重算会不一致）
 *
 * 这是种子化世界最省空间的存法。
 */
export function mySchedule(save, cfg) {
  const ids = myLeagueCoords(save).map(({ tier, league, slot }) => clubAt(save, tier, league, slot));
  return doubleRoundRobin(ids);
}

/** 第 week 周（0 基）的全部对阵 */
export function weekFixtures(save, cfg) {
  const sched = mySchedule(save, cfg);
  const w = save.season.week;
  if (w >= sched.length) return [];
  return sched[w].map((fx) => ({
    homeId: fx.homeId,
    awayId: fx.awayId,
    isMine: fx.homeId === MY_ID || fx.awayId === MY_ID,
  }));
}

/** 开赛：从季前准备转入赛季。同时清掉上一季残留。 */
export function startSeason(save, cfg) {
  if (save.season.phase === "season") return { ok: false, why: "已经在赛季中" };
  save.season.phase = "season";
  save.season.week = 0;
  save.myResults = [];
  save.plan = null;
  save.scout = null;
  pushLog(save, `第 ${save.season.year} 季开赛（第 ${save.club.tier} 级第 ${save.club.league + 1} 联赛）。`);
  return { ok: true };
}

/**
 * 打本周：先打我的场（逐场模拟，有比分），再补齐对手之间的比赛。
 * 对手之间的比分按 (seed, 年份, 周, 主, 客) 现算，不入库。
 *
 * 周薪在这里扣：经营游戏的钱必须跟着时间走，否则「攒钱」变成零成本。
 */
/**
 * 打一周。
 *
 * @param {object} opts 审计与测试注入点：
 *   opts.deterministic —— 无随机：结果由实力直接决定，不抽样
 *   opts.scores        —— { "homeId|awayId": [hs, as] } 逐场覆盖比分
 * 默认两者都不启用，所以玩家路径与之前完全一致。
 */
export function playWeek(save, cfg, opts = {}) {
  if (save.season.phase !== "season") return { ok: false, why: "现在不是赛季中" };
  const fixtures = weekFixtures(save, cfg);
  if (!fixtures.length) return { ok: false, why: "本周没有比赛" };
  // engine 必须一起透传：上一版只带 deterministic/scores，
  // 于是 resolveMatch 的 v1 退路根本接不上 —— 拿它做对照实验会得到
  // 「v1 与 v2 数字完全相同」的假结果（我差点据此判断 v2 没改变比赛）。
  const pass = { deterministic: !!opts.deterministic, scores: opts.scores, engine: opts.engine };

  const clubById = new Map();
  for (const { tier, league, slot } of myLeagueCoords(save)) {
    const c = getClub(save, cfg, tier, league, slot);
    if (c) clubById.set(c.id, c);
  }

  const out = [];
  for (const fx of fixtures) {
    const home = clubById.get(fx.homeId);
    const away = clubById.get(fx.awayId);
    if (!home || !away) continue;
    const m = resolveMatch(home, away, { seed: save.seed, cfg, key: `yr${save.season.year}`, round: save.season.week, homeTactic: save.club.tactic, ...pass });
    out.push(m);
    if (fx.isMine) save.myResults.push(m);
    // 体能变动只作用于可变的那家（我的俱乐部与发生过转会的队）
    for (const c of [home, away]) {
      if (c.id === MY_ID || save.overlay?.[c.id]) applyFatigue(c, m, cfg);
    }
  }

  // 伤病结算（docs/DESIGN-injury.md）：只玩家联赛，只对本场打过的人掷。
  // 采样点必须在 applyFatigue 之后、recoverAll 之前 —— 赛后瞬时值是唯一诚实的风险窗口
  // （在恢复之后采样会得出「首发常年 84–100、阈值打不着人」的错结论，规格 1.2 的 ⚠️）。
  const injCtx = { seed: save.seed, year: save.season.year, week: save.season.week };
  const playedIds = new Set(startersOf(save.club).ids);
  const worsened = forcedPlayWorsen(save.club, cfg, { ...injCtx, starterIds: playedIds });
  const newlyInjured = rollInjuries(save.club, cfg, { ...injCtx, starterIds: playedIds });

  // 每周自然恢复：放在比赛之后，让「常规周」收支平衡
  for (const c of clubById.values()) {
    if (c.id === MY_ID || save.overlay?.[c.id]) recoverAll(c, cfg);
  }

  // 周尾 tick：倒数与复出（本周新伤的由 since 守卫跳过，下场周才开始倒数）。
  // 放在 recoverAll 之后：养伤期间体能冻结，复出瞬间拿 return_stamina 而不是 +14。
  const returned = tickInjuries(save.club, cfg, { week: save.season.week });
  // 伤病是 lineup 变脏的第六处出口（前五处是卖/签/退役/到期/破产）：新伤员必须从
  // 存档阵容里剔出去、被顶上的替补必须落盘。「算的时候 startersOf 自愈」不等于
  // 「存的是干净的」—— touchLineup 的既有原则在这里同样成立。
  touchLineup(save);

  const wage = payWages(save, cfg);
  const mine = out.find((m) => m.homeId === MY_ID || m.awayId === MY_ID);

  // 本周收入 = 赞助 + 门票（门票只在本土作战时有；奖金是季末的事）
  const isHome = mine ? mine.homeId === MY_ID : false;
  const isWin = mine ? mine.winner === MY_ID : false;
  const inc = weeklyIncome(save.club, cfg, { isHome });
  save.club.money += inc.total;

  // 势头与连胜：驱动下场上座率和本周涨粉
  if (mine) {
    save.club.streak = isWin ? Math.min(8, (save.club.streak || 0) + 1) : 0;
    // slump 是连败计数，与 streak 对称：连胜喂给涨粉加成，连败喂给掉粉加重
    save.club.slump = isWin ? 0 : Math.min(8, (save.club.slump || 0) + 1);
    save.club.form = clamp((save.club.form || 0) + (isWin ? 1 : -1), -3, 3);
    // 球迷动态（带饱和阻尼）；落账走统一入口，地板由数值表定义
    const dfans = fansWeeklyDelta(save.club, cfg, { isWin, isHome });
    applyFansChange(save.club, cfg, dfans);
  }

  save.season.week += 1;
  // 本周决定已兑现，清空以便下周重新决定
  save.plan = null;
  // 台账按周清理：过期冷却与太久以前的还价记录
  if (save.negotiations) {
    save.negotiations = tickLedger(save.negotiations, save.season.week,
      cfg?.contract?.negotiation?.cooldown_weeks ?? 1);
  }
  pushLog(save, `第 ${save.season.week} 周打完：赞助 +${inc.sponsor} 万${inc.ticket ? `、门票 +${inc.ticket} 万（上座 ${inc.attendance} 万）` : "（客场无票房）"}、分成 +${inc.broadcast} 万、工资 -${wage} 万。`);
  // 伤病记事：让玩家看见「深度是保险」的代价与回报（规格 2.2/2.3）
  for (const e of newlyInjured) pushLog(save, `${e.player.name} 在赛后受伤，将缺席 ${e.weeks} 周（工资照付）。`);
  for (const e of worsened) pushLog(save, `${e.player.name} 带伤出战，伤情恶化：再多缺 ${e.add} 周（剩 ${injuryWeeksLeft(e.player)} 周）。`);
  for (const e of returned) pushLog(save, `${e.player.name} 伤愈复出，体能 ${e.player.stamina} 起步 —— 养伤丢了比赛节奏，上不上他是个新决定。`);
  return { ok: true, results: out, week: save.season.week, wage, income: inc, mine, isWin, isHome, deterministic: pass.deterministic };
}

// 引擎函数在浏览器里由 app.js 注入；node 里直接 import

function applyFatigue(club, m, cfg) {
  const p = cfg?.player_model || {};
  const won = m.winner === club.id;
  const cost = won ? (p.stamina_match_cost_win ?? 12) : (p.stamina_match_cost_loss ?? 16);
  // 只有首发吃比赛疲劳：替补坐着就该歇着。
  // 上一版对全队 7 人都扣、且没有自然恢复项，22 周后主力必然见底 ——
  // 体能本来是用来制造「练还是歇」取舍的杠杆，结果变成无条件惩罚。
  // 首发现在来自 lineup，而不是「技能前 5」：玩家轮休主力时，
  // 疲劳必须落在真正上场的那几个人身上，否则轮休没有代价。
  const { ids } = startersOf(club);
  const starters = new Set(ids);
  for (const pl of club.players) {
    if (!starters.has(pl.id)) continue;
    pl.stamina = Math.max(p.min_stamina ?? 20, Math.min(100, pl.stamina - cost));
  }
}

/** 每周自然恢复：全员（伤员除外 —— 养伤就是养伤，体能冻结，规格 2.2）。 */
function recoverAll(club, cfg) {
  const p = cfg?.player_model || {};
  const rec = p.stamina_natural_recovery ?? 14;
  for (const pl of club.players) {
    if (isInjured(pl)) continue;
    pl.stamina = Math.min(100, pl.stamina + rec);
  }
}

/** 我的联赛当前积分表（用已存的结果 + 现算的对手结果拼出来） */
export function myTable(save, cfg, opts = {}) {
  const ids = myLeagueCoords(save).map(({ tier, league, slot }) => clubAt(save, tier, league, slot));
  const played = [...save.myResults];

  // 补齐本周之前对手之间的比赛
  for (let w = 0; w < save.season.week; w++) {
    for (const fx of weekFixturesAt(save, cfg, w)) {
      if (fx.isMine) continue;
      const m = matchFnById(save, cfg, fx, w, { deterministic: !!opts.deterministic, scores: opts.scores, engine: opts.engine });
      if (m) played.push(m);
    }
  }
  return standings(played, ids);
}

function weekFixturesAt(save, cfg, w) {
  const sched = mySchedule(save, cfg);
  if (w >= sched.length) return [];
  return sched[w].map((fx) => ({ homeId: fx.homeId, awayId: fx.awayId, isMine: fx.homeId === MY_ID || fx.awayId === MY_ID }));
}

function matchFnById(save, cfg, fx, w, pass = {}) {
  const clubById = new Map();
  for (const { tier, league, slot } of myLeagueCoords(save)) {
    const c = getClub(save, cfg, tier, league, slot);
    if (c) clubById.set(c.id, c);
  }
  const home = clubById.get(fx.homeId), away = clubById.get(fx.awayId);
  if (!home || !away) return null;
  return resolveMatch(home, away, { seed: save.seed, cfg, key: `yr${save.season.year}`, round: w, homeTactic: save.club.tactic, ...pass });
}

const PLAN_NAMES = { training: "加强训练", rest: "安排休整", scout: "派球探" };

/* ---------------- 合同与转会谈判 ---------------- */

/**
 * 一轮报价。三个签约入口（新秀 / 自由球员 / 教练）共用它，避免三处各写一套。
 *
 * 默认行为（不传 offer/years）＝ 按对方要价、两年约直接签，100% 成交。
 * 这让「不谈判」始终是个可行选项 —— 谈判是为了省钱或囤人，不是通关必要条件。
 *
 * 台账（save.negotiations）必须存：不存的话玩家可以靠刷新穷举出想要的结果，
 * 谈判就变成免费抽奖。离谱出价（hopeless）不消耗次数，因为它没有信息量。
 *
 * @returns {{ok:boolean, verdict:string, reason?:string, prob?:number, counter?:number|null,
 *            contract?:object, price?:number, attemptsLeft?:number}}
 */
export function negotiate(save, cfg, entity, opts = {}) {
  const years = YEARS_OPTIONS.includes(opts.years) ? opts.years : (entity.preferredYears || DEFAULT_YEARS);
  const asking = opts.asking ?? askingPrice(entity, cfg);
  const offer = opts.offer ?? asking;

  const ledger = save.negotiations || emptyLedger();
  const week = save.season?.week ?? 0;

  if (isCoolingDown(ledger, entity.id, week)) {
    const until = (ledger.cooldown || {})[entity.id];
    return { ok: false, verdict: "cooling", reason: `${entity.name} 这边谈崩了，得等 ${until - week} 周才能再开口。`, attemptsLeft: 0 };
  }

  const resetAfter = cfg?.contract?.negotiation?.cooldown_weeks ?? 1;
  const used = attemptsUsed(ledger, entity.id, week, resetAfter);
  const maxAttempts = cfg?.contract?.negotiation?.max_attempts ?? 3;
  if (used >= maxAttempts) {
    return { ok: false, verdict: "exhausted", reason: "这周的还价次数用完了，等下周再开口。", attemptsLeft: 0 };
  }

  const contract = makeContract(entity.salary ?? 1, years, save.season?.year ?? 1, entity, cfg);
  const price = opts.price ?? dealPrice(entity, contract);

  const verdict = judgeOffer({
    seed: save.seed, entityId: entity.id, offer, asking,
    attempt: used + 1, years, seasonYear: save.season?.year ?? 1, week, cfg,
  });

  if (verdict.verdict === "hopeless") {
    return {
      ok: false, verdict: "hopeless",
      reason: `出价 ${offer} 万只有要价 ${asking} 万的 ${(verdict.ratio * 100).toFixed(0)}%，对方直接挂了电话（不消耗还价次数）。`,
      prob: 0, price, contract,
    };
  }

  save.negotiations = recordAttempt(ledger, entity.id, verdict.verdict, {
    maxAttempts, cooldownWeeks: cfg?.contract?.negotiation?.cooldown_weeks ?? 1, week,
  });

  if (verdict.verdict === "accepted") {
    return { ok: true, verdict: "accepted", prob: verdict.prob, price, contract, years, offer };
  }

  const reason = verdict.counter
    ? `对方拒绝 ${offer} 万（成功率约 ${(verdict.prob * 100).toFixed(0)}%），还价 ${verdict.counter} 万。还可以再谈 ${verdict.attemptsLeft} 轮。`
    : `对方拒绝 ${offer} 万，且不愿再谈。`;
  return { ok: false, verdict: "rejected", reason, prob: verdict.prob, counter: verdict.counter, price, contract, attemptsLeft: verdict.attemptsLeft ?? 0 };
}

/** 该球员/教练现在能不能谈、大概几成把握。给界面显示用，不改变任何状态。 */
export function negotiatePreview(save, cfg, entity, opts = {}) {
  const asking = opts.asking ?? askingPrice(entity, cfg);
  const offer = opts.offer ?? asking;
  const years = YEARS_OPTIONS.includes(opts.years) ? opts.years : (entity.preferredYears || DEFAULT_YEARS);
  const ledger = save.negotiations || emptyLedger();
  const contract = makeContract(entity.salary ?? 1, years, save.season?.year ?? 1, entity, cfg);
  const week = save.season?.week ?? 0;
  const ratio = asking > 0 ? offer / asking : 1;
  return {
    asking, offer, years, ratio: +ratio.toFixed(3),
    prob: judgeOffer({ seed: save.seed, entityId: entity.id, offer, asking, attempt: attemptsUsed(ledger, entity.id, week) + 1, years, seasonYear: save.season?.year ?? 1, week: save.season?.week ?? 0, cfg }).prob,
    price: dealPrice(entity, contract),
    contract,
    cooling: isCoolingDown(ledger, entity.id, save.season?.week ?? 0),
    attemptsUsed: attemptsUsed(ledger, entity.id, week),
  };
}

/* ---------------- 周中安排 ---------------- */

/**
 * 造一名青训球员。修B 的关键：两处调用（到期补位 expireContracts、退役补位 applyAging）
 * 共用这一个函数与同一组参数。
 *
 * 上一版是两份结构相同的代码、两个不同的技能区间（32–44 与 34–46）——
 * 那种重复正是 docs/DECISION-scout.md 点名的双重定义：改一处忘另一处，
 * 就会出现「到期补 7 人、退役补 5 人」的不一致，而且不报错。
 *
 * @param {object} save 存档（取 seed / countryId / 当前阵容规模）
 * @param {number} year 结算年份（派生随机用，保证确定性可重放）
 * @param {number} index 在阵容中的序号，参与随机派生
 */
function makeYouthPlayer(save, year, index, cfg) {
  const f = cfg?.finance || {};
  const lo = Array.isArray(f.youth_skill) ? f.youth_skill : [44, 56];
  const span = Array.isArray(f.youth_potential_span) ? f.youth_potential_span : [14, 30];
  const divisor = f.youth_salary_divisor ?? 420;
  const yrs = Math.max(1, f.youth_contract_years ?? 3);
  // id 必须全局唯一，所以用单调计数器而不是「当前阵容规模」。
  //
  // 上一版用 index = players.length 拼 id（`youth${index}_${year}`），
  // 而 applyAging 与 expireContracts 在同一季各补一次位、用的又是同一个 year ——
  // 于是生成两个完全相同的 id。实测第 3 季起阵容里就出现重复 id，后果是连锁的：
  //   · normalizeLineup 的去重把「两个不同的人」当一个 → lineup 掉到 4 人
  //   · filter(p => p.id !== victim.id) 一次删掉两个人 → 阵容规模意外缩水
  // 这类碰撞不报错，只在几季之后以「首发凑不满」的形式暴露出来。
  save.youthSeq = (save.youthSeq || 0) + 1;
  const uid = save.youthSeq;
  // 青训周薪对折：自家培养的球员不该按市场价付薪。
  // 实测弱队（球迷跌到地板 1.1）周收入约 12 万，而 7 人 × 技能 44–56 按市场价是 42 万/周，
  // 结构性赤字 30 万/周 = 660 万/季 —— 光靠破产保护卖人根本堵不住，
  // 而且卖人会触发上一轮那个加速退化回路。
  const disc = f.youth_wage_discount ?? 0.5;

  // 随机派生也用 uid：同一季两次补位若还用同一个 index，
  // 会连技能、潜力都生成得一模一样（看起来像「复制人」）
  const nx = derive(save.seed, "youth", uid);
  const skill = int(nx, lo[0], lo[1]);
  const salary = Math.max(1, Math.round((skill * skill) / divisor * disc));
  return {
    id: `${MY_ID}-youth${uid}`,
    name: `青训球员 ${uid}`,
    countryId: save.club.countryId,
    pos: POSITIONS[index % 5],
    age: 19,
    skill,
    scoring: skill, playmaking: skill, defense: skill,
    // 青训的关键球低：没打过关键时刻，这是「签老将」的真实优势之一
    clutch: Math.max(20, Math.round(skill * 0.5)),
    stamina: 90,
    potential: Math.min(99, skill + int(nx, span[0], span[1])),
    // 薪水按技能推导，不给象征价：上一版免费青训造成「签一年约→到期走人→免费青训顶位」的套利
    salary,
    // 青训也走合同，否则 wageBill 里会出现「有合同 / 无合同」两套薪资口径。
    // 年限不能是 1：上一版青训 1 年约，补进来下一季末就到期走人，
    // 阵容永远在换血（实测第 3 季青训占 7/7，每季末走 6–10 人）。
    contract: makeContract(salary, yrs, year + 1, {}, cfg),
  };
}

/** 补位目标人数：首发 5 人 + 替补，让轮换有空间。不足 5 人时赛季开不了。 */
function youthTarget(cfg) {
  const t = cfg?.finance?.youth_target;
  return Math.max(5, typeof t === "number" ? t : 7);
}

/**
 * 阵容变动后收拾 lineup：剔除已不存在的球员、不足 5 人则用自动排阵补齐。
 *
 * 必要性：卖掉、退役、签新秀都会让存档里的 lineup 残留失效 id。
 * startersOf 也能兜住（否则比赛会卡），但那是「算的时候修」——
 * 存档里留脏数据会让下次读档看到一份不存在的阵容，排查时极易误导。
 */
function touchLineup(save) {
  if (!save.club.lineup || !save.club.lineup.length) {
    save.club.lineup = autoLineup(save.club);
    return;
  }
  save.club.lineup = normalizeLineup(save.club, save.club.lineup);
}

/**
 * 玩家手动排首发。
 *
 * 为什么不默默修正非法阵容：那是玩家的控制权，不是系统该臆断的事。
 * 非法就逐条报错，让界面把原因显示出来；但一旦存进存档的 lineup 因
  卖掉/退役而失效，startersOf 会自动归一化 —— 那种失效不是玩家的选择。
 */
export function setLineup(save, cfg, ids) {
  const v = validateLineup(save.club, ids);
  if (!v.ok) return { ok: false, errors: v.errors };
  save.club.lineup = normalizeLineup(save.club, ids);
  const rep = lineupReport(save.club, save.club.lineup);
  const fit = lineupFit(save.club, save.club.lineup);
  pushLog(save, `调整首发：${rep.map((r) => `${r.slot} ${r.name}${r.kind === "native" ? "" : `（${r.from} 顶替）`}`).join("、")}，位置适配 ${(fit * 100).toFixed(0)}%。`);
  return { ok: true, fit, report: rep };
}

/** 交回自动排阵（按位置覆盖取最强） */
export function autoSetLineup(save, cfg) {
  save.club.lineup = autoLineup(save.club);
  const fit = lineupFit(save.club, save.club.lineup);
  pushLog(save, `交回自动排阵，位置适配 ${(fit * 100).toFixed(0)}%。`);
  return { ok: true, fit, ids: save.club.lineup };
}

/* ---------------- 战术 ---------------- */

const TACTIC_NAMES = { pace_and_shoot: "跑轰", half_court: "阵地攻坚", press_defense: "全场压迫", balanced: "攻守平衡" };
const TACTIC_NOTES = {
  pace_and_shoot: "回合多、三分多、失误也多，体能消耗大",
  half_court: "出手少而精，被逼到压哨的风险更高",
  press_defense: "制造对方失误，但自己体能掉得快、犯规多",
  balanced: "没有明显短板，默认",
};

/**
 * 选战术。它**不占安排位** —— 与训练/休整/球探那次决定不同。
 *
 * 理由是战术回答「怎么打」，而不是「这周做什么」；一周只能做一次决定的约束
 * 针对后者。战术可以每场改，代价由比赛模型自己付（跑轰失误多、阵地回合少），
 * 不需要再用「占用一周」去限制它。
 *
 * 对手的战术由种子推导（见 world.js 给俱乐部挂 tactic），稳定且不持久化 ——
 * 所以同一支对手球队每季都用同一套打法，玩家可以针对性准备。
 */
export function setTactic(save, cfg, id) {
  if (!TACTIC_NAMES[id]) return { ok: false, why: "未知的战术" };
  save.club.tactic = id;
  pushLog(save, `战术改为「${TACTIC_NAMES[id]}」：${TACTIC_NOTES[id]}。`);
  return { ok: true, id, name: TACTIC_NAMES[id], note: TACTIC_NOTES[id] };
}

export { TACTIC_NAMES, TACTIC_NOTES };

/**
 * 本周安排。一周只能做一次 —— 这是审计抓到的漏洞修复：
 * 上一版可以同一周反复调用，连点 20 次休整就把全队体能刷到 100，
 * 周次不动、不花钱、没有任何代价。体能本来是「练还是歇」的取舍杠杆，
 * 能被免费刷满，这个取舍就不存在了。
 *
 * 代价对称性：训练 / 休整 / 球探都是「本周的决策」，决策必须稀缺才成立。
 */
export function setPlan(save, cfg, kind) {
  // 「本周安排」只在赛季中有意义：季前根本没有「周」的概念，
  // 允许它等于白送一次无比赛消耗的训练（startSeason 会清空 plan）。
  if (save.season.phase !== "season") {
    return { ok: false, why: "现在不是赛季中，没有「本周」可安排。" };
  }
  if (save.plan) {
    return { ok: false, why: `本周已经安排了「${PLAN_NAMES[save.plan] || save.plan}」，一周只能做一次决定。` };
  }
  const p = cfg?.player_model || {};
  // 训练对象 = 首发，而不是「技能前 5」：玩家想练谁，得先让他进首发。
  const starterIds = new Set(startersOf(save.club).ids);

  if (kind === "training") {
    const nx = derive(save.seed, "train", save.season.year, save.season.week);
    for (const pl of save.club.players) {
      if (!starterIds.has(pl.id)) continue;   // 替补不涨主力属性
      if (isInjured(pl)) continue;            // 伤员不练：体能冻结，也不在养伤期偷涨属性（规格 2.2）
      pl.stamina = Math.max(p.min_stamina ?? 20, pl.stamina - (p.stamina_train_loss ?? 6));

      // 成长按年龄分层。上一版不分年龄，于是一季 +8 点（一个级别的带差只有 7 点），
      // 而种子推导的对手永不成长 —— 玩家靠「每周都练」就能碾碎整个级别。
      // 现在：年青的进、当打之年的慢、老将倒退。训练值不值钱取决于阵中有没有年轻人，
      // 这正好让「签新秀」和「留老将」成为真取舍。
      const cap = Math.min(99, pl.potential ?? 99);
      const age = pl.age ?? 24;
      if (age <= 23 && pl.skill < cap) pl.skill = Math.min(cap, pl.skill + int(nx, 0, 2));
      else if (age <= 26 && pl.skill < cap) pl.skill = Math.min(cap, pl.skill + int(nx, 0, 1));
      else if (age <= 30) { /* 当打之年：基本不涨 */ }
      else pl.skill = Math.max(20, pl.skill - int(nx, 0, 1));   // 31 岁以上：练得狠反而退
    }
    pushLog(save, "本周加强训练：年轻主力涨属性，老将反而透支（到潜力上限为止）。");
  } else if (kind === "rest") {
    for (const pl of save.club.players) {
      if (isInjured(pl)) continue;            // 伤员不歇：体能冻结，复出时拿 return_stamina
      pl.stamina = Math.min(100, pl.stamina + (p.stamina_rest_gain ?? 20));
    }
    pushLog(save, "本周休整：全员体能额外回血（伤员除外，他们冻结到复出）。");
  } else if (kind === "scout") {
    save.scout = scoutRookie(save.seed, save.season.week, save.club.tier);
    pushLog(save, `球探发掘了一名新秀：${save.scout.name}（评分 ${save.scout.skill}、潜力 ${save.scout.potential}）。`);
  } else return { ok: false, why: "未知的安排" };

  save.plan = kind;
  return { ok: true };
}

/** 接受本周新秀：花钱买潜力 */
export function signRookie(save, cfg, opts = {}) {
  const r = save.scout;
  if (!r) return { ok: false, why: "本周没有新秀" };
  if (save.club.players.length >= 12) return { ok: false, why: "阵容已满（12 人）" };

  // 新秀的「要价」由球探报告给定；不传 offer 就按要价直接签（100% 成交）。
  const neg = negotiate(save, cfg, r, opts);
  if (!neg.ok) return { ok: false, why: neg.reason, verdict: neg.verdict, counter: neg.counter };

  if (save.club.money < neg.price) return { ok: false, why: `资金不够（需要 ${neg.price} 万）`, verdict: "poor" };

  save.club.money -= neg.price;
  save.club.players.push({
    ...r,
    id: `${MY_ID}-p${save.club.players.length}_${save.season.year}`,
    contract: neg.contract,
  });
  save.scout = null;
  touchLineup(save);
  pushLog(save, `签下新秀 ${r.name}：${neg.years} 年约，转会费 ${neg.price} 万，周薪 ${neg.contract.wage} 万。`);
  return { ok: true, price: neg.price, contract: neg.contract, years: neg.years };
}

export function declineRookie(save) {
  if (!save.scout) return { ok: false, why: "本周没有新秀" };
  pushLog(save, `放弃了 ${save.scout.name}。`);
  save.scout = null;
  return { ok: true };
}

/* ---------------- 市场 ---------------- */

export function marketList(save, cfg) {
  const w = save.season.week + save.season.year * 100;
  if (save.market.week !== w) {
    save.market = {
      week: w,
      players: freeAgents(save.seed, w, cfg?.market?.free_agent_pool ?? 6),
      coaches: coachMarket(save.seed, w, cfg?.coach_market?.pool ?? 4),
    };
  }
  return save.market;
}

export function buyPlayer(save, cfg, faId, opts = {}) {
  const list = marketList(save, cfg);
  const fa = list.players.find((p) => p.id === faId);
  if (!fa) return { ok: false, why: "这名球员已售出" };
  if (save.club.players.length >= 12) return { ok: false, why: "阵容已满" };

  const neg = negotiate(save, cfg, fa, opts);
  if (!neg.ok) return { ok: false, why: neg.reason, verdict: neg.verdict, counter: neg.counter };
  if (save.club.money < neg.price) return { ok: false, why: `资金不够（需要 ${neg.price} 万）`, verdict: "poor" };

  save.club.money -= neg.price;
  save.club.players.push({ ...fa, id: `${MY_ID}-buy${save.club.players.length}_${faId}`, contract: neg.contract });
  list.players = list.players.filter((p) => p.id !== faId);
  touchLineup(save);
  pushLog(save, `签下自由球员 ${fa.name}：${neg.years} 年约，转会费 ${neg.price} 万，周薪 ${neg.contract.wage} 万。`);
  return { ok: true, price: neg.price, contract: neg.contract, years: neg.years };
}

export function hireCoach(save, cfg, coachId, opts = {}) {
  const list = marketList(save, cfg);
  const c = list.coaches.find((x) => x.id === coachId);
  if (!c) return { ok: false, why: "这名教练已被聘用" };

  const neg = negotiate(save, cfg, c, opts);
  if (!neg.ok) return { ok: false, why: neg.reason, verdict: neg.verdict, counter: neg.counter };
  if (save.club.money < neg.price) return { ok: false, why: `资金不够（需要 ${neg.price} 万）`, verdict: "poor" };

  const old = save.club.coach;
  save.club.money -= neg.price;
  // 教练同样吃合同：到期后加成消失，所以「签老名帅短约」是一种租用的打法
  save.club.coach = { ...c, id: `${MY_ID}-coach`, contract: neg.contract };
  list.coaches = list.coaches.filter((x) => x.id !== coachId);
  pushLog(save, `聘下 ${c.name}（加成 +${c.bonus}）：${neg.years} 年约，聘用费 ${neg.price} 万，周薪 ${neg.contract.wage} 万。换掉了 ${old?.name || "前任"}。`);
  return { ok: true, price: neg.price, contract: neg.contract, years: neg.years };
}

export function sellPlayer(save, cfg, pid) {
  const i = save.club.players.findIndex((p) => p.id === pid);
  if (i < 0) return { ok: false, why: "没有这名球员" };
  if (save.club.players.length <= 5) return { ok: false, why: "至少留 5 人才能凑出首发" };
  const p = save.club.players[i];
  // 定价看合同剩余：剩得久说明我培养了多年、对方要接手未来；
  // 本季末到期则近乎白送（不留人就拿不到钱），所以折价求成交。
  const noise = float(derive(save.seed, "sell", pid), 0.9, 1.12);
  const price = Math.max(1, Math.round(sellPrice(p, p.contract, save.season.year, cfg) * noise));
  const left = seasonsLeft(p.contract, save.season.year);
  save.club.players.splice(i, 1);
  save.club.money += price;
  touchLineup(save);
  pushLog(save, `卖掉 ${p.name}（合同剩 ${left} 季），收回 ${price} 万。`);
  return { ok: true, price, seasonsLeft: left };
}

/* ---------------- 赛季结算 ---------------- */

/**
 * 打完整个金字塔：我的联赛逐场（要看比分），其余 126 个联赛走快速路径。
 * 实测一季约 20–40ms，不会卡。
 */
/**
 * 结算整季。opts.deterministic / opts.scores 会一路传到全金字塔的 127 个联赛
 * 和 63 组附加赛 —— 漏任何一处，审计算出的名次就混着抽样噪声。
 */
export function finishSeason(save, cfg, opts = {}) {
  const getClubFn = (tier, league, slot) => getClub(save, cfg, tier, league, slot);
  const myKey = `${save.club.tier}-${save.club.league}`;
  const detailed = new Set([myKey]);

  // 我的联赛用历史快照算出的表覆盖：22 场已经打完并记录，
  // 而整个赛季里我的阵容变过（体能、签人、卖人、教练到期），
  // 期末阵容重算等于事后改写玩家已经经历的赛季。
  // 对手之间没这个问题：他们整季阵容不变，重算必然等于当时结果。
  const override = new Map([[myKey, myTable(save, cfg, opts)]]);

  const res = playFullPyramid(getClubFn, {
    seed: save.seed, cfg, round: save.season.year, detailedKeys: detailed,
    deterministic: !!opts.deterministic, scores: opts.scores, engine: opts.engine, overrideTables: override,
  });
  if (!res.check.ok) return { ok: false, why: "守恒校验失败：" + res.check.problems.join("; ") };

  // 我的联赛的最终表
  const mine = res.flat.find((f) => f.tier === save.club.tier && f.league === save.club.league);
  const myTableFinal = mine?.table || [];
  const myRank = myTableFinal.find((r) => r.id === MY_ID)?.rank ?? null;

  // 奖金：参与保底（按名次）+ 一次性里程碑。
  // 参与保底是必需的 —— 没有它，中游队一季只有赞助和门票，会结构性亏损，
  // 那会让「不打不赢」成为最优策略。
  const tierAtEnd = save.club.tier;          // 坐标更新前的级别，奖金按它算
  const prize = seasonPrize(myRank, tierAtEnd, cfg);

  const moved = res.moves?.get(MY_ID);
  const promoted = !!moved && moved.tier < tierAtEnd;
  const relegated = !!moved && moved.tier > tierAtEnd;
  // 必须限定「晋级」：why 里「附加赛未晋级（留在次级联赛）」同样含「附加赛」三个字，
  // 用宽松匹配会让留级的人也领到 playoff_bonus。
  const viaPlayoff = !!promoted && /附加赛晋级/.test(moved.why || "");
  const champion = tierAtEnd === 1 && myRank === 1;
  const mile = milestoneBonus({ promoted, viaPlayoff, champion }, cfg);

  const bonus = prize + mile;
  save.club.money += bonus;

  // 工资结算：一周一次已在 playWeek 里扣，这里收口
  // 重组 alignment：把 next 的差异写回存档（只存与「身份即坐标」不同的部分）
  const diff = {};
  for (const [id, pos] of res.next) {
    const key = `${pos.tier}-${pos.league}-${pos.slot}`;
    const defaultId = id === MY_ID ? null : clubId(pos.tier, pos.league, pos.slot);
    if (id === MY_ID) diff[key] = MY_ID;
    else if (defaultId !== id) diff[key] = id;
  }
  save.alignment = diff;

  // 更新我的坐标与各家 overlay（只更新接触过的，避免膨胀）
  const myPos = res.next.get(MY_ID);
  if (myPos) Object.assign(save.club, myPos);
  for (const [id, pos] of res.next) {
    if (save.overlay?.[id]) Object.assign(save.overlay[id], pos);
  }

  // 球迷的季末变动：升降级与夺冠的影响比每周大一个量级。
  // 放在坐标更新之后 —— promoted/relegated 要靠新旧级别对比，
  // 但球迷本身只认标志位，不认具体级别。
  const dfans = fansSeasonDelta(save.club, cfg, { promoted, relegated, champion });
  if (dfans) applyFansChange(save.club, cfg, dfans); // 与每周同一条地板，不再硬编码 0.4
  // 势头在休赛期回归中性，否则一季连胜的余温会带到下季开局的空场判断
  save.club.form = 0;
  save.club.streak = 0;
  save.club.slump = 0;

  // 老化与退役：每季一处理。32 岁以上开始下滑，让「签年轻新秀」成为真策略
  const aged = applyAging(save, cfg);

  // 合同到期离队：必须在 applyAging 之后、年份 +1 之前
  // （leavesAfterSeason 要比对的是「刚结束的这一季」）
  const expired = expireContracts(save, cfg);

  save.season = { year: save.season.year + 1, week: 0, phase: "pre" };
  save.myResults = [];
  save.scout = null;
  save.plan = null;
  const expTxt = [...(expired.players || []), ...(expired.coach ? [expired.coach] : [])].join("；");
  pushLog(save, `第 ${save.season.year - 1} 季结束：第 ${myRank} 名${bonus ? `，奖金 ${bonus} 万` : ""}。${aged ? ` ${aged}` : ""}${expTxt ? ` 合同到期：${expTxt}` : ""}`);

    return {
    ok: true, myRank, table: myTableFinal, pyramidCheck: res.check, groups: res.groups.length,
    bonus, prize, mile, promoted, relegated, viaPlayoff, champion,
    fansDelta: dfans, fans: save.club.fans, aged, expired,
  };
}

/**
 * 合同到期：本季末到期的球员离队，教练到期则加成消失（不是自动续）。
 *
 * 和 applyAging 是两件事：退役由年龄触发、不可谈；到期由合同触发、可以重签。
 * 分开写是因为它们的玩家对策完全不同 —— 前者靠轮换阵容年龄结构，
 * 后者靠谈判台上的年限选择。
 *
 * 教练到期后俱乐部进入「无教练」状态（coach = null），战力的教练项归零。
 * 这让「租一名短约名帅」成为真实打法：便宜、即用即走，但下季开赛前必须再聘。
 */
function expireContracts(save, cfg) {
  const year = save.season.year;          // 此刻还是刚结束的那季
  const left = [];
  const kept = [];
  for (const p of save.club.players) {
    if (leavesAfterSeason(p.contract, year)) {
      left.push(`${p.name}（${p.contract.years} 年约到期，自由身离队）`);
    } else {
      kept.push(p);
    }
  }
  save.club.players = kept;

  let coachOut = null;
  if (save.club.coach && leavesAfterSeason(save.club.coach.contract, year)) {
    coachOut = `${save.club.coach.name}（合同到期，加成 +${save.club.coach.bonus} 随之消失）`;
    save.club.coach = null;
  }

  // 到期掏空后补青训到目标人数（修B：7 人 = 首发 5 + 替补 2）。
  // 上一版只补到 5 人、不留替补，实测三季内首发技能 48.4 → 38.8、年龄全 19，
  // 任何策略都滑到联赛垫底 —— 见 docs/DECISION-scout.md。
  const target = youthTarget(cfg);
  while (save.club.players.length < target) {
    const i = save.club.players.length;
    save.club.players.push(makeYouthPlayer(save, year, i, cfg));
    left.push(`从青训补进一名球员（阵容 ${i + 1}/${target}）`);
  }

  touchLineup(save);
  return { players: left, coach: coachOut };
}

/**
 * 每季老化：长一岁，过 32 岁开始掉属性，到退休年龄离队。
 *
 * 只处理我的俱乐部（overlay 里的队）：种子推导的对手不老化也不训练，
 * 他们的实力由出生级别决定。这是种子化世界的简化 —— 真要全员演化就得存全员，
 * 而玩家实际只关心自己那 11 家对手同不同意。
 */
function applyAging(save, cfg) {
  const a = cfg?.player_model?.aging || { start_age: 32, loss_min: 1, loss_max: 2, retire_age: 38 };
  const notes = [];
  const kept = [];
  for (const pl of save.club.players) {
    pl.age = (pl.age || 20) + 1;
    if (pl.age >= (a.retire_age ?? 38)) { notes.push(`${pl.name} 退役`); continue; }
    if (pl.age >= (a.start_age ?? 32)) {
      const nx = derive(save.seed, "age", save.season.year, pl.id);
      const loss = int(nx, a.loss_min ?? 1, a.loss_max ?? 2);
      pl.skill = Math.max(20, pl.skill - loss);
    }
    kept.push(pl);
  }
  // 退役掏空后补青训：与 expireContracts 共用同一个函数、同一组参数。
  // 上一版这里是 34–46、那里是 32–44，两份结构相同的代码各写一个区间 ——
  // 改一处忘另一处就会「到期补 7 人、退役补 5 人」，而且不报错。
  const yt = youthTarget(cfg);
  while (kept.length < yt) {
    kept.push(makeYouthPlayer(save, save.season.year, kept.length, cfg));
    notes.push("从青训补进一名球员");
  }
  save.club.players = kept;
  touchLineup(save);
  return notes.join("；");
}

/* ---------------- 小工具 ---------------- */

export function logEvent(save, text) { pushLog(save, text); }

function pushLog(save, text) {
  save.log = save.log || [];
  save.log.unshift({ at: new Date().toISOString(), year: save.season.year, week: save.season.week, text });
  if (save.log.length > 60) save.log.length = 60;
}

/**
 * 周薪账单：只算**合同仍在本季有效**的人。
 *
 * 用合同的 wage 而不是球员的 salary：salary 是「能力推导的基准」，
 * wage 才是「这份合同实际付多少」—— 两者的差就是年限溢价的代价。
 */
export function wageBill(save, cfg) {
  const year = save.season?.year ?? 1;
  const players = save.club.players
    .filter((p) => !p.contract || p.contract.expiresSeason >= year)
    .reduce((s, p) => s + (p.contract?.wage ?? p.salary ?? 0), 0);
  const coach = save.club.coach ? (save.club.coach.contract?.wage ?? save.club.coach.salary ?? 0) : 0;
  return Math.round(players + coach);
}

export function payWages(save, cfg) {
  const bill = wageBill(save, cfg);
  save.club.money -= bill;
  const floor = cfg?.finance?.bankruptcy_floor ?? -80;
  if (save.club.money < floor && save.club.players.length > 5) {
    // 破产保护卖谁：卖**最弱的替补**，不是最贵的球星。
    //
    // 上一版按 salary 降序取第一个，而薪水由技能推导，所以「最贵」=「最强」= 当家球星。
    // 于是形成加速退化回路：资金紧张 → 卖掉最强 → 更弱 → 输球 → 奖金与门票更少 → 再卖。
    // 实测 4 季里被破产保护卖掉 3 人，阵容永远在 7→5→补 7→再卖 5 之间打转，
    // 修B 补进来的人全部被这个回路吃掉（见 docs/DECISION-scout.md 的落地修正）。
    //
    // 现在的选择规则：先排除首发（动了首发赛季就打不了），再取技能最低者。
    // 代价依然真实 —— 缺钱会掉深度，但深度掉了球队还能竞争，不会一路滑到底。
    const starters = new Set(startersOf(save.club).ids);
    const bench = save.club.players.filter((p) => !starters.has(p.id));
    const victim = (bench.length ? bench : save.club.players)
      .slice()
      .sort((a, b) => (a.skill - b.skill) || (a.salary - b.salary) || (a.id < b.id ? -1 : 1))[0];
    if (victim && save.club.players.length > 5) {
      save.club.players = save.club.players.filter((p) => p.id !== victim.id);
      // 阵容变动后必须收拾 lineup —— 这是第 5 处改阵容的出口，上一版漏了它：
      // 破产保护卖掉球员后 lineup 仍留着失效 id，存档里就带着脏数据，
      // 虽然 startersOf 读取时会自愈，但「算的时候修」不等于「存的是干净的」。
      touchLineup(save);
      // 甩卖价：低于市场价（市场按 skill²/38 算），这是缺钱的真实代价
      const price = Math.max(1, Math.round(victim.skill * (cfg?.finance?.distress_sale_k ?? 0.9)));
      save.club.money += price;
      pushLog(save, `资金见底，被迫卖掉替补 ${victim.name}（技能 ${victim.skill}）换 ${price} 万。`);
    }
  }
  return bill;
}

export { MY_ID, START_TIER, leaguesAt, CLUBS_PER_LEAGUE, teamStrength, COUNTRY_BY_ID, coordOf, clubAt, getClub, baseClub };
