/**
 * 篮球经理 · 界面层
 *
 * 只做三件事：取数值表、调控制器、画 DOM。不写任何游戏规则 ——
 * 规则全在 engine/ 与 game.js 里，那两层能被 node 脚本直接测试
 * （scripts/test-engine.mjs、scripts/test-game.mjs）。
 *
 * 渲染约定：所有文本用 textContent 写入，不用 innerHTML 拼。
 * 球员名和俱乐部名来自用户输入，混进 innerHTML 就是 XSS。
 */

import * as G from "./game.js";
import * as L from "./engine/lineup.js";
import * as K from "./engine/contract.js";
import * as FN from "./engine/finance.js";
import { isInjured, injuryWeeksLeft } from "./engine/injury.js";
import { TACTICS as TACTICS_REF } from "./engine/possession.js";
import { COUNTRY_OPTIONS, regionsOf } from "./engine/names.js";
import { MY_ID } from "./engine/account.js";

const DATA = "../data/manager.json";
const $ = (id) => document.getElementById(id);
let CFG = null;
let save = null;
let tab = "week";

/* ---------------- 启动 ---------------- */

fetch(DATA, { cache: "no-store" })
  .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`data ${r.status}`))))
  .then((d) => {
    CFG = d;
    boot();
  })
  .catch((e) => {
    $("view-register").hidden = false;
    $("r-errors").textContent =
      "读不到数值表 data/manager.json。如果是双击打开这个文件，请用本地服务器预览" +
      "（fetch 在 file:// 下会被浏览器拦掉），或直接看已发布的地址。";
    console.error(e);
  });

function boot() {
  const existing = G.store.load();
  if (existing) {
    save = existing;
    showResume(existing);
  } else {
    buildRegister();
    $("view-register").hidden = false;
  }
}

/* ---------------- 注册 ---------------- */

function buildRegister() {
  const sel = $("r-country");
  sel.replaceChildren();
  for (const c of COUNTRY_OPTIONS) {
    const o = document.createElement("option");
    o.value = c.id;
    o.textContent = c.name;
    sel.appendChild(o);
  }
  const fill = () => {
    const rs = $("r-region");
    rs.replaceChildren();
    for (const r of regionsOf(sel.value)) {
      const o = document.createElement("option");
      o.value = r;
      o.textContent = r;
      rs.appendChild(o);
    }
  };
  sel.addEventListener("change", fill);
  fill();

  $("r-go").addEventListener("click", () => {
    const r = G.begin(
      {
        username: $("r-user").value,
        email: $("r-email").value,
        clubName: $("r-club").value,
        countryId: sel.value,
        region: $("r-region").value,
      },
      CFG
    );
    if (!r.ok) {
      $("r-errors").textContent = r.errors.join("\n");
      return;
    }
    save = r.save;
    G.store.save(save);
    enterGame();
  });
}

function showResume(s) {
  $("view-resume").hidden = false;
  $("res-club").textContent = s.club.name;
  $("res-info").textContent =
    `第 ${s.season.year} 季 · 第 ${s.club.tier} 级 · ${s.club.players.length} 名球员 · 资金 ${s.club.money} 万`;
  $("res-seed").textContent = `世界种子 ${pretty(s.seed)}（抄下来才能换设备恢复）`;
  $("res-go").addEventListener("click", enterGame);
  $("res-new").addEventListener("click", () => {
    $("view-resume").hidden = true;
    buildRegister();
    $("view-register").hidden = false;
  });
}

const pretty = (code) => String(code).replace(/(.{4})(?=.)/g, "$1-");

/* ---------------- 主界面 ---------------- */

