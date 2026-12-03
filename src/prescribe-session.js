/**
 * prescribe-session.js —— 给会话日志的处方（不只是"报病因"）
 *
 * 为什么需要这个：request 模式的处方（cap-field / drop-tool / fold-history）
 * 只覆盖"窗口爆掉"一种死法。但 2026-12-03 对 493 个真实死亡会话的批量验尸显示：
 * 真正死于 context/413 的只有 9 个，其余死于限流 / 配额 / 凭证 / 上游错误 /
 * 重试风暴。工具过去对这些只报病因、不给改法——"验尸"做了，"处方"缺了一大半。
 *
 * 这里按**实际观测到的证据**给处方，每条都写清：证据（哪个 turn、什么 code、多少次）、
 * 动作、杠杆在哪一层（provider 配置 / 重试策略 / 凭证 / 上下文）、风险、以及
 * 这是"能自己改"还是"只能换 provider/等上游恢复"——绝不把后者伪装成前者。
 *
 * 判据：只从 analyzeSession 已经观测到的字段取证据，不从配置/策略反推"发生了什么"。
 */

// 死亡码 → 处方类。key 是 lastError.code（大写）或 message 里的关键字。
// lever 标明"谁能改"：self=自己能改的配置/流程；provider=要换供应商或等恢复；context=上下文层。
const ERROR_PLAYBOOK = {
  RATE_LIMIT: {
    kind: "backoff-or-switch",
    action: "给 429 加指数退避 + 抖动；或切到限流更宽松的 provider；降低单会话并发",
    lever: "self",
    note: "被限流是可改的流控问题，不是上下文问题——折叠历史没用",
  },
  QUOTA: {
    kind: "quota",
    action: "查账户额度/重置时间；换 provider 或降档模型；非高峰再跑",
    lever: "provider",
    note: "配额是账户级资源，工具改不了，只能换源或等重置",
  },
  ACCOUNT_QUOTA: { kind: "quota", action: "同上：查账户额度/换源/等重置", lever: "provider", note: "账户级配额" },
  PI_AI_ERROR: {
    kind: "upstream",
    action: "上游聚合错误：看原始 message 定位是哪一路 provider；切源或重试退避",
    lever: "provider",
    note: "聚合层错误，具体成因要看 message，不做单一归因",
  },
  MISSING_CREDENTIAL: {
    kind: "credential",
    action: "补齐该 provider 的 API key / 登录态，再重跑",
    lever: "self",
    note: "凭证缺失，一眼可修，别去动上下文",
  },
  AUTH: { kind: "credential", action: "重新认证 / 刷新 token", lever: "self", note: "认证失效" },
  ACCOUNT_SIGN_IN_REQUIRED: {
    kind: "credential",
    action: "需要先登录账户，登录后再跑",
    lever: "self",
    note: "登录态问题",
  },
  INVALID_REQUEST: {
    kind: "request-shape",
    action: "请求体形状非法：用 `ctx-autopsy request <body.json>` 拆字段定位超窗/坏字段",
    lever: "context",
    note: "这是 request 模式处方的入口；会话日志只能指路，改要看请求体",
  },
  CONTEXT_WINDOW_EXCEEDED: {
    kind: "context",
    action: "用 `ctx-autopsy request <body.json> --prescribe` 拿折叠/截字段的具体方案",
    lever: "context",
    note: "窗口问题要去请求体层解决",
  },
  HTTP_413: {
    kind: "context",
    action: "同上：413 = 请求体过大，去 request 模式拿处方",
    lever: "context",
    note: "请求体过大",
  },
  SERVER: {
    kind: "upstream",
    action: "上游 5xx：多为暂时故障，指数退避重试；持续失败就切源",
    lever: "provider",
    note: "上游错误，自己改不了服务端",
  },
  TRANSPORT: {
    kind: "upstream",
    action: "传输错误（fetch failed 等）：查网络/DNS/代理；退避重试",
    lever: "self",
    note: "多为本地网络到上游的链路问题",
  },
  TIMEOUT: {
    kind: "upstream",
    action: "超时：增大超时阈值或退避；长任务改流式/分批",
    lever: "self",
    note: "超时阈值可自己调",
  },
};

const STORM_LEVER = {
  kind: "retry-storm",
  action: "限制每轮重试上限 + 指数退避 + 抖动；重试时不要重发整段上下文（只补失败的那一段）",
  lever: "self",
  note: "重试重发整段上下文 → token 反复累计；杠杆在重试策略，不在压缩历史",
};

