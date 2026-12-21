/**
 * 确定性随机源
 *
 * 为什么不用 Math.random()：世界是种子化的（见 docs/GAME-DESIGN.md 第三节），
 * 同一支队伍的属性必须任何时候从 (seed, 坐标) 重算都得到同一个结果。
 * Math.random() 的全局状态会让「重新推导」得到不同答案，存档就废了。
 *
 * 用法：所有随机流都从 derive(seed, ...path) 开一条新的独立流，
 * 这样遍历顺序变化不会影响别处的数值。
 */

/** 字符串 → 32 位无符号整数（FNV-1a）。用来把 seed 和坐标混成一个整数种子。 */
export function hash32(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** mulberry32：小而快的 32 位 PRNG，周期足够、无状态泄漏，适合游戏级随机。 */
export function mulberry32(seedInt) {
  let a = seedInt >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * 从 seed + 路径开一条独立随机流。
 * 例：derive(seed, "club", 3, 5, 2) → 第 3 级第 5 联赛第 2 队的专属随机流
 * 路径参数可以是数字或字符串，都会稳定地序列化后参与哈希。
 */
export function derive(seed, ...path) {
  return mulberry32(hash32(String(seed) + "::" + path.join("|")));
}

/* ---------------- 基于随机流的取样工具 ----------------
 * 全部接收一个 next() 函数，而不是全局随机，保证调用方可控、可重放。
 */

/** [min, max] 闭区间整数 */
export function int(next, min, max) {
  return Math.floor(next() * (max - min + 1)) + min;
}

/** [min, max) 浮点 */
export function float(next, min, max) {
  return next() * (max - min) + min;
}

/** 从数组取一项 */
export function pick(next, arr) {
  return arr[Math.floor(next() * arr.length)];
}

/**
 * 按权重取一项。weights 与 arr 等长；权重和不必为 1。
 * 用累减而不是归一化，避免浮点误差导致越界。
 */
export function weighted(next, arr, weights) {
  let total = 0;
  for (let i = 0; i < weights.length; i++) total += weights[i];
  let r = next() * total;
  for (let i = 0; i < arr.length; i++) {
    r -= weights[i];
    if (r < 0) return arr[i];
  }
  return arr[arr.length - 1];
}

/** 近似正态（Irwin-Hall：12 个均匀分布之和），用于比赛噪声。均值 0、方差 ≈1 */
export function gauss(next) {
  let s = 0;
  for (let i = 0; i < 12; i++) s += next();
  return s - 6;
}

/** 洗牌（Fisher-Yates），原地复制后返回新数组，不改动入参 */
export function shuffle(next, arr) {
  const out = arr.slice();
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(next() * (i + 1));
    const t = out[i]; out[i] = out[j]; out[j] = t;
  }
  return out;
}

/**
 * 从数组里不重复地取 n 项。
 * n ≥ 长度时返回全部（打乱顺序），不抛错——调用方常常不确切知道池子有多大。
 */
export function sample(next, arr, n) {
  if (n >= arr.length) return shuffle(next, arr);
  return shuffle(next, arr).slice(0, n);
}