function enterGame() {
  $("view-register").hidden = true;
  $("view-resume").hidden = true;
  $("view-game").hidden = false;

  document.querySelectorAll(".gtab").forEach((b) => {
    b.addEventListener("click", () => {
      tab = b.dataset.tab;
      document.querySelectorAll(".gtab").forEach((x) => x.classList.toggle("on", x === b));
      document.querySelectorAll(".gpanel").forEach((p) => (p.hidden = p.dataset.panel !== tab));
      render();
    });
  });

  document.querySelectorAll("[data-plan]").forEach((b) => {
    b.addEventListener("click", () => {
      const r = G.setPlan(save, CFG, b.dataset.plan);
      if (!r.ok) { flash(r.why); return; }
      persist();
      render();
    });
  });

  $("g-play").addEventListener("click", () => {
    const r = G.playWeek(save, CFG);
    if (!r.ok) { flash(r.why); return; }
    persist();
    render();
    if (r.mine) { renderMatchDetail(r.mine); prependResult(r.mine); }
  });

  $("g-decline").addEventListener("click", () => {
    G.declineRookie(save);
    persist();
    render();
  });

  $("g-nextseason").addEventListener("click", () => {
    const act = $("g-nextseason").dataset.act || "start";
    if (act === "finish") {
      const res = G.finishSeason(save, CFG);
      if (!res.ok) { flash(res.why); return; }
      const row = res.table.find((r) => r.id === MY_ID);
      save.seasonDone = {
        // finishSeason 已经把 year +1，所以刚结束的那季是 year - 1
        year: save.season.year - 1,
        myRank: res.myRank,
        won: row?.won ?? 0,
        lost: row?.lost ?? 0,
        why: res.myRank === 1 ? "联赛第 1 名，升级" : res.myRank >= 11 ? "联赛第 " + res.myRank + " 名，降级" : "留级（第 10 名要去打附加赛）",
        bonus: res.bonus,
        aged: res.aged,
        checkOk: res.pyramidCheck.ok,
        groups: res.groups,
      };
      persist();
      render();
      return;
    }
    save.seasonDone = null;
    G.startSeason(save, CFG);
    persist();
    render();
  });

  $("g-expand").addEventListener("click", () => {
    const cx = FN.canExpand(save.club, CFG);
    if (!cx.ok) { lineupMsg(cx.why || "现在不能扩建"); return; }
    save.club.money -= cx.cost;
    save.club.capacity = +((Number(save.club.capacity) || 0) + cx.step).toFixed(2);
    G.logEvent(save, `扩建球场：花 ${cx.cost} 万，容量提到 ${save.club.capacity} 万座。`);
    persist();
    render();
    lineupMsg(`已扩建到 ${save.club.capacity} 万座。赞助不受影响（买的是曝光），只有门票上限提高。`);
  });

  $("g-auto").addEventListener("click", () => {
    const r = G.autoSetLineup(save, CFG);
    persist();
    render();
    lineupMsg(`已交回自动排阵，位置适配 ${(r.fit * 100).toFixed(0)}%`);
  });

  $("g-copyseed").addEventListener("click", async () => {
    try { await navigator.clipboard.writeText(save.seed); $("g-copyseed").textContent = "已复制 ✓"; }
    catch (e) { $("g-copyseed").textContent = "复制失败，请手抄"; }
    setTimeout(() => ($("g-copyseed").textContent = "复制种子"), 1600);
  });

  $("g-reset").addEventListener("click", () => {
    if (!confirm("确定重新开始？当前存档会删掉，且无法恢复。")) return;
    G.store.clear();
    location.reload();
  });

  render();
}

function persist() {
  const ok = G.store.save(save);
  $("g-save").textContent = ok
    ? `已存档 · ${new Date().toLocaleTimeString("zh-CN")}`
    : "⚠️ 没能存上（浏览器限制或空间不足），刷新会丢这一周的进度";
}

function flash(msg) {
  const el = $("g-plan-now");
  el.textContent = msg;
  el.classList.add("danger");
  setTimeout(() => el.classList.remove("danger"), 2600);
}

/* ---------------- 渲染 ---------------- */

function render() {
  const c = save.club;
  const tbl = G.myTable(save, CFG);
  const me = tbl.find((r) => r.id === MY_ID);

  $("g-club").textContent = c.name;
  $("g-owner").textContent =
    `${save.account.username} · ${c.countryName} ${c.region} · ` +
    (c.coach ? `教练 ${c.coach.name}` : "无教练（去市场聘一位，否则战力少 25% 权重）");
  $("g-league").textContent = `第 ${c.tier} 级 · 第 ${c.league + 1} 联赛`;
  $("g-season").textContent = `第 ${save.season.year} 季 · 第 ${save.season.week}/22 周`;
  $("g-money").textContent = `${c.money} 万`;
  $("g-money").className = c.money < 0 ? "danger" : "";
  $("g-wage").textContent = `${G.wageBill(save, CFG)} 万/周`;
  $("g-record").textContent = me ? `${me.won} 胜 ${me.lost} 负` : "—";
  $("g-rank").textContent = me ? `第 ${me.rank} 名` : "—";
  $("g-fans").textContent = `${(save.club.fans ?? 0).toFixed(2)} 万 · 容量 ${(save.club.capacity ?? 0).toFixed(1)} 万`;
  $("g-seed").textContent = pretty(save.seed);

  renderWeek();
  renderSquad();
  renderTable(tbl, me);
  renderMarket();
  renderLog();
}