/**
 * @param {object} analysis analyzeSession() 结果
 */
export function prescribeSession(analysis) {
  const remedies = [];
  const seen = new Set();

  // 1) 重试风暴：最能"自己动手修"的一条，放最前
  const storms = Array.isArray(analysis?.retryStorms) ? analysis.retryStorms : [];
  for (const s of storms) {
    const totalRetries = s.retries;
    const reasons = Array.isArray(s.reasons) ? s.reasons : [];
    const observed = reasons.filter((r) => r.endsWith("(observed)"));
    remedies.push({
      ...STORM_LEVER,
      turn: s.turn,
      evidence: `turn ${s.turn} 重试 ${totalRetries} 次 / ${s.attempts} 次尝试` +
        (observed.length ? `；实际观测失败码 ${observed.join(", ")}` : ""),
      priority: "high",
    });
    seen.add("storm:" + s.turn);
  }

  // 2) 最后一条错误：按 code 查处方表
  const err = analysis?.lastError;
  if (err) {
    const code = String(err.code ?? "").toUpperCase();
    let play = ERROR_PLAYBOOK[code];
    const message = String(err.message ?? "");
    // ★ 2026-12-03：code 会骗人。真跑里 code=RATE_LIMIT，message 却是
    //   "Free usage limit reached ... subscribe" —— 那是配额耗尽，退避永远等不回来，
    //   必须换源/升级。判据：当 message 明说 usage/quota 用尽时，覆盖 code 的乐观处方。
    const quotaInMessage = /usage limit|quota (exhausted|reached)|subscribe|额度|配额/.test(message);
    if (code === "RATE_LIMIT" && quotaInMessage) {
      play = {
        kind: "quota",
        action: "usage/quota 已用尽（不是瞬时限流）：换 provider / 升级套餐 / 降档模型；退避无效",
        lever: "provider",
        note: "message 明确说额度用尽，code=RATE_LIMIT 是误标；别让用户白等退避",
      };
    }
    if (play) {
      remedies.push({
        ...play,
        evidence: `turn ${err.turn} 最后错误 ${code || "(no code)"}：${message.slice(0, 120)}`,
        priority: code === "RATE_LIMIT" || code === "QUOTA" || code === "ACCOUNT_QUOTA" ? "high" : "medium",
      });
    } else {
      // 没有确定的处方就不编——如实标"判不了"，指向 message 原文
      remedies.push({
        kind: "unknown",
        action: "未识别的死亡码：看 message 原文定位，不要凭猜测改配置",
        lever: "unknown",
        evidence: `turn ${err.turn} 最后错误 ${code || "(no code)"}：${String(err.message ?? "").slice(0, 160)}`,
        note: "工具不伪造它不懂的处方",
        priority: "low",
      });
    }
  }

  // 3) context 类死亡没被上面覆盖时，明确指向 request 模式（会话层改不了）
  const ctxCodes = ["CONTEXT_WINDOW_EXCEEDED", "HTTP_413", "INVALID_REQUEST"];
  const hasCtx = err && ctxCodes.includes(String(err.code ?? "").toUpperCase());
  if (!hasCtx) {
    // 单纯 token 累积超窗不是"某次请求真的爆了"的证据（analyzeSession 自己都这么说），
    // 所以这里只提示，不把它升格成"必须改上下文"。
    const overflowTurn = analysis?.overflowTurn;
    if (overflowTurn !== null && overflowTurn !== undefined) {
      remedies.push({
        kind: "context-hint",
        action: `原始累积在第 ${overflowTurn} 轮超过窗口——只是量级提示（压缩会折叠历史），不是超窗证据；真要改请跑 request 模式`,
        lever: "context",
        evidence: `第 ${overflowTurn} 轮累积首次超过窗口`,
        note: "降级为提示，不冒充诊断",
        priority: "low",
      });
    }
  }

  const selfFixable = remedies.filter((r) => r.lever === "self").length;
  const providerFixable = remedies.filter((r) => r.lever === "provider").length;
  const contextFixable = remedies.filter((r) => r.lever === "context").length;

  return {
    needed: remedies.length > 0,
    remedies,
    summary: {
      total: remedies.length,
      selfFixable,
      providerFixable,
      contextFixable,
      honestNote: "self=自己能改的配置/流程；provider=换源或等恢复；context=去 request 模式改请求体。工具只指路，不代改。",
    },
  };
}
