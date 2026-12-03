/**
 * corpus.js —— 把"一批会话"的验尸结论做成一个可复现的聚合视图
 *
 * 为什么需要：工具最有价值的发现（493 个真实死亡会话里只有 9 个死于 context/413）
 * 之前是拿一次性临时脚本跑出来的，装了工具的人复现不出来。这个模块把那次验尸
 * 的口径固化进工具本身：给定一批会话日志，输出重试风暴分布、死亡码直方图、
 * token 按事件类型的归属——每条都带分母，不报没有分母的百分比。
 *
 * 纯函数：输入是 [{file, events, badLines}]，不碰文件系统，便于自测用合成事件验证。
 */

import { analyzeSession } from "./analyze.js";

const DEATH_CONTEXT_CODES = new Set([
  "CONTEXT_WINDOW_EXCEEDED",
  "HTTP_413",
  "INVALID_REQUEST",
]);

/**
 * @param {Array<{file:string, events:object[], badLines:number}>} sessions
 * @param {{window?:number, top?:number}} opts
 */
export function analyzeCorpus(sessions, { window = 1_048_576, top = 5 } = {}) {
  const deathCodes = new Map();
  const stormCodes = new Map();
  const tokensByType = new Map();
  let stormSessions = 0;
  let totalStorms = 0;
  let totalRetries = 0;
  let parseFailures = 0;
  let contextDeaths = 0;
  let sessionsWithDeath = 0;
  let heaviestStorm = null;

  for (const s of sessions ?? []) {
    parseFailures += s.badLines ?? 0;
    const r = analyzeSession(s.events ?? [], { window, badLines: s.badLines ?? 0 });

    if (r.lastError) {
      sessionsWithDeath += 1;
      const code = String(r.lastError.code ?? "NO_CODE").toUpperCase();
      deathCodes.set(code, (deathCodes.get(code) ?? 0) + 1);
      if (DEATH_CONTEXT_CODES.has(code) || r.lastError.status === 413 || /outbound body/i.test(r.lastError.message ?? "")) {
        contextDeaths += 1;
      }
    }

    if (r.retryStorms?.length) {
      stormSessions += 1;
      for (const storm of r.retryStorms) {
        totalStorms += 1;
        totalRetries += storm.retries;
        if (!heaviestStorm || storm.retries > heaviestStorm.retries) {
          heaviestStorm = { file: s.file, turn: storm.turn, retries: storm.retries, reasons: storm.reasons };
        }
        for (const reason of storm.reasons ?? []) {
          stormCodes.set(reason, (stormCodes.get(reason) ?? 0) + 1);
        }
      }
    }

    for (const rec of r.turns) {
      for (const [type, tok] of Object.entries(rec.tokensByType ?? {})) {
        tokensByType.set(type, (tokensByType.get(type) ?? 0) + tok);
      }
    }
  }

  const toHistogram = (map) =>
    [...map.entries()]
      .map(([code, count]) => ({ code, count }))
      .sort((a, b) => b.count - a.count || a.code.localeCompare(b.code));

  const n = sessions?.length ?? 0;
  return {
    sessions: n,
    parseFailures,
    sessionsWithDeath,
    contextDeaths,
    storms: {
      sessions: stormSessions,
      events: totalStorms,
      retries: totalRetries,
      stormShare: n > 0 ? stormSessions / n : 0,
      byCause: toHistogram(stormCodes),
      heaviest: heaviestStorm,
    },
    deathCodes: toHistogram(deathCodes),
    tokensByType: toHistogram(tokensByType).slice(0, top),
    note: "分母=会话数；死亡码只取 turn/end 的最后一条 error；重试原因只取实际观测码，不取 policyKey。",
  };
}