function renderWeek() {
  const seasonOver = save.season.week >= 22;
  $("g-play").hidden = seasonOver;
  document.querySelectorAll("[data-plan]").forEach((b) => (b.disabled = seasonOver));
  $("g-seasonend").hidden = !seasonOver;

  if (seasonOver) {
    // 结算必须有显式入口：上一版把 finishSeason 放在 render() 里，而 render
    // 会被切标签与每次操作反复调用 —— 等于反复结算同一季，每调一次
    // 就往前推一年、重扣一次工资。现在它只在按钮上跑一次。
    const box = $("g-season-summary");
    box.replaceChildren();
    if (!save.seasonDone) {
      line(box, "22 周打完。点下面结算整季（全金字塔 127 个联赛一起算，约 40ms）。", "hint");
      $("g-nextseason").textContent = "结算本赛季";
      $("g-nextseason").dataset.act = "finish";
      return;
    }
    const d = save.seasonDone;
    const c = save.club;
    line(box, `第 ${d.year} 季最终：第 ${d.myRank} 名（${d.won} 胜 ${d.lost} 负）`, "");
    line(box, `${d.why} → 下季在第 ${c.tier} 级`, "");
    line(box, `奖金 ${d.bonus} 万 · 资金 ${c.money} 万 · 阵容 ${c.players.length} 人`, "");
    if (d.aged) line(box, d.aged, "hint");
    line(box, `全金字塔守恒校验：${d.checkOk ? "通过" : "失败"} · ${d.groups} 组附加赛`, "hint");
    $("g-nextseason").textContent = "开始新赛季 第 " + save.season.year + " 季";
    $("g-nextseason").dataset.act = "start";
    return;
  }

  const now = save.plan ? PLAN_TEXT[save.plan] : "还没安排本周";
  $("g-plan-now").textContent = now;

  // 对手
  const fx = G.weekFixtures(save, CFG);
  const mine = fx.find((f) => f.isMine);
  const nextBox = $("g-next");
  nextBox.replaceChildren();
  if (mine) {
    const oppId = mine.homeId === MY_ID ? mine.awayId : mine.homeId;
    const opp = oppId === MY_ID ? null : clubNameById(oppId);
    nextBox.textContent = `第 ${save.season.week + 1} 周：${mine.homeId === MY_ID ? "主场" : "客场"} vs ${opp}`;
  } else {
    nextBox.textContent = "本周没有我的比赛";
  }

  renderTactics();
  renderFinance();

  // 球探报告
  const box = $("g-scoutbox");
  box.hidden = !save.scout;
  if (save.scout) {
    const r = save.scout;
    const inner = $("g-scout");
    inner.replaceChildren();
    line(inner, `${r.name} · ${r.age} 岁 · ${r.pos} · ${cnOf(r.countryId)}`, "");
    line(inner, `当前评分 ${r.skill}，球探潜力评估 ${r.potential}（置信度 ${(r.report * 100).toFixed(0)}%）`, "hint");
    line(inner, `签约金 ${r.price} 万 · 周薪 ${r.salary} 万`, "");
    const slot = $("g-sign-slot");
    slot.replaceChildren();
    slot.appendChild(negotiateRow(r, {
      label: "谈妥并签下",
      onSign: (o) => G.signRookie(save, CFG, o),
    }));
    if (save.club.players.length >= 12) slot.firstChild.disabled = true;
  }
}

const PLAN_TEXT = { training: "本周已安排：加强训练", rest: "本周已安排：休整", scout: "本周已安排：派球探" };

