/**
 * analyze.js —— 把"一次请求"和"一份会话日志"拆成可读的账
 *
 * 核心判断只有一句：**窗口爆掉时，钱和 token 往往不在你以为的地方。**
 * 真实事故里 2.2M token 的请求体中，messages 只占 552k，
 * 一个隐藏的 `dsh_session_log` 字段占了 1.64M —— 它不在 messages 里，
 * 所以任何"数消息"的工具都看不见它。
 *
 * 因此本文件只做两件事：
 *   1) 按**顶层字段**拆请求体（而不是只数 messages）
 *   2) 按**轮次**拆会话日志（找出从哪一轮开始失控）
 */

import { estimateTokens, estimateTokensFromBytes } from "./tokens.js";

const FOLDABLE_KINDS = new Set(["messages", "system", "tools"]);

export function classifyKey(key) {
  if (key === "messages") return "messages";
  if (key === "system" || key === "instructions") return "system";
  if (key === "tools" || key === "functions") return "tools";
  return "hidden"; // 真正的大头经常在这里
}

/** 请求体顶层字段的字节/ token 账 */
export function decomposeRequest(body) {
  const parts = [];
  let totalBytes = 0;
  let totalTokens = 0;
  for (const [key, value] of Object.entries(body ?? {})) {
    const text = typeof value === "string" ? value : JSON.stringify(value) ?? "";
    const bytes = Buffer.byteLength(text, "utf8");
    const tokens = estimateTokens(text);
    totalBytes += bytes;
    totalTokens += tokens;
    parts.push({ key, kind: classifyKey(key), bytes, tokens, value });
  }
  for (const p of parts) p.share = totalBytes > 0 ? p.bytes / totalBytes : 0;
  parts.sort((a, b) => b.bytes - a.bytes);
  return { parts, totalBytes, totalTokens };
}

/** 单条消息里最大的那几条 —— 它们通常是"压不动"的单元。按 token 排，不按字节：CJK 一字一 token，字节会低估它。 */
export function biggestMessages(messages, top = 5) {
  if (!Array.isArray(messages)) return [];
  return messages
    .map((m, i) => {
      const text = typeof m === "string" ? m : JSON.stringify(m) ?? "";
      return {
        index: i,
        role: m?.role ?? "?",
        bytes: Buffer.byteLength(text, "utf8"),
        tokens: estimateTokens(text),
      };
    })
    .sort((a, b) => b.tokens - a.tokens || b.bytes - a.bytes)
    .slice(0, top);
}

export function analyzeRequest(body, { window = 1_048_576 } = {}) {
  // ★ 2026-11-27：顶层是数组时按 messages 理解。真实 dump 里有人只存
  // `[{role,content}, ...]`（把 messages 单独截出来发给人看），
  // 这时按 `Object.entries(array)` 拆会把下标 0/1/2 当成字段名，
  // 屏幕印出 "0 — ~1 tok"，读数看着像真的、其实什么都没说。
  // 判据：**能一眼看懂的形状，就别让它走到"字段名是数字"那条路。**
  //
  // 这里再包一次是给直接调用方（自测、别的脚本）用的；CLI 路径已在
  // cmdRequest 入口包过，包两次是幂等的（{messages:[...]} 不是数组）。
  if (Array.isArray(body)) body = { messages: body };
  const { parts, totalBytes, totalTokens } = decomposeRequest(body);
  const biggest = biggestMessages(body?.messages);
  const hidden = parts.filter((p) => p.kind === "hidden" && p.share > 0.15);
  const overflow = totalTokens > window;
  return {
    window,
    totalBytes,
    totalTokens,
    overflow,
    overBy: overflow ? totalTokens - window : 0,
    parts,
    biggest,
    hidden,
    // 可折叠的部分：messages/system/tools；hidden 不参与常规压缩，只能关掉或截断
    foldableTokens: parts
      .filter((p) => FOLDABLE_KINDS.has(p.kind))
      .reduce((s, p) => s + p.tokens, 0),
  };
}

function turnOf(ev) {
  const d = ev?.data ?? {};
  const t = d.turn ?? d.turnId ?? ev?.turn ?? ev?.turnId;
  return Number.isFinite(t) ? t : null;
}

/**
 * 会话日志按轮次聚合。
 * 返回 { turns, lastError, heaviest, overflowTurn, events, badLines }
 */
