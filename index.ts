/**
 * 使用 Node.js 内置 fetch 请求 GitHub REST API 根端点，并打印部分字段。
 *
 * 运行（Node.js >= 22.6 可直接执行 TypeScript）：
 *   node index.ts
 * 或先编译再执行：
 *   npx tsc && node index.js
 */

/** GitHub API 根端点返回的部分字段（只声明本脚本会用到的部分）。 */
interface GitHubApiRoot {
  current_user_url: string;
  current_user_authorizations_html_url: string;
  authorizations_url: string;
  code_search_url: string;
  emails_url: string;
  emojis_url: string;
  events_url: string;
  feeds_url: string;
  followers_url: string;
  gists_url: string;
  hub_url: string;
  issue_search_url: string;
  issues_url: string;
  keys_url: string;
  notifications_url: string;
  organization_url: string;
  public_gists_url: string;
  rate_limit_url: string;
  repository_url: string;
  repository_search_url: string;
  user_url: string;
  user_search_url: string;
}

const API_URL = "https://api.github.com";

/** 需要打印的字段（键名与响应中保持一致）。 */
const FIELDS_TO_PRINT = [
  "current_user_url",
  "authorizations_url",
  "emojis_url",
  "feeds_url",
  "followers_url",
  "gists_url",
  "rate_limit_url",
  "repository_search_url",
  "user_search_url",
] as const satisfies readonly (keyof GitHubApiRoot)[];

/** 请求 GitHub API 根端点并返回解析后的 JSON 数据。 */
async function fetchGitHubRoot(): Promise<{ response: Response; data: GitHubApiRoot }> {
  const response = await fetch(API_URL, {
    headers: {
      // GitHub 要求带 User-Agent，否则会返回 403
      "User-Agent": "ts-fetch-demo",
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
    },
  });

  if (!response.ok) {
    throw new Error(`请求失败：${response.status} ${response.statusText}`);
  }

  const data = (await response.json()) as GitHubApiRoot;
  return { response, data };
}

/** 打印响应中的部分字段以及限流信息。 */
function printFields(data: GitHubApiRoot, response?: Response): void {
  console.log(`GitHub API 根端点：${API_URL}\n`);

  for (const field of FIELDS_TO_PRINT) {
    console.log(`${field}: ${data[field]}`);
  }

  if (response) {
    console.log("\n--- 限流信息（响应头）---");
    console.log(`X-RateLimit-Limit:     ${response.headers.get("x-ratelimit-limit") ?? "未知"}`);
    console.log(`X-RateLimit-Remaining: ${response.headers.get("x-ratelimit-remaining") ?? "未知"}`);
  }
}

async function main(): Promise<void> {
  const { response, data } = await fetchGitHubRoot();
  printFields(data, response);
}

main().catch((error: unknown) => {
  console.error(
    "获取 GitHub API 数据时出错：",
    error instanceof Error ? error.message : error,
  );
  process.exitCode = 1;
});
