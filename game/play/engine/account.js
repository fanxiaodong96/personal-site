/**
 * 账号与开局（v1：本地账号）
 *
 * 需求写的是「邮箱注册」。在纯静态站上能做到的边界是：
 *   ✅ 收集用户名/邮箱/俱乐部名/国籍/地区，做格式校验
 *   ✅ 存在本机 localStorage
 *   ❌ 发验证邮件、找回密码 —— 需要 SMTP 或邮件 API，密钥不能进浏览器
 *
 * 所以 v1 把「身份」拆成两半：
 *   account = 可公开的资料（用户名、俱乐部名、国籍、地区）+ 邮箱（仅作联系标识）
 *   seed    = 世界的随机种子，同时充当「密码」的角色
 *
 * 恢复方式：seed 是 12 位助记码，用户自己抄下来。丢了就是真的丢了 ——
 * 这是本地账号的诚实代价，界面上必须明说，不要假装能找回。
 * 后端部署后 /register 接上（契约见 api/README.md 第 7 行），account 结构原样搬过去，
 * 存档与前端逻辑都不用改。
 */

import { baseClub, clubId, leaguesAt, CLUBS_PER_LEAGUE } from "./world.js";
import { derive, int, pick, hash32 } from "./rng.js";
import { COUNTRY_BY_ID, regionsOf } from "./names.js";
import { autoLineup } from "./lineup.js";
import { makeContract, DEFAULT_YEARS } from "./contract.js";

export const SAVE_VERSION = 1;
export const START_TIER = 7;

/** 起始位置固定占 tier7-l0-c0：那里的「世界球队」被玩家的俱乐部取代，每级仍是 12 队。 */
export const MY_COORD = { tier: START_TIER, league: 0, slot: 0 };
export const MY_ID = "mine";

/* ---------------- 输入校验 ---------------- */

/**
 * 邮箱只做格式校验，不验证可达性（那需要发信）。
 * 刻意不用严格 RFC 正则：真实场景里过严的正则会把合法地址挡在门外，
 * 而这里邮箱本来就不承担安全职责，只是标识。
 */
export function validEmail(s) {
  return /^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$/.test(String(s || "").trim());
}

export function validUsername(s) {
  const v = String(s || "").trim();
  return v.length >= 2 && v.length <= 20 && !/[\u0000-\u001f<>]/.test(v);
}

export function validClubName(s) {
  const v = String(s || "").trim();
  return v.length >= 2 && v.length <= 24;
}

/* ---------------- 种子 ---------------- */

/**
 * 12 位助记码：去掉易混字符（0/O、1/I/L）。
 * 用 crypto.getRandomValues 而不是 Math.random —— 这是账号密钥，
 * Math.random 可被预测，同设备上两个人可能拿到同一个世界。
 */
export function newSeedCode() {
  const ALPHA = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
  const bytes = new Uint8Array(12);
  if (globalThis.crypto?.getRandomValues) globalThis.crypto.getRandomValues(bytes);
  else for (let i = 0; i < 12; i++) bytes[i] = Math.floor(Math.random() * 256);
  return Array.from(bytes, (b) => ALPHA[b % ALPHA.length]).join("");
}

/** 展示用：每 4 位加空格，抄写时不容易串行 */
export function prettySeed(code) {
  return String(code).replace(/(.{4})(?=.)/g, "$1-");
}

/* ---------------- 开局 ---------------- */

/**
 * 建一份新开局。
 *
 * @param {object} form { username, email, clubName, countryId, region }
 * @param {string} seedCode 用户的世界种子（不传则新生成）
 * @param {Function} cfgOf 取数值表（由调用方注入，避免本模块自己 fetch）
 */