function renderSquad() {
  const { ids, fit } = L.startersOf(save.club);
  $("g-fit").textContent = `${(fit * 100).toFixed(0)}%`;
  $("g-fit").className = fit < 0.95 ? "danger" : "";

  const byId = new Map(save.club.players.map((p) => [p.id, p]));
  const rep = L.lineupReport(save.club, save.club.lineup);

  // --- 首发：每个位置槽一个下拉，候选按适配度降序 ---
  const t = $("g-lineup");
  t.replaceChildren();
  head(t, ["位置槽", "首发球员", "本职", "技能", "体能", "适配", "合同", "换人"]);
  rep.forEach((r, i) => {
    const tr = t.insertRow();
    cell(tr, r.slot);
    const p0 = byId.get(r.playerId);
    const nameCell = cell(tr, r.name);
    if (isInjured(p0)) {
      // 能出现在首发行的伤员只有一种来路：健康不足 5 人被顶上（防死局规则 2.3）
      const tag = document.createElement("span");
      tag.className = "fit far";
      tag.textContent = ` 🩹带伤出战 剩${injuryWeeksLeft(p0)}周`;
      nameCell.appendChild(tag);
    }
    cell(tr, r.from || "—");
    const p = byId.get(r.playerId);
    cell(tr, p ? String(p.skill) : "—");
    cell(tr, p ? bar(p.stamina) : "—");
    const tdFit = tr.insertCell();
    const fitTag = document.createElement("span");
    fitTag.className = "fit " + r.kind;
    fitTag.textContent = r.kind === "native" ? "本职" : r.kind === "near" ? "邻近顶替" : r.kind === "far" ? "跨位硬顶" : "空缺";
    tdFit.appendChild(fitTag);

    const tdC = tr.insertCell();
    if (p?.contract) {
      const left = K.seasonsLeft(p.contract, save.season.year);
      const tag = document.createElement("span");
      tag.className = "ct" + (left <= 1 ? " expiring" : "");
      tag.textContent = `${p.contract.years} 年 · 周薪 ${p.contract.wage} · ${left <= 1 ? "本季末到期" : `剩 ${left} 季`}`;
      tdC.appendChild(tag);
    } else {
      tdC.textContent = "—";
    }

    const td = tr.insertCell();
    const sel = document.createElement("select");
    sel.setAttribute("aria-label", `${r.slot} 位置的首发人选`);
    const ph = document.createElement("option");
    ph.value = "";
    ph.textContent = "换成…";
    sel.appendChild(ph);
    for (const c of L.candidatesFor(save.club, r.slot)) {
      if (ids.includes(c.id)) continue;              // 已经在首发的不重复列
      const o = document.createElement("option");
      o.value = c.id;
      o.textContent = `${c.name}（${c.pos}→${r.slot} 适配 ${(c.fit * 100).toFixed(0)}% · 技能 ${c.skill} · 体能 ${Math.round(c.stamina)}）`;
      sel.appendChild(o);
    }
    sel.disabled = sel.options.length <= 1;
    sel.addEventListener("change", () => {
      if (!sel.value) return;
      const next = [...ids];
      next[i] = sel.value;
      const r2 = G.setLineup(save, CFG, next);
      if (!r2.ok) { lineupMsg(r2.errors.join("；")); return; }
      persist();
      render();
      lineupMsg(`已换人：${sel.options[sel.selectedIndex].text.split("（")[0]}`);
    });
    td.appendChild(sel);
  });

  // --- 替补：其余球员，可一键提上首个非本职的首发槽 ---
  const bt = $("g-bench");
  bt.replaceChildren();
  head(bt, ["球员", "位置", "年龄", "技能", "体能", "潜力", "合同周薪", "到期", ""]);
  const bench = save.club.players.filter((p) => !ids.includes(p.id)).sort((a, b) => b.skill - a.skill);
  if (!bench.length) {
    const tr = bt.insertRow();
    const td = tr.insertCell();
    td.colSpan = 8;
    td.textContent = "没有替补。阵容只有 7 人时轮换空间很小 —— 深度本身就是资产。";
  }
  for (const p of bench) {
    const tr = bt.insertRow();
    const nameC = cell(tr, p.name);
    if (isInjured(p)) {
      const tag = document.createElement("span");
      tag.className = "fit near";
      tag.textContent = ` 🩹缺 ${injuryWeeksLeft(p)} 周`;
      nameC.appendChild(tag);
    }
    cell(tr, p.pos);
    cell(tr, String(p.age));
    cell(tr, String(p.skill));
    if (isInjured(p)) {
      const tdS = cell(tr, "—");   // 冻结的体能不是决策依据（复出时重置为 return_stamina）
      tdS.className = "dim";
    } else {
      cell(tr, bar(p.stamina));
    }
    cell(tr, String(p.potential ?? "—"));
    cell(tr, `${p.contract?.wage ?? p.salary} 万`);
    const left = p.contract ? K.seasonsLeft(p.contract, save.season.year) : null;
    cell(tr, p.contract ? (left <= 1 ? "本季末" : `第 ${p.contract.expiresSeason} 季`) : "—");
    const td = tr.insertCell();
    const b = document.createElement("button");
    b.className = "sharebtn";
    b.type = "button";
    b.textContent = "提上";
    b.addEventListener("click", () => {
      // 优先替换「同位置槽里的跨位者」，其次替换适配最低的首发
      const worst = rep
        .map((r, i) => ({ i, r }))
        .filter((x) => x.r.kind !== "native")
        .sort((a2, b2) => a2.r.fit - b2.r.fit)[0];
      const target = worst ? worst.i : 0;
      const next = [...ids];
      next[target] = p.id;
      const r2 = G.setLineup(save, CFG, next);
      if (!r2.ok) { lineupMsg(r2.errors.join("；")); return; }
      persist();
      render();
      lineupMsg(`${p.name} 顶替了 ${rep[target].slot} 位上的 ${rep[target].name}`);
    });
    td.appendChild(b);

    if (save.club.players.length > 5) {
      const sb = document.createElement("button");
      sb.className = "sharebtn";
      sb.type = "button";
      sb.textContent = "卖掉";
      sb.addEventListener("click", () => {
        const r2 = G.sellPlayer(save, CFG, p.id);
        if (!r2.ok) { lineupMsg(r2.why); return; }
        persist();
        render();
        lineupMsg(`卖掉 ${p.name}，收回 ${r2.price} 万`);
      });
      td.appendChild(sb);
    }
  }

  // 首发球员也允许卖掉（卖掉后 lineup 会自愈补齐）
  const co = save.club.coach;
  $("g-coach").textContent = co
    ? `${co.name} · 加成 +${co.bonus} · ${SPEC[co.specialty] || co.specialty} · ${co.contract ? `${co.contract.years} 年约至第 ${co.contract.expiresSeason} 季` : "无合同"} · 周薪 ${co.contract?.wage ?? co.salary} 万`
    : "现任教练：无。合同到期后加成消失，需要重新聘用。";
}

