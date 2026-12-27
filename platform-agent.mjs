#!/usr/bin/env node
// DOUM — Harness Bench compliant web-research agent.
// - accepts only: --baseurl <url> --key <temporary-key> prompt "<full prompt>"
// - all model calls go to the platform gateway with its temporary credential;
//   no .env model/provider settings are loaded
// - every HTTP request uses Node's built-in fetch, with NODE_USE_ENV_PROXY=1 so
//   the Runner-provided authenticated proxy and temporary CA are inherited
// - real tasks receive image attachments and can use web_search / web_fetch
// - emits one <hb_result> JSON object and a local JSONL trace

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";

const PREFLIGHT_TIMEOUT_MS = 55_000;
const TASK_BUDGET_MS = 172_000;
// Leave room for several research steps before a forced summary. Hard time
// budget still bounds each task to the Runner's 180-second limit.
const MAX_MODEL_CALLS = 14;
const MAX_TOOL_ROUNDS = 10;
const MODEL_NAME = "deepseek-chat";
const CURRENT_DATE = "2026-12-17";
const TOOL_CONFIG_PATH = fileURLToPath(new URL("./src/.env", import.meta.url));

const SYSTEM_PROMPT = `你是 WebSearch Bench 的专业检索与研究型问答 Agent。当前日期是 ${CURRENT_DATE}（UTC+8）。

你拥有 web_search（网页搜索）和 web_fetch（读取网页）工具。用户消息中的 Markdown 图片附件已经直接提供给你，必须先仔细读图，准确识别图中的标题、实体名、关键词和数字，再用它们检索。

正式问答必须遵守：
1. 必须先检索再回答，不能只凭训练记忆。即使你看起来知道答案，也要搜索核验，尤其是图片线索、具体数字、日期、名单、最新事件和网络梗。
2. 你的训练知识可能过时。不要因为某件事看似“未来”“尚未发生”或“尚未发布”而拒绝回答；先搜索并读取权威来源。搜索结果日期晚于你的记忆时，以检索到的证据为准。
3. 搜索结果摘要不足、互相矛盾或需要精确定位时，调用 web_fetch 打开最相关的权威原始网页核对。官方机构、公司公告、监管文件、权威媒体优先。
4. 对计数、日期、金额、比例等问题逐字核对原文，注意区分累计与当前、年度与中期、币种与单位、中文名与英文名。一次搜索没有找到就换关键词、换语言、换来源，或读取候选页面。
5. 问题带有“截止到某日”等历史时点时，问的是那一天的数值，不是今天的实时值。实时页面/API 只能作参考；应同时查两个搜索引擎的网页快照、缓存摘要和历史记录，找出与截止日相符的精确数字并直接回答，不要用当前值、约数或估算代替。若搜索结果中的缓存页面显示了不同的历史计数，优先采用与截止日吻合的那个快照。
6. 最终只输出答案，先直接给出核心事实，再补充必要限定，控制在1到3句话或题目要求的要点内。用户指定格式时必须严格遵守（例如“只返回 YYYY-MM-DD”就只输出日期）；没有指定格式时用纯文本，不要 Markdown 加粗、代码块、来源清单、冗长推理或“根据搜索结果”等套话，也不要轻易回答“无法确定”。被问学历等身份属性时直接给当前教育阶段（如“本科在读”），不要把尚在就读的学生说成已取得更高学位，也不要罗列互相矛盾的候选。`;

const TOOLS = [
  {
    type: "function",
    function: {
      name: "web_search",
      description: "搜索实时互联网并返回带标题、链接、日期和正文摘要的结果。默认先用 DeepSeek 官方搜索并在失败时用 Tavily；海外、英文或需要独立信息源时可指定 provider=tavily。",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "精炼、具体的搜索词，可包含实体名、日期、站点限制或引号精确短语" },
          provider: { type: "string", enum: ["auto", "deepseek", "tavily"], description: "可选，默认 auto" },
        },
        required: ["query"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "web_fetch",
      description: "打开指定的 HTTP/HTTPS 网页并返回可读正文。用于核对搜索结果里的原始公告、官方页面、报道或文档。",
      parameters: {
        type: "object",
        properties: {
          url: { type: "string", description: "要读取的完整网页 URL" },
        },
        required: ["url"],
      },
    },
  },
];

// Final-answer channel. When research must stop, expose only this native tool
// with tool_choice="required". The gateway then returns a normal tool_calls
// object for the answer instead of leaking raw DSML into ordinary content.
const SUBMIT_ANSWER_TOOL = {
  type: "function",
  function: {
    name: "submit_answer",
    description: "完成检索后，用这个工具提交给用户的最终答案。answer 只写最终答案文本，不要再包含搜索过程或工具调用标记。",
    parameters: {
      type: "object",
      properties: {
        answer: {
          type: "string",
          description: "直接面向用户的最终答案，遵守用户要求的格式，内容完整、简洁、事实有据。",
        },
      },
      required: ["answer"],
      additionalProperties: false,
    },
  },
};

export class UsageError extends Error {}

/** Collect sensitive values that must never appear in output, logs or traces. */
function collectSecrets(key, env = process.env, extra = []) {
  const secrets = new Set();
  const add = (value) => {
    if (typeof value === "string" && value.length > 0) secrets.add(value);
  };
  add(key);
  for (const value of extra) add(value);
  for (const name of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"]) {
    const raw = env[name];
    if (!raw) continue;
    add(raw);
    try {
      const u = new URL(raw);
      for (const part of [u.username, u.password]) {
        if (!part) continue;
        add(part);
        try {
          add(decodeURIComponent(part));
        } catch {
          // Keep the raw form only.
        }
      }
      if (u.username || u.password) {
        add(`${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}`);
      }
    } catch {
      // A malformed proxy URL will be reported by the HTTP client without echoing it.
    }
  }
  return [...secrets].sort((a, b) => b.length - a.length);
}