export function createGame(form, seedCode, cfg) {
  const errs = [];
  if (!validUsername(form.username)) errs.push("用户名要 2–20 个字符，不能含尖括号或控制字符。");
  if (!validEmail(form.email)) errs.push("邮箱格式不对（示例：name@example.com）。v1 不发验证邮件，只作联系标识。");
  if (!validClubName(form.clubName)) errs.push("俱乐部名要 2–24 个字符。");
  if (!COUNTRY_BY_ID[form.countryId]) errs.push("请选择一个有效的国籍。");
  if (!regionsOf(form.countryId).includes(form.region)) errs.push("地区不属于所选国家。");
  if (errs.length) return { ok: false, errors: errs };

  const seed = seedCode || newSeedCode();

  // 初始 7 名球员 + 1 名主教练：从第 7 级的实力带里抽，但用玩家自己的种子
  const tpl = baseClub(seed, START_TIER, 0, 0);
  const next = derive(seed, "kickoff", form.clubName);
  const players = tpl.players.map((p, i) => ({
    ...p,
    id: `${MY_ID}-p${i}`,
    // 开局取同级原样：不 buff 也不 nerf。白手起家的难度应该体现在
    // 资金紧张、教练平庸上，而不是靠改球员属性来制造「难」。
    skill: p.skill,
  }));

  const club = {
    id: MY_ID,
    name: String(form.clubName).trim(),
    countryId: form.countryId,
    countryName: COUNTRY_BY_ID[form.countryId].name,
    region: form.region,
    tier: START_TIER,
    league: 0,
    slot: 0,
    // 接手一支球队时合同本来就不齐：每人剩余 1–3 季，到期季均匀落在 1/2/3。
    // 玩家第一屏就能看到「谁明年走」，也就有了「提前找人接班」的动机。
    //
    // 上一版先抽年限再抽「已生效年数」，到期季 = years − elapsed，
    // 结果 61% 的概率落在第 1 季（7 人全同期走人有 3.2% 概率，实测真撞上了）——
    // 开局就把阵容掏空不是体验，而是数值分布的副作用。改成直接抽「剩余季数」，
    // 分布就是均匀的 1/3 各占。
    players: players.map((p) => {
      const nx = derive(seed, "init-contract", p.id);
      const remaining = int(nx, 1, 3);            // 剩余整季数，含本季
      const c = makeContract(p.salary, remaining, 1, p, cfg);
      return { ...p, contract: c };               // signedSeason=1, expiresSeason=remaining
    }),
    // 主教练给默认两年约：开局不至于无帅可支，但第二年就要面对续约
    coach: { ...tpl.coach, id: `${MY_ID}-coach`, contract: makeContract(tpl.coach.salary, DEFAULT_YEARS, 1, tpl.coach, cfg) },
    lineup: autoLineup({ players }),
    money: cfg?.finance?.start_money ?? 120,
    // 财政三要素。fans 决定赞助与票房潜力，capacity 决定能兑现多少，
    // form/streak 驱动上座热情（势头好 → 坐得满）。
    // 只有玩家的俱乐部需要这些：对手不花钱，所以 baseClub 里不放，
    // 免得 1524 家各带三个用不上的字段、白白撑大推导成本。
    fans: cfg?.finance?.fans_initial ?? 3.0,
    capacity: cfg?.finance?.capacity_initial ?? 3.5,
    form: 0,
    streak: 0,
  };

  /**
   * alignment：坐标 → clubId。开局时只有玩家占了 t7-l0-c0，
   * 其余坐标都是「身份即坐标」，所以只存这一条差异，不存 1524 条。
   * 之后每赛季的升降级把差异累积进来。
   */
  const alignment = { [`${START_TIER}-0-0`]: MY_ID };

  return {
    ok: true,
    save: {
      version: SAVE_VERSION,
      seed,
      createdAt: new Date().toISOString(),
      account: {
        username: String(form.username).trim(),
        email: String(form.email).trim(),
        clubName: club.name,
        countryId: form.countryId,
        region: form.region,
      },
      club,
      alignment,
      season: { year: 1, week: 0, phase: "pre" }, // pre → season → playoff → off
      // 青训球员 id 的单调计数器：每次生成 +1，保证全局唯一。
      // 上一版用「当前阵容规模」拼 id，同一季内 applyAging 与 expireContracts
      // 各补一次位就会生成两个相同 id 的「复制人」，进而 lineup 掉到 4 人。
      youthSeq: 0,
      myResults: [],      // 玩家联赛已完成的场次（含比分，因为我的阵容会变，不能纯靠重算）
      scout: null,        // 本周发掘的新秀
      log: [],
    },
  };
}

/* ---------------- 坐标解析 ---------------- */

/**
 * 查某个坐标上是哪家俱乐部。
 *
 * alignment 只存差异：查不到就用「身份即坐标」的默认值。
 * 这是种子化世界能只存几十 KB 的关键 —— 1524 条映射里绝大多数是恒等的。
 */
export function clubAt(save, tier, league, slot) {
  const key = `${tier}-${league}-${slot}`;
  return save.alignment[key] || clubId(tier, league, slot);
}

/** 反查：某个 clubId 现在在哪个坐标（遍历差异表；1524 队时开销可接受） */
export function coordOf(save, id) {
  if (id === MY_ID) return { tier: save.club.tier, league: save.club.league, slot: save.club.slot };
  for (const [key, cid] of Object.entries(save.alignment)) {
    if (cid === id) {
      const [tier, league, slot] = key.split("-").map(Number);
      return { tier, league, slot };
    }
  }
  const p = /^t(\d+)-l(\d+)-c(\d+)$/.exec(id);
  return p ? { tier: +p[1], league: +p[2], slot: +p[3] } : null;
}

/**
 * 取一家俱乐部：玩家的用存档里的（可变），其余按出生坐标推导（不可变，除非有 overlay）。
 *
 * 出生坐标 = clubId 里编码的坐标 —— 这一点很重要：
 * 球队升级后换了位置，但阵容必须跟着它走，所以推导永远用出生坐标，
 * 用当前坐标会得到完全不同的球员。
 */
export function getClub(save, cfg, tier, league, slot) {
  const id = clubAt(save, tier, league, slot);
  if (id === MY_ID) return save.club;
  if (save.overlay?.[id]) return save.overlay[id];
  const born = /^t(\d+)-l(\d+)-c(\d+)$/.exec(id);
  if (!born) return null;
  return baseClub(save.seed, +born[1], +born[2], +born[3]);
}

/** 玩家联赛的坐标 */
export function myLeagueCoords(save) {
  return Array.from({ length: CLUBS_PER_LEAGUE }, (_, slot) => ({ tier: save.club.tier, league: save.club.league, slot }));
}
