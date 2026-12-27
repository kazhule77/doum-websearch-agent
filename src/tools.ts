import { tavily } from "@tavily/core";
import { config } from "./config";

const tavilyClient = config.tavilyApiKey
  ? tavily({ apiKey: config.tavilyApiKey })
  : null;

async function postJson(
  url: string,
  body: any,
  timeoutMs: number
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.deepseekApiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

async function parseErrorMessage(resp: Response): Promise<string> {
  try {
    const data: any = await resp.json();
    return data?.error?.message || `HTTP ${resp.status}`;
  } catch {
    return `HTTP ${resp.status}`;
  }
}

function formatSearchResults(data: any): string {
  const results = Array.isArray(data?.results) ? data.results : [];
  if (results.length === 0) return "没有找到相关结果。";

  return results
    .slice(0, 5)
    .map((item: any, idx: number) => {
      const metaParts: string[] = [];
      if (item.rerank_score !== undefined)
        metaParts.push(`相关性:${item.rerank_score}`);
      if (item.authority !== undefined && item.authority >= 0)
        metaParts.push(`权威度:${item.authority}`);
      if (item.date) metaParts.push(`时间:${item.date}`);
      if (item.site_name) metaParts.push(`来源:${item.site_name}`);

      const summary = item.summary || item.snippet || "暂无摘要";
      const content = (item.content || "").slice(
        0,
        config.maxSearchContentChars
      );

      return (
        `[结果${idx + 1}] ${item.title || "无标题"}\n` +
        `链接: ${item.url || ""}\n` +
        (metaParts.length ? `${metaParts.join(" | ")}\n` : "") +
        `摘要: ${summary}\n` +
        (content ? `正文节选: ${content}...` : "")
      );
    })
    .join("\n\n");
}

/** 官方 Search API */
export async function runWebSearch(
  query: string,
  oriQuestion?: string
): Promise<string> {
  const cleanQuery = query.trim();
  if (!cleanQuery) return "搜索失败: 搜索词为空。";

  try {
    const resp = await postJson(
      config.searchEndpoint,
      {
        query: cleanQuery,
        count: 5,
        need_content: true,
        ...(oriQuestion ? { ori_question: oriQuestion.slice(0, 128) } : {}),
      },
      config.searchTimeoutMs
    );

    if (!resp.ok) {
      if (resp.status === 429 || resp.status >= 500) {
        await new Promise((r) => setTimeout(r, 1000));
        const retryResp = await postJson(
          config.searchEndpoint,
          { query: cleanQuery, count: 5, need_content: true },
          config.searchTimeoutMs
        );
        if (!retryResp.ok) {
          return `搜索失败: ${await parseErrorMessage(retryResp)}`;
        }
        return formatSearchResults(await retryResp.json());
      }
      return `搜索失败: ${await parseErrorMessage(resp)}`;
    }

    const data: any = await resp.json();
    return formatSearchResults(data);
  } catch (err: any) {
    if (err?.name === "AbortError") return "搜索超时，请稍后重试。";
    return `搜索异常: ${err?.message || String(err)}`;
  }
}

/** 官方 Fetch API */
export async function runWebFetch(url: string): Promise<string> {
  const cleanUrl = url.trim();
  if (!/^https?:\/\//i.test(cleanUrl)) {
    return "抓取失败: URL 必须是包含 host 的 http/https 地址。";
  }

  try {
    const resp = await postJson(
      config.fetchEndpoint,
      { url: cleanUrl },
      config.fetchTimeoutMs
    );

    if (!resp.ok) {
      return `抓取失败: ${await parseErrorMessage(resp)}`;
    }

    const data: any = await resp.json();
    const content = data?.content || "";
    if (!content) return "抓取失败: 页面没有可提取的 Markdown 正文。";

    return `标题: ${data.title || "无标题"}\n\n${content.slice(
      0,
      config.maxFetchChars
    )}${content.length > config.maxFetchChars ? "\n...[内容过长已截断]" : ""}`;
  } catch (err: any) {
    if (err?.name === "AbortError") return "抓取超时: 该网页响应过慢。";
    return `抓取异常: ${err?.message || String(err)}`;
  }
}

/** 图片搜索（官方 Search API 暂不支持，保留 Tavily） */
export async function runImageSearch(query: string): Promise<string> {
  if (!tavilyClient) {
    return "图片搜索失败: 官方 Search API 暂不支持图片，且未配置 TAVILY_API_KEY。";
  }

  try {
    const response: any = await tavilyClient.search(query, {
      includeImages: true,
      maxResults: 5,
      searchDepth: "advanced",
    });

    const images = response.images || [];
    if (images.length === 0) return "没有找到相关图片。";

    return images
      .slice(0, 5)
      .map(
        (img: any, idx: number) =>
          `[图片${idx + 1}]\n直链: ${img.url || ""}\n描述: ${
            img.description || "暂无描述"
          }`
      )
      .join("\n\n");
  } catch (err: any) {
    return `图片搜索异常: ${err?.message || String(err)}`;
  }
}

/** 统一工具调度 */
export async function executeTool(
  name: string,
  args: Record<string, any>,
  context?: { originalQuestion?: string }
): Promise<string> {
  console.error(`[tool-call] ${name} ${JSON.stringify(args)}`);
  switch (name) {
    case "web_search":
      return runWebSearch(String(args.query || ""), context?.originalQuestion);
    case "web_fetch":
      return runWebFetch(String(args.url || ""));
    case "image_search":
      return runImageSearch(String(args.query || ""));
    default:
      return `未知工具: ${name}`;
  }
}

export const availableToolsSchema = [
  {
    type: "function",
    function: {
      name: "web_search",
      description:
        '使用 DeepSeek Search API 搜索互联网。支持搜索语法：site:、-site:、"精确短语"、lang:、after:、before:。返回标题、链接、摘要、正文节选。',
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "搜索词，1~10000 字符" },
        },
        required: ["query"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "web_fetch",
      description:
        "使用 DeepSeek Fetch API 抓取单个网页，返回 Markdown 正文。用于读取搜索结果的详细内容。",
      parameters: {
        type: "object",
        properties: {
          url: { type: "string", description: "含 host 的 HTTP/HTTPS URL" },
        },
        required: ["url"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "image_search",
      description:
        "搜索互联网图片，返回图片直链和描述（仅当问题确实需要图片时使用）。",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "图片搜索关键词" },
        },
        required: ["query"],
      },
    },
  },
] as any;