/**
 * 一块谈判控件：年限、出价、成功率预览、成交按钮。
 * 三个签约点（新秀 / 自由球员 / 教练）共用，避免三处各写一套而漂移。
 *
 * 默认出价就是要价 —— 满额一次过，谈判始终是「想省钱才用」的选项，不是门槛。
 */
function negotiateRow(entity, { label, onSign }) {
  const wrap = document.createElement("div");
  wrap.className = "neg";

  const yrs = document.createElement("select");
  yrs.setAttribute("aria-label", `${entity.name} 的合同年限`);
  for (const y of K.YEARS_OPTIONS) {
    const o = document.createElement("option");
    o.value = String(y);
    const prev = K.makeContract(entity.salary ?? 1, y, save.season?.year ?? 1, entity, CFG);
    o.textContent = `${y} 年（周薪 ${prev.wage} · 至第 ${prev.expiresSeason} 季）`;
    if (y === (entity.preferredYears || K.DEFAULT_YEARS)) o.selected = true;
    yrs.appendChild(o);
  }

  const offer = document.createElement("input");
  offer.type = "number";
  offer.min = "1";
  offer.setAttribute("aria-label", `${entity.name} 的出价`);

  const info = document.createElement("span");
  info.className = "neginfo";

  const btn = document.createElement("button");
  btn.className = "button ghost";
  btn.type = "button";
  btn.textContent = label;

  const asking = K.askingPrice(entity, CFG);
  offer.value = String(asking);            // 默认满额
  offer.placeholder = `要价 ${asking}`;

  const refresh = () => {
    const pv = G.negotiatePreview(save, CFG, entity, { years: Number(yrs.value), offer: Number(offer.value), asking });
    const pct = Math.round(pv.prob * 100);
    info.textContent = pv.cooling
      ? "冷却中，下周再开口"
      : `要价 ${pv.asking} · 成交价 ${pv.price} 万 · 成功率约 ${pct}%`;
    info.className = "neginfo " + (pct >= 85 ? "hi" : pct >= 40 ? "mid" : "lo");
    btn.disabled = save.club.money < pv.price || pv.prob === 0 || pv.cooling;
  };
  yrs.addEventListener("change", refresh);
  offer.addEventListener("input", refresh);
  refresh();

  btn.addEventListener("click", () => {
    const r = onSign({ years: Number(yrs.value), offer: Number(offer.value) });
    if (!r.ok) { lineupMsg(r.why || r.reason || "没谈成"); return; }
    persist();
    render();
    lineupMsg(`${r.verdict || "成交"}：${label} 成功，转会费 ${r.price} 万、周薪 ${r.contract.wage} 万、${r.years} 年约至第 ${r.contract.expiresSeason} 季。`);
  });

  wrap.append(yrs, offer, info, btn);
  return wrap;
}/**
 * 财政面板：本周三源明细 + 上座/溢出 + 扩建决策。
 * 溢出（想看但装不下）是扩建的唯一依据，所以两处必须同屏显示。
 */