export function analyzeSession(events, { window = 1_048_576, badLines = 0 } = {}) {
  const turns = new Map();
  let current = null;
  let lastError = null;
  let preludeEvents = 0;

  for (const ev of events) {
    const t = turnOf(ev);
    if (t !== null) current = t;
    // 第一轮开始前的事件（模型选择、启动日志）不归任何一轮，单独计数，
    // 否则会凭空多出一个 turn 0，把"哪一轮开始失控"算歪。
    if (current === null) {
      preludeEvents += 1;
      continue;
    }
    const turnNo = current;

    const text = JSON.stringify(ev?.data ?? ev);
    const bytes = Buffer.byteLength(text, "utf8");
    const rec = turns.get(turnNo) ?? {
      turn: turnNo,
      bytes: 0,
      tokens: 0,
      events: 0,
      types: {},
      // ★ 2026-12-03：`types` 只数事件条数，回答不了"这一轮的钱花在哪类事件上"。
      //   真实事故里 turn 3 有 1.82M tok，但 1782 个事件里是 tool/result 撑大的
      //   还是 assistant 反复重读历史撑大的，条数看不出来。按事件类型记 token，
      //   才能兑现"see where the tokens went"这句承诺。
      tokensByType: {},
    };
    const tokens = estimateTokens(text);
    rec.bytes += bytes;
    rec.tokens += tokens;
    rec.events += 1;
    const ty = ev?.type ?? "?";
    rec.types[ty] = (rec.types[ty] ?? 0) + 1;
    rec.tokensByType[ty] = (rec.tokensByType[ty] ?? 0) + tokens;
    turns.set(turnNo, rec);

    if (ev?.type === "turn/end") {
      const kind = ev?.data?.reason?.kind ?? ev?.data?.kind;
      if (kind === "error") {
        lastError = {
          turn: turnNo,
          message: ev?.data?.reason?.error?.message ?? ev?.data?.error?.message ?? "(no message)",
          code: ev?.data?.reason?.error?.code ?? ev?.data?.error?.code ?? null,
          status: ev?.data?.reason?.error?.status ?? null,
        };
      }
    }
  }

  const list = [...turns.values()].sort((a, b) => a.turn - b.turn);
  // 每轮按 token 排的前几类事件——"钱花在哪"的直接答案，条数多不等于 token 多。
  for (const rec of list) {
    rec.topTypes = Object.entries(rec.tokensByType)
      .map(([type, tokens]) => ({ type, tokens }))
      .sort((a, b) => b.tokens - a.tokens)
      .slice(0, 3);
  }

  // ★ 2026-12-03：找重试风暴——"为什么这一轮这么大"的**可修**答案。
  //   一次 429 / 上游失败触发重试，每次重试把整段上下文重新发一遍，
  //   于是 assistant/message 的 token 被反复计入。只报"80% 是 assistant 消息"
  //   是症状；报"这一轮重试了 10 次、由 429 限流触发"才指向杠杆（退避 / 少重试 / 缩小重发）。
  //   和 token 归因分开算：重试事件本身很小，但它是大 token 的**原因**。
  const retryByTurn = new Map();
  for (const ev of events) {
    const t = turnOf(ev);
    if (t === null) continue;
    const ty = ev?.type ?? "";
    const d = ev?.data ?? {};
    if (!retryByTurn.has(t)) {
      retryByTurn.set(t, { turn: t, retries: 0, attempts: 0, reasons: new Set() });
    }
    const rec = retryByTurn.get(t);
    if (ty === "llm/retry" || ty === "llm/retry-started") {
      rec.retries += 1;
      // ★ 不读 policyKey 当原因：它是**配置的重试策略**（列出所有"允许重试"的类别），
      //   不是这次实际命中的错误。真跑里它把 5 个类别全列上，看着像"5 种错都发生了"，
      //   其实是误诊。原因只取 assistant/attempt 里实际观测到的失败原文。
    } else if (ty === "assistant/attempt") {
      rec.attempts += 1;
      // 实际失败的 finish 事件：chunk.type==="finish"，原因在 chunk.reason（不是 finish.reason）。
      // 优先取结构化的 code（SERVER/RATE_LIMIT/...），再退回 message 文本兜底。
      const stream = Array.isArray(d.stream) ? d.stream : [];
      for (const s of stream) {
        const reason = s?.chunk?.type === "finish" ? s.chunk.reason : null;
        if (!reason || reason.kind !== "error") continue;
        const code = reason.failure?.code ?? reason.error?.code;
        const msg = reason.failure?.message ?? reason.error?.message ?? "";
        if (typeof code === "string" && code) {
          rec.reasons.add(code + "(observed)");
        } else if (/429|rate.?limit|限流/i.test(msg)) {
          rec.reasons.add("RATE_LIMIT(observed)");
        } else if (msg) {
          rec.reasons.add("ERROR(observed)");
        }
      }
    }
  }
  const retryStorms = [...retryByTurn.values()]
    .map((r) => ({ ...r, reasons: [...r.reasons].sort() }))
    .filter((r) => r.retries >= 3) // 1–2 次重试是正常容错；>=3 才算风暴
    .sort((a, b) => b.retries - a.retries);

  let overflowTurn = null;
  // 注意：会话日志是"累积"的，但请求体通常小于累积值——压缩会把旧历史折叠，
  // 且请求里还有日志里没有的隐藏字段。这里只报"原始累积第一次超过窗口"，
  // 作为量级提示，不作为"某次请求真的爆了"的证据。
  let acc = 0;
  const totalTokens = list.reduce((s, r) => s + r.tokens, 0);
  for (const r of list) {
    acc += r.tokens;
    if (overflowTurn === null && acc > window) overflowTurn = r.turn;
  }
  const heaviest = [...list].sort((a, b) => b.tokens - a.tokens).slice(0, 5);
  return {
    turns: list,
    heaviest,
    overflowTurn,
    totalTokens,
    lastError,
    totalEvents: events.length,
    preludeEvents,
    badLines,
    retryStorms,
  };
}

export { estimateTokens, estimateTokensFromBytes };