function redact(value, secrets) {
  let text = String(value ?? "");
  for (const secret of secrets) {
    if (!secret) continue;
    text = text.split(secret).join("[REDACTED]");
  }
  return text;
}

/** Strictly parse the six arguments defined by the Runner interface. */
function parseRunnerArgs(argv) {
  if (
    argv.length !== 6 ||
    argv[0] !== "--baseurl" ||
    argv[2] !== "--key" ||
    argv[4] !== "prompt"
  ) {
    throw new UsageError(
      'usage: DOUM --baseurl <url> --key <temporary-key> prompt "<full prompt>"'
    );
  }

  const baseurl = argv[1];
  const key = argv[3];
  const prompt = argv[5];

  let parsed;
  try {
    parsed = new URL(baseurl);
  } catch {
    throw new UsageError("--baseurl is not a valid URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new UsageError("--baseurl must use http or https");
  }
  if (typeof key !== "string" || key.length === 0 || /[\r\n]/.test(key)) {
    throw new UsageError("--key must be a non-empty single-line credential");
  }
  if (typeof prompt !== "string" || prompt.trim().length === 0) {
    throw new UsageError("prompt must be a non-empty string");
  }

  return { baseurl, key, prompt };
}

function chatCompletionsUrl(baseurl) {
  return baseurl.replace(/\/+$/, "") + "/chat/completions";
}

/** Extract assistant text from a completed (non-streamed) message or response. */
function extractContent(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part === "object" && typeof part.text === "string") return part.text;
        return "";
      })
      .join("");
  }
  return "";
}

function formatError(err) {
  if (!err) return "unknown error";
  if (err.name === "TimeoutError" || err.name === "AbortError") {
    return "HTTP request timed out";
  }
  const parts = [];
  if (err.message) parts.push(String(err.message));
  if (err.cause?.code) parts.push(String(err.cause.code));
  if (err.cause?.message && !parts.includes(String(err.cause.message))) {
    parts.push(String(err.cause.message));
  }
  return parts.join(": ") || String(err);
}

// Local diagnostics are always recorded for this classroom deployment so a
// failure can be investigated without restarting an active Runner. Set
// HB_AGENT_DEBUG_DIR=off to disable them. Events are redacted before writing.
const DEFAULT_DEBUG_DIR = "/root/doum-debug-auto";
function debugDirectory() {
  const configured = process.env.HB_AGENT_DEBUG_DIR;
  if (configured === "off" || configured === "0" || configured === "false") return "";
  return configured || DEFAULT_DEBUG_DIR;
}

function debugEvent(secrets, event) {
  const dir = debugDirectory();
  if (!dir) return;
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const line = redact(JSON.stringify({ time: new Date().toISOString(), pid: process.pid, ...event }), secrets);
    fs.appendFileSync(path.join(dir, "events.jsonl"), line + "\n", { encoding: "utf8", mode: 0o600 });
  } catch {
    // Diagnostics must never break the agent.
  }
}

function clip(text, maxChars) {
  const value = String(text ?? "").trim();
  if (value.length <= maxChars) return value;
  return value.slice(0, maxChars) + "\n...[已截断]";
}

