/**
 * parse.js —— 读三种真实存在的东西
 *
 *   1) 压缩后的 agent 会话日志（jsonl.zstd，每行一个事件）
 *   2) 明文 jsonl 会话日志
 *   3) 一次请求的请求体快照（.json，可能带一段人写的前导说明）
 *
 * 为什么容错这么宽松：这些文件是"事故现场"，本来就残缺——写了一半的行、
 * 被截断的 zstd 帧、上面盖了一行 "PLAINTEXT DUMP" 的 banner。工具的价值在于
 * 从残缺里读出结论，而不是要求现场整洁。
 */

import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { zstdDecompressSync } from "node:zlib";

export function readZstd(file) {
  let raw;
  try {
    raw = zstdDecompressSync(readFileSync(file));
  } catch (e) {
    // 截断的 zstd 帧：解不出来就是解不出来，如实返回
    const err = new Error(`zstd decode failed: ${e.message}`);
    err.code = "ZSTD";
    throw err;
  }
  return raw;
}

/**
 * 去掉人写在请求体前面的一段说明（"PLAINTEXT DUMP" 之类）。
 *
 * ★ 2026-11-27 修：原来无条件切到第一个 `{`。请求体顶层是**数组**时
 *   （`[{"role":"user",...}]`，OpenAI/Anthropic 都允许直接发 messages 数组），
 *   第一个 `{` 在数组元素里 ⇒ 切出来是 `{"role":...}]` ⇒ 报
 *   `Unexpected non-whitespace character after JSON at position N`，
 *   而 N 指向文件**末尾**。文件是合法的，错在这个函数先切了一刀 ——
 *   用户会去查文件结尾，查到的是个没问题的字节。
 *
 *   判据：**能整体解析的文本不要改写它。** 先试整份，成功就原样返回；
 *   失败了才按"第一条能解析成 JSON 的起始符"切（`{` 或 `[` 都试）。
 *
 *   为什么不是"取第一个 `{` 或 `[`"：banner 里自己带方括号很常见
 *   （`PLAINTEXT DUMP [do not edit]`），取到那个 `[` 会切出更坏的文本。
 *   所以逐个候选起点试解析，取第一个真的解析得通的。
 */
export function stripBanner(text) {
  try {
    JSON.parse(text);
    return text; // 本来就是完整 JSON（含顶层数组），一个字都不动
  } catch {
    // 落到下面按 banner 处理
  }
  const re = /[[{]/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    const cand = text.slice(m.index);
    try {
      JSON.parse(cand);
      return cand;
    } catch {
      // 这个起点不是 JSON 的开头，试下一个
    }
  }
  // 一个都解析不通：保持旧行为（切到第一个 `{`），让下游报出真实错误
  const i = text.indexOf("{");
  return i <= 0 ? text : text.slice(i);
}

export function readJsonRequest(file) {
  const raw = readFileSync(file, "utf8");
  return JSON.parse(stripBanner(raw));
}

/**
 * 读会话日志。返回 { events, badLines, format }。
 * 事件形状不强求：只要求是对象，且可能有 type / seq / time / data。
 */
export function readSession(file) {
  const isZstd = file.toLowerCase().endsWith(".zstd");
  const text = isZstd ? readZstd(file).toString("utf8") : readFileSync(file, "utf8");
  const events = [];
  let badLines = 0;
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim();
    if (!t) continue;
    try {
      const o = JSON.parse(t);
      if (o && typeof o === "object") events.push(o);
      else badLines++;
    } catch {
      badLines++;
    }
  }
  return { events, badLines, format: isZstd ? "jsonl.zstd" : "jsonl" };
}

/** 读一个目录下所有会话日志（支持两层子目录），供 corpus 聚合。返回 [{file, ...readSession}] */
export function readSessionDir(root) {
  const files = [];
  // ★ 2026-12-03：会话日志有两处落点——~/.dsh/sessions/<ws>/<session>/file（深度 4），
  //   以及 ~/.dsh/profiles/<name>/sessions-isolated/<ws>/<session>/file（深度 6）。
  //   初版 cutoff=3 只扫到 335/464，把隔离 profile 下的 129 个全漏了——聚合视图
  //   会凭空少 28%。放宽到 6，和 findLatestSession 的"两层"注释区分开：那是找最新，
  //   这里是要全量，口径不同。
  const walk = (dir, depth) => {
    if (depth > 6) return;
    let names;
    try {
      names = readdirSync(dir);
    } catch {
      return;
    }
    for (const n of names) {
      const p = join(dir, n);
      let st;
      try {
        st = statSync(p);
      } catch {
        continue;
      }
      if (st.isDirectory()) walk(p, depth + 1);
      else if (n === "session.v4.jsonl.zstd" || n.endsWith(".jsonl.zstd") || n.endsWith(".jsonl")) {
        files.push(p);
      }
    }
  };
  walk(root, 0);
  return files.map((file) => ({ file, ...readSession(file) }));
}

/** 找目录下最新的会话日志（支持 <dir>/<工作区>/<会话>/file 两层） */
export function findLatestSession(root) {
  const candidates = [];
  const walk = (dir, depth) => {
    if (depth > 3) return;
    let names;
    try {
      names = readdirSync(dir);
    } catch {
      return;
    }
    for (const n of names) {
      const p = join(dir, n);
      let st;
      try {
        st = statSync(p);
      } catch {
        continue;
      }
      if (st.isDirectory()) walk(p, depth + 1);
      else if (n === "session.v4.jsonl.zstd" || n.endsWith(".jsonl.zstd")) {
        candidates.push({ file: p, mtime: st.mtimeMs });
      }
    }
  };
  walk(root, 0);
  candidates.sort((a, b) => b.mtime - a.mtime);
  return candidates[0]?.file ?? null;
}
