/**
 * 篮球经理 · 最小可玩循环
 *
 * 全部逻辑在浏览器里跑，没有后端：
 *   数据（data/clubs.json）→ 决策（安排一周）→ 模拟（打比赛）→ 存档（localStorage）
 *
 * 为什么这样可行而英语实践不行：这里没有密钥、不需要存用户产生的内容到服务器、
 * 计算量小到浏览器毫无压力。三条判据见 docs/ARCHITECTURE.md。
 */

const KEY = "bbclub:save:v1";
// 页面在 game/proto/，数据表在 game/data/：往上跳一级再进 data/
const DATA = "../data/clubs.json";

let cfg = null;
let state = null;

/* ------------------------------------------------------------------ 存取 */

/**
 * localStorage 只能存字符串，所以整份状态序列化成一个键。
 * 存之前不校验也行，但读出来一定要校验 —— 用户手改过 DevTools、或版本升级字段变了，
 * 拿脏数据跑逻辑会比没数据更难查。
 */
function save() {
  try {
    localStorage.setItem(KEY, JSON.stringify(state));
    flashSave();
  } catch (e) {
    // 隐私模式或配额满时会抛。不静默失败：告诉用户这次没存上。
    document.getElementById("saveinfo").textContent = "⚠️ 这次没能存上（浏览器限制或空间不足）。";
  }
}

function load() {
  const raw = localStorage.getItem(KEY);
  if (!raw) return null;
  try {
    const s = JSON.parse(raw);
    if (!s || !Array.isArray(s.players) || typeof s.week !== "number") return null;
    return s;
  } catch (e) {
    return null; // 脏数据直接当没有，别拿去跑逻辑
  }
}

function fresh() {
  return {
    week: 0,
    season: cfg.season,
    money: cfg.money,
    wins: 0,
    losses: 0,
    plan: null,          // 本周安排：training | rest | scout
    players: cfg.players.map((p) => ({ ...p })),
    opponents: cfg.clubs.map((c) => ({ ...c })),
    history: [],         // 每周一条，用于回看
  };
}

/* ------------------------------------------------------------------ 决策 */

document.querySelectorAll("[data-act]").forEach((b) => {
  b.addEventListener("click", () => {
    const act = b.dataset.act;

    if (act === "scout") {
      const rookie = cfg.rookies[Math.floor(Math.random() * cfg.rookies.length)];
      if (state.money < rookie.cost) {
        note("资金不够，考察不了新人。");
        return;
      }
      state.money -= rookie.cost;
      // 考察有不确定性：捡到的实际水平在标价附近浮动，这是经营感来源之一
      const skill = Math.max(40, Math.min(80, rookie.skill + rand(-6, 8)));
      state.players.push({ id: "p" + state.players.length + "_" + state.week, name: rookie.name, role: "?", skill, stamina: 85 });
      state.plan = "scout";
      note(`考察结果：${rookie.name}，实际评分 ${skill}（花了 ${rookie.cost}）。`);
    } else {
      state.plan = act;
      note(act === "training" ? "本周加强训练：属性会涨，体能有消耗。" : "本周休整：体能恢复，属性不变。");
    }

    state.week += 1;
    save();
    render();
  });
});

document.getElementById("reset").addEventListener("click", () => {
  localStorage.removeItem(KEY);
  state = fresh();
  save();
  render();
  note("已重新开始。");
});

document.getElementById("play").addEventListener("click", match);

/* ------------------------------------------------------------------ 比赛 */