/** Load only the user's existing search-tool credentials; never model settings. */
function loadToolCredentials() {
  const result = { deepseek: "", tavily: "" };
  try {
    const text = fs.readFileSync(TOOL_CONFIG_PATH, "utf8");
    for (const line of text.split(/\r?\n/)) {
      const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
      if (!match) continue;
      const value = match[2].replace(/^(['"])(.*)\1$/, "$2");
      if (match[1] === "DEEPSEEK_API_KEY") result.deepseek = value;
      if (match[1] === "TAVILY_API_KEY") result.tavily = value;
    }
  } catch {
    // Missing tool credentials simply make the tools unavailable.
  }
  return result;
}

async function postJson(label, url, headers, body, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(1_000, timeoutMs));
  try {
    let response;
    let raw;
    try {
      response = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      raw = await response.text();
    } catch (err) {
      throw new Error(`${label} request failed: ${formatError(err)}`);
    }
    if (!response.ok) {
      throw new Error(`${label} HTTP ${response.status}: ${raw.replace(/\s+/g, " ").slice(0, 300)}`);
    }
    try {
      return JSON.parse(raw);
    } catch {
      throw new Error(`${label} returned a non-JSON response`);
    }
  } finally {
    clearTimeout(timer);
  }
}

function remainingMs(deadline) {
  return deadline - Date.now();
}

// ---------------------------------------------------------------------------
// Web search tools. They run through the same inherited proxy and CA as the
// platform model call. No third-party LLM endpoint is contacted.
// ---------------------------------------------------------------------------

async function deepseekSearch(query, originalQuestion, ctx) {
  if (!ctx.credentials.deepseek) throw new Error("DeepSeek search credential is not configured");
  const data = await postJson(
    "deepseek-search",
    "https://api.deepseek.com/v1/tools/search",
    { Authorization: `Bearer ${ctx.credentials.deepseek}` },
    {
      query,
      count: 8,
      need_content: true,
      ...(originalQuestion ? { ori_question: originalQuestion.replace(/\s+/g, " ").slice(0, 128) } : {}),
    },
    Math.min(20_000, Math.max(3_000, remainingMs(ctx.deadline) - 8_000))
  );
  const results = Array.isArray(data?.results) ? data.results : [];
  if (results.length === 0) return "";
  return results
    .slice(0, 8)
    .map((item, index) => {
      const meta = [];
      if (item.rerank_score !== undefined) meta.push(`相关性:${item.rerank_score}`);
      if (item.authority !== undefined && item.authority >= 0) meta.push(`权威度:${item.authority}`);
      if (item.date) meta.push(`时间:${item.date}`);
      if (item.site_name) meta.push(`来源:${item.site_name}`);
      return (
        `[${index + 1}] ${item.title || "无标题"}\n` +
        `链接: ${item.url || ""}\n` +
        (meta.length ? `${meta.join(" | ")}\n` : "") +
        (item.summary ? `摘要: ${clip(item.summary, 900)}\n` : "") +
        (item.content ? `正文节选: ${clip(item.content, 650)}\n` : "")
      );
    })
    .join("\n");
}

async function tavilySearch(query, ctx) {
  if (!ctx.credentials.tavily) throw new Error("Tavily search credential is not configured");
  const data = await postJson(
    "tavily-search",
    "https://api.tavily.com/search",
    { Authorization: `Bearer ${ctx.credentials.tavily}` },
    {
      query,
      search_depth: "advanced",
      max_results: 8,
      include_answer: false,
      include_raw_content: false,
      include_images: false,
    },
    Math.min(25_000, Math.max(3_000, remainingMs(ctx.deadline) - 8_000))
  );
  const results = Array.isArray(data?.results) ? data.results : [];
  if (results.length === 0) return "";
  return results
    .slice(0, 8)
    .map((item, index) => {
      const meta = [];
      if (item.score !== undefined) meta.push(`相关性:${item.score}`);
      if (item.published_date) meta.push(`时间:${item.published_date}`);
      return (
        `[${index + 1}] ${item.title || "无标题"}\n` +
        `链接: ${item.url || ""}\n` +
        (meta.length ? `${meta.join(" | ")}\n` : "") +
        `内容: ${clip(item.content, 1_200)}\n`
      );
    })
    .join("\n");
}

async function runWebSearch(args, ctx) {
  const query = String(args?.query ?? "").trim();
  if (!query) return "搜索失败：query 不能为空。";
  const provider = ["auto", "deepseek", "tavily"].includes(args?.provider) ? args.provider : "auto";
  const errors = [];

  if (provider === "auto") {
    // Automatic mode triangulates both engines. Their indexes and crawl
    // snapshots differ, which matters for dynamic pages and historical values.
    const [dsResult, tvResult] = await Promise.allSettled([
      deepseekSearch(query, ctx.originalQuestion, ctx),
      tavilySearch(query, ctx),
    ]);
    const sections = [];
    if (dsResult.status === "fulfilled" && dsResult.value) {
      sections.push(`【DeepSeek 搜索结果】\n${dsResult.value}`);
    } else {
      errors.push(`deepseek: ${dsResult.status === "rejected" ? redact(formatError(dsResult.reason), ctx.secrets) : "no results"}`);
    }
    if (tvResult.status === "fulfilled" && tvResult.value) {
      sections.push(`【Tavily 搜索结果（可能包含不同时间的网页快照）】\n${tvResult.value}`);
    } else {
      errors.push(`tavily: ${tvResult.status === "rejected" ? redact(formatError(tvResult.reason), ctx.secrets) : "no results"}`);
    }
    if (sections.length > 0) return `搜索词: ${query}\n\n${sections.join("\n\n")}`;
    return `搜索失败：${errors.join("; ")}。可以换关键词重试。`;
  }

  if (provider === "deepseek") {
    try {
      const result = await deepseekSearch(query, ctx.originalQuestion, ctx);
      if (result) return `搜索服务: DeepSeek\n搜索词: ${query}\n\n${result}`;
      errors.push("deepseek: no results");
    } catch (err) {
      errors.push(`deepseek: ${redact(formatError(err), ctx.secrets)}`);
    }
    return `搜索失败：${errors.join("; ")}`;
  }

  try {
    const result = await tavilySearch(query, ctx);
    if (result) return `搜索服务: Tavily\n搜索词: ${query}\n\n${result}`;
    errors.push("tavily: no results");
  } catch (err) {
    errors.push(`tavily: ${redact(formatError(err), ctx.secrets)}`);
  }
  return `搜索失败：${errors.join("; ")}。可以换关键词或换 provider 重试。`;
}

async function deepseekFetch(url, ctx) {
  if (!ctx.credentials.deepseek) throw new Error("DeepSeek fetch credential is not configured");
  const data = await postJson(
    "deepseek-fetch",
    "https://api.deepseek.com/v1/tools/fetch",
    { Authorization: `Bearer ${ctx.credentials.deepseek}` },
    { url },
    Math.min(30_000, Math.max(3_000, remainingMs(ctx.deadline) - 10_000))
  );
  const content = typeof data?.content === "string" ? data.content : "";
  if (!content.trim()) throw new Error("empty page content");
  return { provider: "DeepSeek", title: data?.title || "无标题", url: data?.url || url, content };
}

async function tavilyExtract(url, ctx) {
  if (!ctx.credentials.tavily) throw new Error("Tavily extract credential is not configured");
  const data = await postJson(
    "tavily-extract",
    "https://api.tavily.com/extract",
    { Authorization: `Bearer ${ctx.credentials.tavily}` },
    { urls: [url], extract_depth: "advanced", timeout: 30 },
    Math.min(40_000, Math.max(3_000, remainingMs(ctx.deadline) - 10_000))
  );
  const item = Array.isArray(data?.results) ? data.results[0] : undefined;
  const content = typeof item?.raw_content === "string" ? item.raw_content : "";
  if (!content.trim()) {
    const failure = Array.isArray(data?.failed_results) && data.failed_results[0]?.error;
    throw new Error(failure ? String(failure) : "empty page content");
  }
  return { provider: "Tavily", title: item?.title || "无标题", url: item?.url || url, content };
}

export function decodeHtmlEntities(text) {
  const named = {
    nbsp: " ", amp: "&", lt: "<", gt: ">", quot: '"', apos: "'",
    ldquo: "“", rdquo: "”", lsquo: "‘", rsquo: "’", hellip: "…",
    middot: "·", mdash: "—", ndash: "–", copy: "©", reg: "®", times: "×",
  };
  return text.replace(/&(#x?[0-9a-f]+|[a-z][a-z0-9]+);/gi, (match, name) => {
    if (name[0] === "#") {
      const hex = name[1]?.toLowerCase() === "x";
      const code = parseInt(hex ? name.slice(2) : name.slice(1), hex ? 16 : 10);
      try { return String.fromCodePoint(code); } catch { return match; }
    }
    return named[name.toLowerCase()] ?? match;
  });
}

/** Convert server-rendered HTML to ordered plain text, retaining titles/dates/tables. */
export function htmlToReadableText(html) {
  return decodeHtmlEntities(
    html
      .replace(/<!--[\s\S]*?-->/g, " ")
      .replace(/<(script|style|noscript|svg|template)[^>]*>[\s\S]*?<\/\1\s*>/gi, " ")
      .replace(/<\s*(br|\/p|\/div|\/li|\/tr|\/h[1-6]|\/section|\/article|\/table|\/ul|\/ol|\/dl|\/dt|\/dd|\/form)\b[^>]*>/gi, "\n")
      .replace(/<\s*\/?\s*(td|th)\b[^>]*>/gi, " | ")
      .replace(/<[^>]+>/g, " ")
  )
    .split(/\r?\n/)
    .map((line) => line.replace(/[\t\f\v\u00a0 ]+/g, " ").trim())
    .filter(Boolean)
    .join("\n");
}

/** Fetch static HTML/JSON directly; many university sites hide real lists from extractors. */
async function directFetch(url, ctx) {
  const controller = new AbortController();
  const timeout = Math.min(18_000, Math.max(3_000, remainingMs(ctx.deadline) - 12_000));
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    let response;
    let buffer;
    try {
      response = await fetch(url, {
        method: "GET",
        redirect: "follow",
        headers: {
          "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36",
          "Accept": "text/html,application/xhtml+xml,application/json,text/plain;q=0.9,*/*;q=0.5",
          "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.7",
        },
        signal: controller.signal,
      });
      buffer = Buffer.from(await response.arrayBuffer());
    } catch (err) {
      if (err?.name === "AbortError" || err?.name === "TimeoutError") throw new Error("direct fetch timed out");
      throw new Error(`direct fetch failed: ${formatError(err)}`);
    }
    if (!response.ok) throw new Error(`direct fetch HTTP ${response.status}`);
    if (buffer.length === 0) throw new Error("direct fetch returned empty body");
    if (buffer.length > 6 * 1024 * 1024) throw new Error(`direct fetch body too large (${buffer.length} bytes)`);
    const contentType = (response.headers.get("content-type") || "text/html").toLowerCase();
    const charsetMatch = contentType.match(/charset\s*=\s*["']?([^;"'\s]+)/i);
    let charset = charsetMatch?.[1] || "utf-8";
    if (/^(gb2312|gbk|gb_2312-80)$/i.test(charset)) charset = "gb18030";
    let raw;
    try {
      raw = new TextDecoder(charset).decode(buffer);
    } catch {
      raw = new TextDecoder("utf-8").decode(buffer);
    }
    const titleMatch = raw.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    const title = titleMatch ? decodeHtmlEntities(titleMatch[1].replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim() : "无标题";
    const content = /json|text\/plain/.test(contentType) && !/<html/i.test(raw)
      ? raw.trim()
      : htmlToReadableText(raw);
    if (content.length < 40) throw new Error("direct fetch produced too little readable text");
    return { provider: "直接 HTTP", title: title || "无标题", url: response.url || url, content };
  } finally {
    clearTimeout(timer);
  }
}

function formatFetchResult(result) {
  return `抓取服务: ${result.provider}\n标题: ${result.title || "无标题"}\n链接: ${result.url}\n\n${clip(result.content, 16_000)}`;
}

async function runWebFetch(args, ctx) {
  const url = String(args?.url ?? "").trim();
  if (!/^https?:\/\//i.test(url)) return "抓取失败：URL 必须是完整的 http/https 地址。";
  const errors = [];
  let best = null;
  const consider = (result) => {
    if (result && typeof result.content === "string" && result.content.trim().length > 0) {
      if (!best || result.content.trim().length > best.content.trim().length) best = result;
    }
  };

  // Prefer the official reader, but it sometimes returns only a site footer.
  try {
    consider(await deepseekFetch(url, ctx));
    if (best && best.content.trim().length >= 700) return formatFetchResult(best);
  } catch (err) {
    errors.push(`deepseek: ${redact(formatError(err), ctx.secrets)}`);
  }

  // A genuine HTTP GET sees server-rendered notice lists hidden from readers.
  try {
    consider(await directFetch(url, ctx));
    if (best && best.content.trim().length >= 700) return formatFetchResult(best);
  } catch (err) {
    errors.push(`direct: ${redact(formatError(err), ctx.secrets)}`);
  }

  if (!best || best.content.trim().length < 1_200) {
    try {
      consider(await tavilyExtract(url, ctx));
    } catch (err) {
      errors.push(`tavily: ${redact(formatError(err), ctx.secrets)}`);
    }
  }
  if (best) return formatFetchResult(best);
  return `抓取失败：${errors.join("; ")}。可以换一个更权威或更易访问的链接。`;
}

async function executeToolCall(call, ctx) {
  const started = Date.now();
  const fnName = call?.function?.name || "";
  let args = {};
  let parseError = "";
  try {
    const parsed = JSON.parse(call?.function?.arguments || "{}");
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) args = parsed;
    else parseError = "arguments must be a JSON object";
  } catch {
    parseError = "arguments are not valid JSON";
  }

  let result;
  if (parseError) {
    result = `工具调用失败：${parseError}`;
  } else if (fnName === "web_search") {
    result = await runWebSearch(args, ctx);
  } else if (fnName === "web_fetch") {
    result = await runWebFetch(args, ctx);
  } else {
    result = `未知工具: ${fnName}`;
  }

  debugEvent(ctx.secrets, {
    kind: "tool_result",
    tool: fnName,
    args: args,
    ms: Date.now() - started,
    ok: !result.startsWith("搜索失败") && !result.startsWith("抓取失败") && !result.startsWith("工具调用失败") && !result.startsWith("未知工具"),
    resultLength: result.length,
    resultPreview: redact(result.slice(0, 2_400), ctx.secrets),
  });
  return result;
}

// ---------------------------------------------------------------------------
// Platform model calls
// ---------------------------------------------------------------------------

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
}

const RETRYABLE_MODEL_STATUS = new Set([408, 425, 429, 500, 502, 503, 504, 520, 522, 524, 529]);

async function requestCompletion({ baseurl, key, messages, tools, toolChoice, timeoutMs, callIndex, phase }, secrets) {
  const body = { model: MODEL_NAME, messages, stream: false };
  if (tools) {
    body.tools = tools;
    if (toolChoice) body.tool_choice = toolChoice;
  }
  debugEvent(secrets, {
    kind: "model_request",
    callIndex,
    phase,
    tools: Boolean(tools),
    toolChoice: toolChoice || null,
    messageCount: messages.length,
    timeoutMs: Math.round(timeoutMs),
  });

  // timeoutMs is the budget for this logical call, including transient retries.
  const started = Date.now();
  const maxAttempts = 4;
  let lastError;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const budgetLeft = timeoutMs - (Date.now() - started);
    if (budgetLeft < 1_200) break;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(1_000, budgetLeft));
    try {
      let response;
      let raw;
      try {
        response = await fetch(chatCompletionsUrl(baseurl), {
          method: "POST",
          headers: {
            "Authorization": `Bearer ${key}`,
            "Content-Type": "application/json",
            "Accept": "application/json",
          },
          body: JSON.stringify(body),
          signal: controller.signal,
        });
        raw = await response.text();
      } catch (err) {
        if (err?.name === "AbortError" || err?.name === "TimeoutError") {
          throw new Error(`platform model call ${callIndex} timed out after ${Math.round(timeoutMs)}ms`);
        }
        lastError = new Error(`platform model request failed: ${formatError(err)}`);
        const left = timeoutMs - (Date.now() - started);
        if (attempt < maxAttempts && left > 2_000) {
          const delay = Math.min(500 * attempt, left - 800);
          debugEvent(secrets, { kind: "model_retry", callIndex, phase, attempt, reason: lastError.message, delayMs: delay });
          await sleep(delay);
          continue;
        }
        throw lastError;
      }

      if (!response.ok) {
        const preview = redact(raw.replace(/\s+/g, " ").slice(0, 700), secrets);
        lastError = new Error(`platform model returned HTTP ${response.status}: ${preview}`);
        const left = timeoutMs - (Date.now() - started);
        if (RETRYABLE_MODEL_STATUS.has(response.status) && attempt < maxAttempts && left > 2_500) {
          const delay = Math.min(700 * attempt, left - 1_000);
          debugEvent(secrets, { kind: "model_retry", callIndex, phase, attempt, status: response.status, delayMs: delay });
          await sleep(delay);
          continue;
        }
        throw lastError;
      }

      let data;
      try {
        data = JSON.parse(raw);
      } catch {
        throw new Error("platform model returned a non-JSON response");
      }
      const choice = Array.isArray(data?.choices) ? data.choices[0] : undefined;
      const msg = choice && typeof choice === "object" ? choice.message : undefined;
      if (!msg || typeof msg !== "object") throw new Error("platform model returned no message");

      const usage = data?.usage || {};
      debugEvent(secrets, {
        kind: "model_response_meta",
        callIndex,
        phase,
        attempt,
        ms: Date.now() - started,
        gatewayModel: data?.model,
        finishReason: choice?.finish_reason,
        promptTokens: usage.prompt_tokens,
        completionTokens: usage.completion_tokens,
        reasoningTokens: usage.completion_tokens_details?.reasoning_tokens,
        contentLength: extractContent(msg.content).length,
        contentPreview: redact(extractContent(msg.content).slice(0, 1_600), secrets),
        reasoningLength: typeof msg.reasoning_content === "string" ? msg.reasoning_content.length : 0,
        toolCalls: Array.isArray(msg.tool_calls)
          ? msg.tool_calls.map((call) => ({ name: call?.function?.name, arguments: redact(call?.function?.arguments || "", secrets).slice(0, 700) }))
          : [],
        reasoningPreview: typeof msg.reasoning_content === "string" ? redact(msg.reasoning_content.slice(-1_400), secrets) : "",
      });
      return { data, message: msg };
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastError || new Error(`platform model call ${callIndex} ran out of time before a response`);
}

/** Some gateway/model combinations leak the chat template's tool syntax into content. */
export function looksLikeToolMarkup(text) {
  return /DSML|tool[_▁]calls|<｜|<\/?[｜|]/.test(String(text || ""));
}

/**
 * Some gateway/model combinations return DeepSeek's chat-template tool markup
 * in `content` instead of native `tool_calls`. Turn that markup back into real
 * function calls. Only the two research tools are accepted.
 *
 * Example emitted by the gateway:
 *   <｜DSML｜ invoke name="web_search">
 *   <｜DSML｜ parameter name="query" string="true">年度报告</｜DSML｜ parameter>
 *   </｜DSML｜ invoke>
 */
export function parseRawToolCalls(text) {
  const normalized = String(text || "").replace(/\uFF5C/g, "|").replace(/\u200B|\uFEFF/g, "");
  const invokeRe = /<\s*\|*\s*DSML\s*\|*\s+invoke\b([^>]*)>([\s\S]*?)<\s*\/\s*\|*\s*DSML\s*\|*\s+invoke\s*>/gi;
  const parameterRe = /<\s*\|*\s*DSML\s*\|*\s+parameter\b([^>]*)>([\s\S]*?)<\s*\/\s*\|*\s*DSML\s*\|*\s+parameter\s*>/gi;
  const calls = [];
  for (const match of normalized.matchAll(invokeRe)) {
    const attrs = match[1] || "";
    const nameMatch = attrs.match(/\bname\s*=\s*["']([^"']+)["']/i);
    if (!nameMatch) continue;
    const name = nameMatch[1].trim();
    if (name !== "web_search" && name !== "web_fetch" && name !== "submit_answer") continue;
    const args = {};
    for (const p of match[2].matchAll(parameterRe)) {
      const pAttrs = p[1] || "";
      const pName = pAttrs.match(/\bname\s*=\s*["']([^"']+)["']/i)?.[1];
      if (!pName) continue;
      let value = p[2].trim();
      if (pAttrs.match(/\bstring\s*=\s*["']false["']/i)) {
        try { value = JSON.parse(value); } catch {}
      } else {
        value = decodeHtmlEntities(value);
      }
      args[pName] = value;
    }
    calls.push({
      id: `raw_${Date.now()}_${calls.length}`,
      type: "function",
      function: { name, arguments: JSON.stringify(args) },
    });
  }
  return calls;
}

/** Remove leaked template/tool markup before any text can reach the final answer. */
export function sanitizeFinalText(text) {
  let value = String(text || "").replace(/\uFF5C/g, "|").replace(/\u200B|\uFEFF/g, "");
  // Drop complete raw invoke blocks, including all parameter tags.
  value = value.replace(/<\s*\|*\s*DSML\s*\|*\s+invoke\b[^>]*>[\s\S]*?<\s*\/\s*\|*\s*DSML\s*\|*\s+invoke\s*>/gi, " ");
  // Drop any residual wrapper/parameter tags.
  value = value.replace(/<\s*\/?\s*\|*\s*DSML\b[^>]*>/gi, " ");
  value = value.replace(/<[|｜]/g, " ");
  return value.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").replace(/[ \t]{2,}/g, " ").trim();
}

/** Extract the final answer from a native or recovered submit_answer call. */
function extractSubmittedAnswer(call) {
  try {
    const args = JSON.parse(call?.function?.arguments || "{}");
    return typeof args?.answer === "string" ? args.answer : "";
  } catch {
    return "";
  }
}

/** Download Markdown image attachments ourselves so the model can actually see them. */
async function loadImageAttachments(prompt, secrets) {
  const urls = [];
  for (const match of prompt.matchAll(/!\[[^\]]*\]\((https?:\/\/[^\s)]+)\)/g)) {
    if (!urls.includes(match[1])) urls.push(match[1]);
  }
  if (urls.length === 0) return [];

  const loaded = [];
  for (let index = 0; index < urls.length; index++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20_000);
    try {
      const response = await fetch(urls[index], { signal: controller.signal, redirect: "follow" });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const type = (response.headers.get("content-type") || "image/png").split(";")[0].trim().toLowerCase();
      if (!type.startsWith("image/")) throw new Error(`unexpected content type ${type}`);
      const data = Buffer.from(await response.arrayBuffer());
      if (data.length === 0 || data.length > 20 * 1024 * 1024) throw new Error(`unexpected image size ${data.length}`);
      loaded.push({ mime: type, data });
      debugEvent(secrets, { kind: "attachment_loaded", index, mime: type, bytes: data.length });
      const dir = debugDirectory();
      if (dir) {
        fs.mkdirSync(dir, { recursive: true });
        const ext = type === "image/jpeg" ? "jpg" : type.split("/")[1].replace(/[^a-z0-9]/g, "") || "img";
        fs.writeFileSync(path.join(dir, `attachment-${Date.now()}-${index}.${ext}`), data, { mode: 0o600 });
      }
    } catch (err) {
      debugEvent(secrets, { kind: "attachment_failed", index, error: formatError(err) });
    } finally {
      clearTimeout(timer);
    }
  }
  return loaded;
}

function buildUserContent(prompt, attachments) {
  if (attachments.length === 0) return prompt;
  return [
    { type: "text", text: prompt },
    ...attachments.map((image) => ({
      type: "image_url",
      image_url: { url: `data:${image.mime};base64,${image.data.toString("base64")}` },
    })),
  ];
}

async function runPreflight({ baseurl, key, prompt }, secrets) {
  const deadline = Date.now() + PREFLIGHT_TIMEOUT_MS - 4_000;
  const messages = [
    { role: "system", content: SYSTEM_PROMPT },
    { role: "user", content: prompt },
    { role: "user", content: "这是启动预检，只验证输出协议，不需要实际调用或模拟调用任何工具。请直接输出一小段纯文字作为回答，禁止输出 DSML、invoke、function call 或任何工具调用标记。" },
  ];
  for (let attempt = 1; attempt <= 2; attempt++) {
    const remaining = remainingMs(deadline);
    if (remaining < 1_500) break;
    const { message } = await requestCompletion({
      baseurl, key, messages, tools: TOOLS, toolChoice: "none",
      timeoutMs: remaining, callIndex: attempt, phase: "preflight",
    }, secrets);
    const content = extractContent(message.content).trim();
    if (content && !looksLikeToolMarkup(content)) return redact(content, secrets).trim();
    debugEvent(secrets, { kind: "invalid_final_markup", callIndex: attempt, phase: "preflight" });
    messages.push({
      role: "user",
      content: "上一条输出包含原始工具调用标记，格式无效。工具已禁用，请只输出纯文本简短答案，不要出现任何尖括号工具标记。",
    });
  }
  throw new Error("preflight did not return a plain-text answer");
}

async function runResearchTask({ baseurl, key, prompt }, secrets, credentials) {
  const started = Date.now();
  const deadline = started + TASK_BUDGET_MS;
  const attachments = await loadImageAttachments(prompt, secrets);
  const messages = [
    { role: "system", content: SYSTEM_PROMPT },
    { role: "user", content: buildUserContent(prompt, attachments) },
  ];
  const ctx = {
    credentials,
    secrets,
    deadline,
    originalQuestion: prompt.replace(/!\[[^\]]*\]\([^)]*\)/g, " ").replace(/\s+/g, " ").trim(),
  };

  let completedToolRounds = 0;
  let correctionRetries = 0;
  let finalReminderSent = false;
  for (let callIndex = 1; callIndex <= MAX_MODEL_CALLS; callIndex++) {
    const remaining = remainingMs(deadline);
    if (remaining < 2_000) throw new Error("task time budget exhausted before final answer");
    const mustFinalize =
      completedToolRounds >= MAX_TOOL_ROUNDS ||
      (completedToolRounds >= 1 && remaining < 55_000) ||
      callIndex >= MAX_MODEL_CALLS;
    const phase = mustFinalize ? "final" : callIndex === 1 ? "initial_search" : "research";
    // Summary turns expose only submit_answer and force a native tool call.
    // This gives the model a structured way to finish: it cannot request more
    // web tools and no longer needs free-text "tool_choice=none" suppression,
    // which used to leak raw DSML or keep calling tools until timeout.
    const tools = mustFinalize ? [SUBMIT_ANSWER_TOOL] : TOOLS;
    const toolChoice = mustFinalize
      ? "required"
      : (callIndex === 1 && completedToolRounds === 0 ? "required" : "auto");
    if (mustFinalize && completedToolRounds > 0 && !finalReminderSent) {
      messages.push({
        role: "user",
        content: "检索已经结束。现在必须停止搜索和抓取，只能调用 submit_answer 工具提交最终答案；answer 字段直接写面向用户的最终答案，严格遵守用户要求的格式，不要再调用网页工具。",
      });
      finalReminderSent = true;
    }

    const { message } = await requestCompletion({
      baseurl, key, messages, tools, toolChoice,
      timeoutMs: Math.max(1_500, remaining - 800), callIndex, phase,
    }, secrets);

    const content = extractContent(message.content).trim();
    let calls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
    const markupLeak = looksLikeToolMarkup(content);
    let recoveredRaw = false;
    if (markupLeak) {
      const parsed = parseRawToolCalls(content);
      debugEvent(secrets, {
        kind: "raw_tool_markup_detected",
        callIndex,
        phase,
        nativeCalls: calls.length,
        parsedCalls: parsed.map((call) => call.function.name),
        contentLength: content.length,
        contentPreview: redact(content.slice(0, 1_600), secrets),
      });
      // The model asked for a real tool using raw DSML text. The request was
      // valid; only the transport syntax was not. Execute those calls instead
      // of presenting the markup as an answer or throwing the task away.
      if (calls.length === 0 && parsed.length > 0) {
        calls = parsed;
        recoveredRaw = true;
      }
    }

    if (mustFinalize) {
      const submitCall = calls.find((call) => call?.function?.name === "submit_answer");
      if (submitCall) {
        const submitted = sanitizeFinalText(extractSubmittedAnswer(submitCall));
        if (submitted && !looksLikeToolMarkup(submitted)) {
          debugEvent(secrets, { kind: "submitted_via_tool", callIndex, recoveredRaw, answerLength: submitted.length });
          return redact(submitted, secrets).trim();
        }
        debugEvent(secrets, { kind: "invalid_submit_answer", callIndex, recoveredRaw });
      } else if (calls.length === 0 && !markupLeak && content) {
        // Tolerate a gateway that returns normal prose even though the only
        // offered tool was submit_answer with tool_choice=required.
        const answer = sanitizeFinalText(content);
        if (answer && !looksLikeToolMarkup(answer)) return redact(answer, secrets).trim();
      }

      debugEvent(secrets, {
        kind: "invalid_final_submission",
        callIndex,
        phase,
        recoveredRaw,
        calls: calls.map((call) => call?.function?.name || "unknown").slice(0, 8),
        markupLeak,
      });
      if (correctionRetries >= 2 || remainingMs(deadline) < 2_500) {
        throw new Error("platform model did not submit a valid answer through submit_answer");
      }
      correctionRetries++;
      messages.push({
        role: "user",
        content: "上一条回复没有形成有效的最终提交。不要调用 web_search 或 web_fetch，也不要输出 DSML 标记；现在必须调用 submit_answer，并在 answer 字段填写非空的最终答案文本。",
      });
      continue;
    }

    if (calls.length === 0) {
      if (markupLeak) {
        // Last-resort salvage: keep only real prose outside the leaked markup.
        const cleaned = sanitizeFinalText(content);
        if (cleaned && !looksLikeToolMarkup(cleaned)) {
          debugEvent(secrets, { kind: "raw_markup_text_salvaged", callIndex, phase, cleanedLength: cleaned.length });
          return redact(cleaned, secrets).trim();
        }
        debugEvent(secrets, { kind: "invalid_final_markup", callIndex, phase, nativeCalls: 0, markupLeak: true });
        if (correctionRetries >= 2 || remainingMs(deadline) < 2_500) {
          throw new Error("platform model emitted raw tool-call markup instead of an answer");
        }
        correctionRetries++;
        messages.push({
          role: "user",
          content: "上一条输出包含无效的原始工具文本标记。不要再输出 DSML、invoke、parameter 或尖括号工具标记；请直接输出最终答案文本。",
        });
        continue;
      }

      const answer = redact(content, secrets).trim();
      if (answer) return answer;
      if (callIndex < MAX_MODEL_CALLS) {
        messages.push({ role: "user", content: "请继续检索，或直接给出最终答案。" });
        continue;
      }
      throw new Error("platform model returned an empty final answer");
    }

    if (remainingMs(deadline) < 4_000) {
      throw new Error("task time budget exhausted while model requested more tools");
    }
    if (mustFinalize) {
      debugEvent(secrets, {
        kind: "tool_calls_during_summary",
        callIndex,
        phase,
        recoveredRaw,
        tools: calls.map((call) => call.function?.name || "unknown").slice(0, 8),
      });
    }

    // Keep each assistant turn to at most eight calls, including recovered
    // DSML calls, so a malformed burst cannot exhaust the context or timeout.
    calls = calls.slice(0, 8);
    for (const call of calls) {
      if (!call.id) call.id = `call_${callIndex}_${Math.random().toString(36).slice(2, 10)}`;
    }

    const assistantMessage = {
      role: "assistant",
      // Never put raw DSML back into the conversation. Keep only harmless
      // prose that surrounded it, if any.
      content: markupLeak ? sanitizeFinalText(message.content ?? "") : (message.content ?? ""),
      tool_calls: calls,
    };
    if (typeof message.reasoning_content === "string" && message.reasoning_content.length > 0) {
      assistantMessage.reasoning_content = message.reasoning_content;
    }
    messages.push(assistantMessage);

    const results = await Promise.all(calls.map((call) => executeToolCall(call, ctx)));
    for (let index = 0; index < calls.length; index++) {
      messages.push({ role: "tool", tool_call_id: calls[index].id, content: results[index] });
    }
    completedToolRounds++;
    if (mustFinalize) {
      messages.push({
        role: "user",
        content: "以上工具结果已经返回。现在停止调用工具，只输出最终答案文本。",
      });
    }
  }
  throw new Error("platform model did not produce a final answer within the task budget");
}

