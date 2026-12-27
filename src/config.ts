import "dotenv/config";

export const config = {
  deepseekApiKey: process.env.DEEPSEEK_API_KEY || "",
  deepseekBaseUrl: process.env.DEEPSEEK_BASE_URL || "https://api.deepseek.com",
  deepseekModel: process.env.DEEPSEEK_MODEL || "deepseek-chat",

  tavilyApiKey: process.env.TAVILY_API_KEY || "",

  searchEndpoint: `${
    process.env.DEEPSEEK_BASE_URL || "https://api.deepseek.com"
  }/v1/tools/search`,
  fetchEndpoint: `${
    process.env.DEEPSEEK_BASE_URL || "https://api.deepseek.com"
  }/v1/tools/fetch`,

  maxTurns: Number(process.env.MAX_TURNS || 8),
  searchTimeoutMs: Number(process.env.SEARCH_TIMEOUT_MS || 15000),
  fetchTimeoutMs: Number(process.env.FETCH_TIMEOUT_MS || 20000),
  maxSearchContentChars: Number(process.env.MAX_SEARCH_CONTENT_CHARS || 800),
  maxFetchChars: Number(process.env.MAX_FETCH_CHARS || 6000),
};