function renderFinance() {
  const c = save.club;
  const fc = FN.seasonForecast(c, CFG);
  const interest = FN.interestOf(c, CFG);
  const att = FN.attendanceOf(c, CFG);
  const want = (Number(c.fans) || 0) * interest;
  const overflow = Math.max(0, want - att);

  const t = $("g-finance");
  t.replaceChildren();
  head(t, ["来源", "本周", "一季预估", "说明"]);
  const bw = FN.broadcastWeekly(c, CFG);
  const hurt = c.players.filter(isInjured);
  const hurtWage = hurt.reduce((s, p) => s + (p.contract?.wage ?? p.salary ?? 0), 0);
  const rows = [
    ["赞助", FN.sponsorRevenue(c, CFG), fc.sponsor, `${c.fans.toFixed(2)} 万球迷 × ${CFG.finance.sponsor_rate} × 级别 ×${FN.tierMult(c.tier, CFG).toFixed(1)}`],
    ["门票", FN.ticketRevenue(c, CFG, { isHome: true }), fc.ticket, `上座 ${att.toFixed(2)} 万 × ${CFG.finance.ticket_price_base} × 级别（仅主场 11 场）`],
    ["转播分成", bw, fc.broadcast, `联赛统一分配、与战绩无关的保底：${CFG.finance.broadcast_base} 万 × 级别 ÷ 22 周。按周发是为了接住客场周的现金流缺口`],
    ["名次奖金", "—", FN.seasonPrize(6, c.tier, CFG), `季末按名次发；第 1 名另有升级奖 ${CFG.finance.promotion_bonus} 万，附加赛晋级 ${CFG.finance.playoff_bonus} 万`],
    ["工资", -wageNow(), -wageNow() * 22, `${c.players.length} 名球员 + 教练的合同周薪`],
  ];
  // 养伤小计：深度的价格标签（规格第五节 —— 让玩家看见「养着不用的人」在花多少）
  if (hurt.length) {
    rows.splice(5, 0, ["其中养伤", -hurtWage, -hurtWage * 22, `${hurt.length} 名伤员全薪照付（${hurt.map((p) => p.name).join("、")}）—— 这就是保险的费用`]);
  }
  rows.forEach(([name, week, season, note]) => {
    const tr = t.insertRow();
    cell(tr, name);
    const tdW = cell(tr, week === "—" ? "—" : `${week > 0 ? "+" : ""}${week} 万`);
    if (typeof week === "number" && week < 0) tdW.className = "danger";
    cell(tr, season === "—" ? "—" : `${season > 0 ? "+" : ""}${season} 万`);
    cell(tr, note);
  });

  // 溢出提示：扩建的唯一触发条件
  const ov = $("g-overflow");
  if (overflow > 0.05) {
    ov.textContent = `⚠️ ${overflow.toFixed(2)} 万球迷想看但球场装不下 —— 扩建后每场约多收 ${Math.round(fc.ticketGainPerGame)} 万。`;
    ov.className = "hint danger";
  } else {
    ov.textContent = `球场还有空位（想看 ${want.toFixed(2)} 万 / 容量 ${(c.capacity ?? 0).toFixed(1)} 万），暂不需要扩建。`;
    ov.className = "hint";
  }

  // 扩建按钮：成本与可行性实时反映
  const btn = $("g-expand");
  const cx = FN.canExpand(c, CFG);
  btn.textContent = cx.ok ? `扩建球场（${cx.cost} 万，+${cx.step} 万座）` : "扩建球场";
  btn.disabled = !cx.ok;
  $("g-expand-msg").textContent = cx.ok
    ? `当前容量 ${(c.capacity ?? 0).toFixed(1)} 万 → ${(c.capacity ?? 0) + cx.step} 万座。成本随现有规模递增。`
    : (cx.why || "");
}

function wageNow() { return G.wageBill(save, CFG); }
/**
 * 战术面板：四个按钮 + 一张说明表。
 * 数值直接从数值表读（clockMean/threeRate/turnoverBase），
 * 不在界面里复刻 —— 复刻就是双重定义，改了数值表界面不会跟。
 */
