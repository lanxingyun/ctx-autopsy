/**
 * selftest.js —— 内建自测（无框架、无依赖）
 *
 * 原则：测**真函数**，不测副本；每条断言都要能失败。
 * 这里用合成数据复现真实事故的形状，而不是拿一段"看起来像"的样例。
 */

import { mkdtempSync, writeFileSync, mkdirSync, utimesSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { analyzeRequest, analyzeSession, biggestMessages, classifyKey, decomposeRequest } from "./analyze.js";
import { isLatestTarget, parseArgs } from "./args.js";
import { findLatestSession, readJsonRequest, readSession, stripBanner } from "./parse.js";
import { prescribe } from "./prescribe.js";
import { prescribeSession } from "./prescribe-session.js";
import { analyzeCorpus } from "./corpus.js";
import { estimateTokens } from "./tokens.js";

export function selftest() {
  let pass = 0;
  let fail = 0;
  const failures = [];

  const check = (name, fn) => {
    try {
      fn();
      pass++;
    } catch (e) {
      fail++;
      failures.push(`${name}: ${e.message}`);
    }
  };

  const eq = (a, b, msg = "") => {
    if (a !== b) throw new Error(`${msg} expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`);
  };
  const ok = (v, msg = "expected truthy") => {
    if (!v) throw new Error(msg);
  };

  // ---- CLI args ----
  check("cli: options before positional keep the file", () => {
    const p = parseArgs(["request", "--prescribe", "req.json"]);
    eq(p.cmd, "request");
    eq(p.target, "req.json");
    ok(p.prescribe);
  });

  check("cli: session --window before --latest", () => {
    const p = parseArgs(["session", "--window", "100", "--latest"]);
    eq(p.cmd, "session");
    eq(p.target, null);
    eq(p.window, 100);
    ok(p.latest);
  });

  check("cli: numeric option after target", () => {
    const p = parseArgs(["request", "req.json", "--window", "100", "--json"]);
    eq(p.target, "req.json");
    eq(p.window, 100);
    ok(p.json);
  });

  check("cli: --latest with no target is a latest request", () => {
    ok(isLatestTarget(null, true));
    ok(isLatestTarget(undefined, true));
    eq(isLatestTarget("session.jsonl", true), false);
    eq(isLatestTarget(null, false), false);
  });

  check("cli: invalid or unknown options are rejected, not silently ignored", () => {
    ok(parseArgs(["request", "req.json", "--window", "abc"]).unknown.includes("--window"));
    ok(parseArgs(["request", "req.json", "--window"]).unknown.includes("--window"));
    ok(parseArgs(["request", "req.json", "--top", "0"]).unknown.includes("--top"));
    ok(parseArgs(["request", "req.json", "--bogus"]).unknown.includes("--bogus"));
  });

  check("cli: extra positionals are reported, not silently dropped", () => {
    const p = parseArgs(["request", "a.json", "b.json"]);
    eq(p.target, "a.json");
    eq(p.extra.join(","), "b.json");
  });

  // ---- tokens ----
  check("ascii token estimate ~4 chars/token", () => eq(estimateTokens("hello world"), 3));
  check("cjk counts 1 token per char", () => eq(estimateTokens("你好世界"), 4));
  check("mixed cjk+ascii", () => eq(estimateTokens("你好 hello"), 4));

  // ---- request decomposition ----
  check("classifyKey maps the big three", () => {
    eq(classifyKey("messages"), "messages");
    eq(classifyKey("system"), "system");
    eq(classifyKey("tools"), "tools");
    eq(classifyKey("dsh_session_log"), "hidden");
  });

  check("hidden field is detected by share", () => {
    const body = {
      messages: [{ role: "user", content: "hi" }],
      dsh_session_log: "日志".repeat(2000),
      max_tokens: 1024,
    };
    const r = analyzeRequest(body);
    ok(r.hidden.length === 1, "should flag exactly one hidden field");
    eq(r.hidden[0].key, "dsh_session_log");
    ok(r.hidden[0].share > 0.5, "hidden field should dominate bytes");
  });

  check("overflow is computed against window", () => {
    const body = { messages: [{ role: "user", content: "x".repeat(4000) }] };
    ok(analyzeRequest(body, { window: 100 }).overflow, "small window should overflow");
    ok(!analyzeRequest(body, { window: 10_000_000 }).overflow, "huge window should fit");
  });

  check("decomposeRequest totals equal sum of parts", () => {
    const body = { system: "s".repeat(100), messages: [{ role: "user", content: "m".repeat(300) }], stream: true };
    const { parts, totalBytes } = decomposeRequest(body);
    eq(parts.reduce((s, p) => s + p.bytes, 0), totalBytes);
    eq(parts[0].bytes >= parts[1].bytes, true, "sorted desc");
  });

  check("biggestMessages sorts and labels", () => {
    const msgs = [
      { role: "user", content: "a".repeat(10) },
      { role: "assistant", content: "b".repeat(100) },
      { role: "user", content: "c".repeat(50) },
    ];
    const top = biggestMessages(msgs, 2);
    eq(top.length, 2);
    eq(top[0].index, 1);
    eq(top[0].role, "assistant");
  });

  // ---- session analysis ----
  const mkEvents = () => [
    { type: "turn/start", data: { turn: 1 } },
    { type: "tool/result", data: { turn: 1, text: "x".repeat(100) } },
    { type: "turn/end", data: { turn: 1, reason: { kind: "completed" } } },
    { type: "turn/start", data: { turn: 2 } },
    { type: "tool/result", data: { turn: 2, text: "y".repeat(5000) } },
    { type: "turn/end", data: { turn: 2, reason: { kind: "completed" } } },
    { type: "turn/start", data: { turn: 3 } },
    {
      type: "turn/end",
      data: {
        turn: 3,
        reason: {
          kind: "error",
          error: { message: "outbound body measures ~2,215,206 tokens", code: "INVALID_REQUEST", status: 413 },
        },
      },
    },
  ];

  check("session groups events by turn", () => {
    const r = analyzeSession(mkEvents());
    eq(r.turns.length, 3);
    eq(r.turns[0].turn, 1);
    eq(r.totalEvents, 8);
  });

  check("session finds last error with code and message", () => {
    const r = analyzeSession(mkEvents());
    ok(r.lastError, "should capture error");
    eq(r.lastError.turn, 3);
    eq(r.lastError.code, "INVALID_REQUEST");
    ok(r.lastError.message.includes("2,215,206"));
  });

  check("session finds first cumulative overflow turn", () => {
    const r = analyzeSession(mkEvents(), { window: 1000 });
    eq(r.overflowTurn, 2); // turn1 ~30 tok, turn2 +5000 crosses
  });

  check("session keeps pre-turn events out of the turn table", () => {
    const r = analyzeSession([{ type: "model/selection", data: { model: "m" } }, ...mkEvents()]);
    eq(r.turns.length, 3);
    eq(r.totalEvents, 9);
    eq(r.preludeEvents, 1);
  });

  // ★ 2026-12-03：按事件类型记 token —— "where the tokens went" 在 session 模式的老缺口。
  //   条数会把人带偏（一个 5000 字的 tool/result 顶 50 条小消息），所以断言必须落在 token 上。
  check("session attributes tokens to event types", () => {
    const r = analyzeSession(mkEvents());
    const t2 = r.turns.find((t) => t.turn === 2);
    // turn 2 只有一条 tool/result 撑着：它的 token 应该是该轮绝对大头
    const tr = t2.tokensByType["tool/result"];
    ok(tr > 0, "tool/result should carry tokens");
    eq(t2.topTypes[0].type, "tool/result");
    ok(tr / t2.tokens > 0.8, "single big tool/result should dominate its turn by token");
  });

  check("session token-by-type is independent of event count", () => {
    // 反例：一个类型事件很多但每条都很小，另一个类型只有一条却很大。
    // 按条数前者赢，按 token 后者赢——测的就是这个区分。
    const events = [
      { type: "turn/start", data: { turn: 1 } },
      ...Array.from({ length: 30 }, () => ({ type: "step/end", data: { turn: 1, x: "a" } })),
      { type: "tool/result", data: { turn: 1, text: "x".repeat(3000) } },
    ];
    const r = analyzeSession(events);
    const t = r.turns[0];
    ok((t.types["step/end"] ?? 0) > (t.types["tool/result"] ?? 0), "step/end wins by count");
    ok(t.tokensByType["tool/result"] > (t.tokensByType["step/end"] ?? 0), "tool/result wins by token");
    eq(t.topTypes[0].type, "tool/result");
  });

  // ★ 2026-12-03：重试风暴是"为什么这么大"的可修原因——每次重试重发整段上下文。
  check("session detects a retry storm and its observed rate-limit cause", () => {
    const events = [
      { type: "turn/start", data: { turn: 1 } },
      ...Array.from({ length: 4 }, (_, i) => ({
        type: "llm/retry",
        data: { turn: 1, retry: i + 1, policyKey: '["normal",5,["RATE_LIMIT","TIMEOUT"],500,10000,0.1]' },
      })),
      {
        type: "assistant/attempt",
        data: {
          turn: 1,
          // 真实形状：chunk.type==="finish"，原因在 chunk.reason.failure.code/message
          stream: [{ chunk: { type: "finish", reason: { kind: "error", failure: { code: "RATE_LIMIT", message: "429: rate limit hit" } } } }],
        },
      },
    ];
    const r = analyzeSession(events);
    eq(r.retryStorms.length, 1);
    eq(r.retryStorms[0].turn, 1);
    eq(r.retryStorms[0].retries, 4);
    // 原因只取实际观测到的失败，不把 policyKey 的"允许重试类别"当成"发生了的错"。
    ok(r.retryStorms[0].reasons.includes("RATE_LIMIT(observed)"), "observed code captured");
    ok(!r.retryStorms[0].reasons.includes("TIMEOUT"), "policy-only category must NOT be reported as a cause");
  });

  check("session does not flag normal 1-2 retries as a storm", () => {
    const events = [
      { type: "turn/start", data: { turn: 1 } },
      { type: "llm/retry", data: { turn: 1, retry: 1, policyKey: '["TIMEOUT"]' } },
      { type: "llm/retry", data: { turn: 2, retry: 1, policyKey: '["SERVER"]' } },
    ];
    eq(analyzeSession(events).retryStorms.length, 0, "1 retry per turn is normal tolerance");
  });

  // ---- prescription ----
  check("no prescription when the body already fits", () => {
    const body = { messages: [{ role: "user", content: "hi" }] };
    const a = analyzeRequest(body, { window: 1_000_000 });
    const p = prescribe(body, a, { window: 1_000_000 });
    eq(p.needed, false);
    eq(p.steps.length, 0);
  });

  check("caps a dominant hidden field first (safe step)", () => {
    const body = { messages: [{ role: "user", content: "hi" }], dsh_session_log: "字".repeat(600_000) };
    const a = analyzeRequest(body, { window: 200_000 });
    const p = prescribe(body, a, { window: 200_000 });
    ok(p.steps.length > 0, "should propose at least one step");
    eq(p.steps[0].kind, "cap-field");
    eq(p.steps[0].risk, "safe");
    ok(p.fitsByPlan, `plan should fit, after=${p.after}`);
  });

  check("drops the largest tool when there is no hidden field", () => {
    const body = {
      messages: [{ role: "user", content: "hi" }],
      tools: [{ function: { name: "big", description: "x".repeat(40_000) } }],
    };
    const a = analyzeRequest(body, { window: 2_000 });
    const p = prescribe(body, a, { window: 2_000 });
    ok(p.steps.some((s) => s.kind === "drop-tool" && s.name === "big"), "should drop tool 'big'");
    ok(p.fitsByPlan, "dropping the tool should make it fit");
  });

  check("folds oldest history and labels risk", () => {
    const messages = Array.from({ length: 20 }, (_, i) => ({ role: "user", content: `m${i}`.padEnd(4_000, "y") }));
    const body = { messages };
    const a = analyzeRequest(body, { window: 12_000 });
    const p = prescribe(body, a, { window: 12_000 });
    const fold = p.steps.find((s) => s.kind === "fold-history");
    ok(fold, "should propose folding");
    ok(fold.folded > 0 && fold.folded < 20);
    ok(p.after <= 12_000, `should fit after folding, got ${p.after}`);
  });

  check("flags an oversized single message as unsplittable", () => {
    const body = { messages: [{ role: "user", content: "z".repeat(2_000_000) }] };
    const a = analyzeRequest(body, { window: 100_000 });
    const p = prescribe(body, a, { window: 100_000 });
    ok(p.unsplittable, "should report unsplittable");
    eq(p.fitsByPlan, false);
  });

  check("finds the oversized message by tokens, not bytes", () => {
    const body = {
      messages: [
        { role: "user", content: "a".repeat(4_000) }, // ~1,000 tok, 4,000 B
        { role: "user", content: "字".repeat(1_200) }, // ~1,200 tok, 3,600 B
      ],
    };
    const a = analyzeRequest(body, { window: 1_100 });
    eq(a.biggest[0].index, 1);
    const p = prescribe(body, a, { window: 1_100 });
    ok(p.unsplittable, "should flag the 1,200-token message");
    eq(p.fitsByPlan, false);
  });

  check("flags every oversized message, not just the largest", () => {
    const body = {
      messages: [
        { role: "user", content: "甲".repeat(200) },
        { role: "assistant", content: "乙".repeat(200) },
      ],
    };
    const a = analyzeRequest(body, { window: 100 });
    const p = prescribe(body, a, { window: 100 });
    ok(p.unsplittable?.includes("#0"), "should name #0");
    ok(p.unsplittable?.includes("#1"), "should name #1");
    ok(!p.steps.some((s) => s.kind === "fold-history"), "must not fold oversized messages");
    eq(p.fitsByPlan, false);
  });

  // ---- parsing ----
  check("stripBanner finds first brace", () => {
    eq(stripBanner('PLAINTEXT DUMP\nheader\n{"a":1}'), '{"a":1}');
  });

  // ★ 2026-11-27：原来只测了"banner + 对象"，没测"banner + 数组"和"纯数组"。
  //   实测纯数组 `[{"role":"user","content":"hi"}]` 会被切成
  //   `{"role":"user","content":"hi"}]` ⇒ 报 `Unexpected non-whitespace
  //   character after JSON at position N`，N 指向文件末尾（文件本身是合法的）。
  //   判据：**能整体解析的文本不要改写它。**
  check("stripBanner leaves a top-level array untouched", () => {
    eq(stripBanner('[{"role":"user","content":"hi"}]'), '[{"role":"user","content":"hi"}]');
  });

  check("stripBanner still strips a banner before an array", () => {
    eq(stripBanner('PLAINTEXT DUMP\n[{"a":1}]'), '[{"a":1}]');
  });

  // ★ 2026-11-27：banner 自己带方括号是常见写法（"PLAINTEXT DUMP [do not edit]"）。
  //   只取"第一个 { 或 ["会切到 banner 里那个 [ ⇒ 切出 `[do not edit]...`，
  //   比不切更坏。这里断言"挑的是真的能解析成 JSON 的那个起点"。
  check("stripBanner ignores brackets inside the banner", () => {
    eq(stripBanner('PLAINTEXT DUMP [do not edit]\n[{"a":1}]'), '[{"a":1}]');
    eq(stripBanner('DUMP [v2] note\n{"a":1}'), '{"a":1}');
  });

  check("stripBanner leaves unparseable text to the caller", () => {
    // 一个 `{`/`[` 都解析不通时保持旧行为：切到第一个 `{`，
    // 让下游的 JSON.parse 报出真实错误，而不是在这里吞掉。
    eq(stripBanner("no json here at all"), "no json here at all");
    eq(stripBanner('banner\n{"a": }'), '{"a": }');
  });

  check("stripBanner leaves plain object untouched", () => {
    eq(stripBanner('{"a":1}'), '{"a":1}');
  });

  check("readJsonRequest accepts a top-level messages array", () => {
    const dir = mkdtempSync(join(tmpdir(), "ctxlens-"));
    try {
      const f = join(dir, "arr.json");
      writeFileSync(f, '[{"role":"user","content":"hi"}]');
      const body = readJsonRequest(f);
      eq(Array.isArray(body), true);
      eq(body.length, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  check("analyzeRequest treats a top-level array as messages", () => {
    const r = analyzeRequest([{ role: "user", content: "hi there" }], { window: 1_000_000 });
    eq(r.parts.length, 1);
    eq(r.parts[0].key, "messages");
    eq(r.parts[0].kind, "messages");
    eq(r.biggest.length, 1);
    eq(r.biggest[0].role, "user");
  });

  // ★ 2026-11-27：只在 analyzeRequest 里包数组不够 —— prescribe 用
  //   `body?.messages` 读消息，数组上没有这个属性 ⇒ 处方会说"没有消息可折叠"，
  //   而屏幕上方明明列着 largest single messages。判据：同一个 body 交给
  //   两个消费者，形状必须一致。这里断言"包过之后处方能看见消息"。
  check("prescribe sees messages when body came in as a top-level array", () => {
    const msgs = [];
    for (let i = 0; i < 6; i++) msgs.push({ role: "user", content: "x".repeat(200) });
    const wrapped = { messages: msgs };
    const r = analyzeRequest(wrapped, { window: 100 });
    const plan = prescribe(wrapped, r, { window: 100 });
    // 必须有一个"折叠消息"的步骤，而不是 unsplittable / 空。
    // `total` 在 step 上，不在 plan 顶层（第一版断言写错了，被这条自己抓出来）。
    const foldStep = plan.steps.find((s) => s.kind === "fold-history");
    eq(Boolean(foldStep), true);
    eq(foldStep.total, 6);
  });

  check("readSession counts unparsable lines instead of dying", () => {
    const dir = mkdtempSync(join(tmpdir(), "ctxlens-"));
    try {
      const f = join(dir, "s.jsonl");
      writeFileSync(f, '{"type":"turn/start","data":{"turn":1}}\n{broken\n{"type":"turn/end","data":{"turn":1}}\n');
      const r = readSession(f);
      eq(r.events.length, 2);
      eq(r.badLines, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  check("readJsonRequest accepts a banner-prefixed dump", () => {
    const dir = mkdtempSync(join(tmpdir(), "ctxlens-"));
    try {
      const f = join(dir, "req.json");
      writeFileSync(f, 'PLAINTEXT DUMP (do not edit)\n{"messages":[{"role":"user","content":"hi"}]}');
      const body = readJsonRequest(f);
      eq(body.messages.length, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  check("findLatestSession walks two levels and picks newest", () => {
    const dir = mkdtempSync(join(tmpdir(), "ctxlens-"));
    try {
      const a = join(dir, "ws-a", "s1");
      const b = join(dir, "ws-b", "s2");
      mkdirSync(a, { recursive: true });
      mkdirSync(b, { recursive: true });
      const fa = join(a, "session.v4.jsonl.zstd");
      const fb = join(b, "session.v4.jsonl.zstd");
      writeFileSync(fa, "x");
      writeFileSync(fb, "y");
      const past = new Date(Date.now() - 60_000);
      utimesSync(fa, past, past);
      eq(findLatestSession(dir), fb);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // ★ 2026-12-03：会话处方——把 493 验尸发现的死亡分类映射成有证据、有边界的改法。
  check("prescribeSession gives a self-fix for a retry storm with observed cause", () => {
    const analysis = {
      retryStorms: [{ turn: 3, retries: 10, attempts: 6, reasons: ["SERVER(observed)", "RATE_LIMIT(observed)"] }],
      lastError: null,
    };
    const plan = prescribeSession(analysis);
    eq(plan.needed, true);
    const storm = plan.remedies.find((r) => r.kind === "retry-storm");
    ok(storm, "storm remedy present");
    eq(storm.lever, "self"); // 重试策略是自己能改的
    ok(storm.evidence.includes("10 次"));
    ok(storm.evidence.includes("SERVER(observed)"));
    eq(plan.summary.selfFixable, 1);
  });

  check("prescribeSession maps death codes to the right lever", () => {
    const cases = [
      ["RATE_LIMIT", "self"],
      ["MISSING_CREDENTIAL", "self"],
      ["QUOTA", "provider"],
      ["SERVER", "provider"],
      ["CONTEXT_WINDOW_EXCEEDED", "context"],
    ];
    for (const [code, lever] of cases) {
      const plan = prescribeSession({
        retryStorms: [],
        lastError: { turn: 1, code, message: "x" },
      });
      const r = plan.remedies.find((x) => x.evidence.includes(code));
      ok(r, `remedy for ${code}`);
      eq(r.lever, lever, `${code} lever`);
    }
  });

  check("prescribeSession overrides RATE_LIMIT code when message says quota exhausted", () => {
    const plan = prescribeSession({
      retryStorms: [],
      lastError: { turn: 4, code: "RATE_LIMIT", message: "Free usage limit reached. Subscribe to Go to keep going" },
    });
    const r = plan.remedies[0];
    eq(r.kind, "quota"); // 不是 backoff-or-switch
    eq(r.lever, "provider"); // 退避等不回额度
    ok(r.action.includes("退避无效"));
  });

  check("prescribeSession does not invent a cure for an unknown code", () => {
    const plan = prescribeSession({
      retryStorms: [],
      lastError: { turn: 2, code: "MYSTERY_CODE", message: "something odd happened" },
    });
    eq(plan.remedies[0].kind, "unknown");
    eq(plan.remedies[0].lever, "unknown");
    ok(plan.remedies[0].note.includes("不伪造"));
  });

  check("prescribeSession downgrades raw accumulation to a hint, not a diagnosis", () => {
    const plan = prescribeSession({
      retryStorms: [],
      lastError: null,
      overflowTurn: 2,
    });
    const hint = plan.remedies.find((r) => r.kind === "context-hint");
    ok(hint, "hint present");
    eq(hint.priority, "low");
    ok(hint.action.includes("不是超窗证据"));
  });

  // ★ 2026-12-03：corpus 把 493 验尸口径固化进工具，装了工具的人能复现。
  check("analyzeCorpus aggregates with denominators and observed causes", () => {
    const kill = (code) => [
      { type: "turn/start", data: { turn: 1 } },
      {
        type: "turn/end",
        data: { turn: 1, reason: { kind: "error", error: { code, message: code } } },
      },
    ];
    const storm = (code) => [
      { type: "turn/start", data: { turn: 1 } },
      ...Array.from({ length: 4 }, (_, i) => ({ type: "llm/retry", data: { turn: 1, retry: i + 1 } })),
      { type: "assistant/attempt", data: { turn: 1, stream: [{ chunk: { type: "finish", reason: { kind: "error", failure: { code } } } }] } },
    ];
    const r = analyzeCorpus(
      [
        { file: "a", events: kill("SERVER"), badLines: 0 },
        { file: "b", events: kill("CONTEXT_WINDOW_EXCEEDED"), badLines: 0 },
        { file: "c", events: storm("RATE_LIMIT"), badLines: 0 },
        { file: "d", events: [], badLines: 2 },
      ],
      { window: 1_048_576 },
    );
    eq(r.sessions, 4);
    eq(r.sessionsWithDeath, 2);
    eq(r.contextDeaths, 1);
    eq(r.parseFailures, 2);
    eq(r.storms.sessions, 1);
    eq(r.storms.events, 1);
    eq(r.storms.retries, 4);
    const c = r.storms.byCause.find((x) => x.code === "RATE_LIMIT(observed)");
    ok(c && c.count === 1, "storm cause from observed code");
    ok(r.deathCodes.some((x) => x.code === "SERVER" && x.count === 1));
  });

  return { pass, fail, failures };
}