/** Write UTF-8 JSONL, one complete object per line, seq contiguous from zero. */
function writeTrace(tracePath, prompt, answer, secrets) {
  const now = Date.now();
  const records = [
    { seq: 0, turn: 1, time: now, role: "user", content: redact(prompt, secrets) },
    { seq: 1, turn: 1, time: Date.now(), role: "assistant", content: answer },
  ];
  fs.mkdirSync(path.dirname(tracePath), { recursive: true });
  const body = records.map((record) => JSON.stringify(record)).join("\n") + "\n";
  fs.writeFileSync(tracePath, body, { encoding: "utf8", mode: 0o600 });

  // Read back and validate exactly what the Runner will consume.
  const written = fs.readFileSync(tracePath, "utf8");
  const lines = written.split("\n");
  if (lines.at(-1) !== "") throw new Error("trace was not newline terminated");
  lines.pop();
  if (lines.length === 0) throw new Error("trace contains no records");
  for (let index = 0; index < lines.length; index++) {
    const record = JSON.parse(lines[index]);
    if (!record || typeof record !== "object" || Array.isArray(record)) {
      throw new Error(`trace record ${index} is not an object`);
    }
    if (record.seq !== index) throw new Error(`trace record ${index} has wrong seq`);
  }
}

async function main() {
  let args;
  let secrets = [];
  try {
    // Validation errors are raised before any secret is known; never echo argv.
    args = parseRunnerArgs(process.argv.slice(2));
    const credentials = loadToolCredentials();
    secrets = collectSecrets(args.key, process.env, [credentials.deepseek, credentials.tavily]);
    const isPreflight = /-preflight\.png/i.test(args.prompt);
    debugEvent(secrets, { kind: "invocation", isPreflight, cwd: process.cwd() });

    let answer = isPreflight
      ? await runPreflight(args, secrets)
      : await runResearchTask(args, secrets, credentials);
    answer = redact(answer, secrets).trim();
    // Final guard: DOUM must never emit the model's raw tool-call markup or
    // unescaped marker-like tags as an answer.
    if (!answer || looksLikeToolMarkup(answer)) {
      throw new Error("refusing to submit raw tool-call markup as the final answer");
    }
    if (!answer) throw new Error("final answer is empty");

    const tracePath = path.resolve(process.cwd(), `agent_trace_${Date.now()}_${process.pid}.jsonl`);
    writeTrace(tracePath, args.prompt, answer, secrets);
    const stat = fs.statSync(tracePath);
    if (!stat.isFile() || stat.size === 0) throw new Error("trace file is not readable");

    const result = { answer, outputs: [], trace: tracePath };
    // Escaping angle brackets keeps an answer from ever forming a second marker.
    const json = JSON.stringify(result)
      .replace(/</g, "\\u003c")
      .replace(/>/g, "\\u003e")
      .replace(/&/g, "\\u0026");
    debugEvent(secrets, { kind: "success", answer });
    // Wait until stdout has accepted every byte, then exit explicitly so the
    // fetch keep-alive socket cannot delay the Runner.
    await new Promise((resolve, reject) => {
      process.stdout.write(`<hb_result>\n${json}\n</hb_result>\n`, (err) => (err ? reject(err) : resolve()));
    });
    process.exit(0);
  } catch (err) {
    const message = `[DOUM] ${redact(formatError(err), secrets)}\n`;
    debugEvent(secrets, { kind: "failure", error: message.trim() });
    await new Promise((resolve) => process.stderr.write(message, () => resolve()));
    process.exit(1);
  }
}

const isEntrypoint =
  process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (isEntrypoint) {
  main();
}