function renderTactics() {
  const box = $("g-tactics");
  box.replaceChildren();
  for (const id of Object.keys(G.TACTIC_NAMES)) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "button ghost" + (save.club.tactic === id ? " on" : "");
    b.textContent = G.TACTIC_NAMES[id];
    b.addEventListener("click", () => {
      const r = G.setTactic(save, CFG, id);
      if (!r.ok) { lineupMsg(r.why); return; }
      persist();
      render();
      lineupMsg(`战术已改为「${r.name}」：${r.note}`);
    });
    box.appendChild(b);
  }
  const cur = save.club.tactic || "balanced";
  $("g-tactic-now").textContent = `现任：${G.TACTIC_NAMES[cur]} —— ${G.TACTIC_NOTES[cur]}（不占本周决定位，随时可改）`;

  const t = $("g-tactic-info");
  t.replaceChildren();
  head(t, ["战术", "每回合耗时", "三分率", "失误基础", "防守系数", "说明"]);
  for (const id of Object.keys(G.TACTIC_NAMES)) {
    const d = TACTIC_DATA[id];
    if (!d) continue;
    const tr = t.insertRow();
    if (id === cur) tr.className = "me";
    cell(tr, G.TACTIC_NAMES[id]);
    cell(tr, `${d.clockMean}±${d.clockSd} 秒`);
    cell(tr, `${(d.threeRate * 100).toFixed(0)}%`);
    cell(tr, `${(d.turnoverBase * 100).toFixed(0)}%`);
    cell(tr, `×${d.defenseK.toFixed(2)}`);
    cell(tr, G.TACTIC_NOTES[id]);
  }
}

// 战术数值从引擎取（单一来源），避免在界面复刻
const TACTIC_DATA = Object.fromEntries(
  Object.keys(G.TACTIC_NAMES).map((id) => [id, TACTICS_REF[id] || {}])
);
function lineupMsg(text) {
  const el = $("g-lineup-msg");
  el.textContent = text;
  clearTimeout(el._t);
  el._t = setTimeout(() => (el.textContent = ""), 4000);
}

const SPEC = { offense: "进攻体系", defense: "防守体系", development: "球员培养", fitness: "体能训练" };

function renderTable(tbl, me) {
  $("g-table-title").textContent = `第 ${save.club.tier} 级第 ${save.club.league + 1} 联赛 · 积分榜`;
  const t = $("g-table");
  t.replaceChildren();
  head(t, ["#", "俱乐部", "赛", "胜", "负", "积分", "得分", "失分", "净胜"]);
  for (const r of tbl) {
    const tr = t.insertRow();
    if (r.id === MY_ID) tr.className = "me";
    cell(tr, String(r.rank));
    cell(tr, r.id === MY_ID ? save.club.name + " ←" : clubNameById(r.id));
    cell(tr, String(r.played));
    cell(tr, String(r.won));
    cell(tr, String(r.lost));
    cell(tr, String(r.pts));
    cell(tr, String(r.pf));
    cell(tr, String(r.pa));
    cell(tr, (r.net > 0 ? "+" : "") + r.net);
  }

  // 本周其他对阵
  const box = $("g-others");
  box.replaceChildren();
  const fx = G.weekFixtures(save, CFG);
  for (const f of fx) {
    if (f.isMine) continue;
    line(box, `${clubNameById(f.homeId)} vs ${clubNameById(f.awayId)}`, "hint");
  }
}

function renderMarket() {
  const m = G.marketList(save, CFG);

  const fa = $("g-fa");
  fa.replaceChildren();
  head(fa, ["球员", "位置", "年龄", "技能", "潜力", "周薪", "转会费", ""]);
  for (const p of m.players) {
    const tr = fa.insertRow();
    cell(tr, `${p.name} · ${cnOf(p.countryId)}`);
    cell(tr, p.pos);
    cell(tr, String(p.age));
    cell(tr, String(p.skill));
    cell(tr, String(p.potential));
    cell(tr, `${p.salary} 万`);
    cell(tr, `${p.price} 万`);
    const td = tr.insertCell();
    td.appendChild(negotiateRow(p, { label: "签", onSign: (o) => G.buyPlayer(save, CFG, p.id, o) }));
  }

  const cm = $("g-cm");
  cm.replaceChildren();
  head(cm, ["教练", "加成", "专长", "年龄", "周薪", "聘用费", ""]);
  for (const c of m.coaches) {
    const tr = cm.insertRow();
    cell(tr, `${c.name} · ${cnOf(c.countryId)}`);
    cell(tr, `+${c.bonus}`);
    cell(tr, SPEC[c.specialty] || c.specialty);
    cell(tr, String(c.age));
    cell(tr, `${c.salary} 万`);
    cell(tr, `${c.price} 万`);
    const td = tr.insertCell();
    td.appendChild(negotiateRow(c, { label: "聘", onSign: (o) => G.hireCoach(save, CFG, c.id, o) }));
  }
}

function renderLog() {
  const box = $("g-log");
  box.replaceChildren();
  for (const l of save.log || []) {
    const p = document.createElement("p");
    p.textContent = `第 ${l.year} 季 第 ${l.week} 周 · ${l.text}`;
    box.appendChild(p);
  }
  if (!box.children.length) line(box, "还没有记事", "hint");
}