function match() {
  if (!state.plan) { note("先安排本周。"); return; }

  const opp = state.opponents[state.week % state.opponents.length];

  // 我方战力 = 主力平均技能 × 体能系数。体能低于 60 时衰减明显 —— 逼你在训练和休息之间取舍
  const starters = [...state.players].sort((a, b) => b.skill - a.skill).slice(0, 5);
  const avgSkill = starters.reduce((s, p) => s + p.skill, 0) / starters.length;
  const avgStam = starters.reduce((s, p) => s + p.stamina, 0) / starters.length;
  const staminaFactor = 0.6 + 0.4 * Math.min(avgStam, 100) / 100;
  const ours = avgSkill * staminaFactor;

  const luck = rand(-8, 8);
  const scoreUs = Math.round(70 + (ours - opp.strength) * 0.6 + luck);
  const scoreThem = Math.round(70 + (opp.strength - ours) * 0.3 - luck * 0.5);
  const win = scoreUs > scoreThem;

  if (win) { state.wins += 1; state.money += 25; } else { state.losses += 1; state.money += 8; }

  // 赛后结算属性与体能：训练换属性，比赛消耗体能
  state.players.forEach((p) => {
    if (state.plan === "training") p.skill = clamp(p.skill + rand(1, 3), 30, 95);
    p.stamina = clamp(p.stamina - (win ? 12 : 18), 20, 100);
  });

  state.history.push({
    week: state.week,
    opp: opp.name,
    score: `${scoreUs}:${scoreThem}`,
    result: win ? "胜" : "负",
    plan: state.plan,
  });
  state.plan = null;
  save();
  render();

  prependLog(
    `第 ${state.week} 周 · vs ${opp.name} → ${scoreUs}:${scoreThem} ${win ? "胜" : "负"}` +
    `（我方战力 ${ours.toFixed(1)} / 对手 ${opp.strength}）` +
    (win ? " 奖金 +25" : " 安慰奖金 +8"),
    win
  );
}

/* ------------------------------------------------------------------ 渲染 */

function render() {
  const el = (id) => document.getElementById(id);
  el("club-name").textContent = "我的小俱乐部";
  el("season").textContent = `第 ${state.season} 季 · 第 ${state.week} 周`;
  el("money").textContent = `${state.money} 万`;
  el("record").textContent = `${state.wins} 胜 ${state.losses} 负`;

  const squad = el("squad");
  squad.replaceChildren();
  [...state.players]
    .sort((a, b) => b.skill - a.skill)
    .forEach((p, i) => {
      const row = document.createElement("div");
      row.className = "pl" + (i < 5 ? " starter" : "");
      row.innerHTML =
        `<span class="pn">${esc(p.name)}</span>` +
        `<span class="ps">技能 ${p.skill}</span>` +
        `<span class="pst">体能 ${p.stamina}</span>`;
      squad.appendChild(row);
    });

  const next = el("next");
  const opp = state.opponents[state.week % state.opponents.length];
  if (state.plan) {
    next.textContent = `对手：${opp.name}（战力 ${opp.strength}）· 本周已安排「${PLAN[state.plan]}」`;
    el("play").disabled = false;
  } else {
    next.textContent = "还没有安排本周计划，先在上面做一个选择。";
    el("play").disabled = true;
  }
}

const PLAN = { training: "加强训练", rest: "安排休息", scout: "考察新秀" };

function prependLog(text, win) {
  const box = document.getElementById("log");
  const p = document.createElement("p");
  p.className = win ? "win" : "lose";
  p.textContent = text;
  box.prepend(p);
}

function note(text) {
  const box = document.getElementById("log");
  const p = document.createElement("p");
  p.className = "note";
  p.textContent = text;
  box.prepend(p);
}

function flashSave() {
  const el = document.getElementById("saveinfo");
  el.textContent = `已存档 · ${new Date().toLocaleTimeString("zh-CN")} · 键 ${KEY}`;
}

/* ------------------------------------------------------------------ 启动 */

fetch(DATA, { cache: "no-store" })
  .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`data ${r.status}`))))
  .then((d) => {
    cfg = d;
    state = load() || fresh();
    if (!load()) save();       // 第一次进来就落一份，避免刷新后状态漂移
    render();
    flashSave();
  })
  .catch((e) => {
    // 本地双击打开时 fetch 会被 file:// 拦掉，这是预期行为，要给一句能懂的话而不是白屏
    document.getElementById("next").textContent =
      "读不到 data/clubs.json。如果是双击打开的这个文件，请用本地服务器预览（fetch 在 file:// 下会被浏览器拦掉），或直接看已发布的地址。";
    console.error(e);
  });

/* ------------------------------------------------------------------ 工具 */

const rand = (a, b) => Math.floor(Math.random() * (b - a + 1)) + a;
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