/**
 * 比赛详情卡：v2 才有的信息 —— 上下半场分节、回合数、主场气氛强度、
 * 双方战术、是否加时。让玩家看得见「时钟在走」而不只是两个数字。
 */
function renderMatchDetail(m) {
  if (!m) return;
  const box = $("g-match-detail");
  box.hidden = false;
  box.replaceChildren();
  const isMine = m.homeId === "mine" || m.awayId === "mine";
  if (!isMine) return;

  const h = m.halves || [];
  const rows = [
    ["分节比分", h.length ? h.map((x, i) => `${i === 0 ? "上半场" : "下半场"} ${x.home}:${x.away}`).join(" · ") + (m.overtime ? " · 加时" : "") : `${m.homeScore}:${m.awayScore}`],
    ["总比分", `${m.homeScore} : ${m.awayScore}`],
    ["回合数", m.possessions ? `我方 ${m.possessions.home} · 对方 ${m.possessions.away}（24 秒时限下由战术决定）` : "—"],
    ["双方战术", m.homeTactic && m.awayTactic ? `${G.TACTIC_NAMES[m.homeTactic] || m.homeTactic} vs ${G.TACTIC_NAMES[m.awayTactic] || m.awayTactic}` : "—"],
    ["主场气氛", m.atmosphere != null ? `+${(m.atmosphere * 100).toFixed(2)}% 命中率（球迷规模与上座率决定，可用 home_fan_k 归零）` : "—"],
  ];
  const tbl = document.createElement("table");
  tbl.className = "gtable";
  rows.forEach(([k, v]) => {
    const tr = tbl.insertRow();
    cell(tr, k);
    cell(tr, v);
  });
  box.appendChild(tbl);
}

function prependResult(m) {
  const box = $("g-week-results");
  const p = document.createElement("p");
  const mine = m.homeId === MY_ID || m.awayId === MY_ID;
  const myScore = m.homeId === MY_ID ? m.homeScore : m.awayScore;
  const oppScore = m.homeId === MY_ID ? m.awayScore : m.homeScore;
  const oppName = m.homeId === MY_ID ? clubNameById(m.awayId) : clubNameById(m.homeId);
  p.className = myScore > oppScore ? "win" : "lose";
  p.textContent = `第 ${save.season.week} 周 ${myScore} : ${oppScore} ${oppName} ${myScore > oppScore ? "胜" : "负"}${m.overtime ? "（加时）" : ""}`;
  box.prepend(p);
  if (box.children.length > 24) box.lastChild.remove();
}

/* ---------------- DOM 小工具（全部 textContent，不拼 HTML） ---------------- */

function head(t, cols) {
  const tr = t.createTHead().insertRow();
  for (const c of cols) {
    const th = document.createElement("th");
    th.textContent = c;
    tr.appendChild(th);
  }
}
/**
 * 单元格：接受字符串或节点。
 * 上一版只认 textContent，而排阵表往里塞 bar() 返回的元素，
 * 于是渲染成 "[object HTMLSpanElement]" —— 只支持字符串就不该假装支持。
 */
function cell(tr, val) {
  const td = tr.insertCell();
  if (val instanceof Node) td.appendChild(val);
  else td.textContent = String(val ?? "");
  return td;
}
function line(box, text, cls) {
  const p = document.createElement("p");
  if (cls) p.className = cls;
  p.textContent = text;
  box.appendChild(p);
  return p;
}
function bar(v) {
  const wrap = document.createElement("span");
  wrap.className = "bar" + (v < 55 ? " low" : "");
  const fill = document.createElement("i");
  fill.style.width = Math.max(4, Math.min(100, v)) + "%";
  const txt = document.createElement("em");
  txt.textContent = String(Math.round(v));
  wrap.append(fill, txt);
  return wrap;
}

/** 把坐标 id 换成可读的俱乐部名（按需推导，不占内存） */
function clubNameById(id) {
  if (id === MY_ID) return save.club.name;
  const c = G.getClub(save, CFG, ...coordsFromId(id));
  return c ? c.name : id;
}
function coordsFromId(id) {
  const p = /^t(\d+)-l(\d+)-c(\d+)$/.exec(id);
  if (p) return [+p[1], +p[2], +p[3]];
  const pos = G.coordOf(save, id);
  return pos ? [pos.tier, pos.league, pos.slot] : [7, 0, 0];
}
function cnOf(id) {
  return (G.COUNTRY_BY_ID[id] || {}).name || id;
}
