import OpenAI from "openai";
import type {
  ChatCompletion,
  ChatCompletionMessageParam,
} from "openai/resources/chat/completions";
import { config } from "./config";
import { availableToolsSchema, executeTool } from "./tools";

const client = new OpenAI({
  apiKey: config.deepseekApiKey,
  baseURL: config.deepseekBaseUrl,
  timeout: 60_000,
  maxRetries: 1,
});

const SYSTEM_PROMPT = `你是 WebSearch Bench 评测中的专业搜索 Agent。目标是在最少步骤内给出准确、简洁、可直接判分的最终答案。

工作策略：
1. 先判断问题是否需要实时信息或事实核查：
   - 需要时，优先调用 web_search，搜索词要精炼、具体，可合理使用搜索语法：site:、-site:、"精确短语"、lang:、after:、before:。
   - 不需要联网即可确定的常识题，直接给出答案。
2. 搜索结果中优先采信 rerank_score / authority 高、来源权威、时间较新的结果。
3. 如果 summary 已足够回答，不要多余抓取；若关键细节、数字、日期、专有名词不明确，再调用 web_fetch 读取权威链接原文。
4. 工具失败或结果为空时，换关键词再试一次；避免重复抓取同一 URL 或重复相同搜索。
5. 最终只输出答案本身：
   - 尽量直接给出实体名、数值、日期或简短结论；
   - 不要输出“根据搜索结果”“我认为”等冗余话术；
   - 不要编造未经验证的信息；确实无法确定时，给出最可能的简短答案。

你最多有 ${config.maxTurns} 轮工具调用机会，请高效使用。`;

function cleanFinalAnswer(raw: string): string {
  let text = (raw || "").trim();
  text = text.replace(/^(最终答案|答案|Answer)\s*[:：]\s*/i, "").trim();
  text = text.replace(/\n{3,}/g, "\n\n").trim();
  return text;
}

async function createCompletionWithRetry(
  params: Record<string, any>,
  maxAttempts = 3
): Promise<ChatCompletion> {
  let lastErr: unknown;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const completion = await client.chat.completions.create({
        ...params,
        stream: false,
      } as any);

      return completion as unknown as ChatCompletion;
    } catch (err: any) {
      lastErr = err;
      const status = err?.status ?? err?.response?.status;
      const retryable =
        !status || status === 408 || status === 429 || status >= 500;

      if (!retryable || attempt === maxAttempts) throw err;

      const waitMs = 800 * attempt;
      console.error(
        `[agent] completion 失败(status=${status ?? "unknown"})，${waitMs}ms 后重试 (${attempt}/${maxAttempts})`
      );
      await new Promise((r) => setTimeout(r, waitMs));
    }
  }

  throw lastErr;
}

export async function runAgent(question: string): Promise<string> {
  const originalQuestion = question.trim();
  if (!originalQuestion) return "问题为空。";

  const messages: ChatCompletionMessageParam[] = [
    { role: "system", content: SYSTEM_PROMPT },
    { role: "user", content: originalQuestion },
  ];

  const toolResultCache = new Map<string, string>();

  for (let turn = 0; turn < config.maxTurns; turn++) {
    const completion = await createCompletionWithRetry({
      model: config.deepseekModel,
      messages,
      tools: availableToolsSchema as any,
      tool_choice: "auto",
      temperature: 0.1,
      max_tokens: 2048,
    });

    const msg = completion.choices[0]?.message;
    if (!msg) throw new Error("DeepSeek 返回空消息");

    const toolCalls = msg.tool_calls || [];

    messages.push({
      role: "assistant",
      content: msg.content || "",
      ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
    } as ChatCompletionMessageParam);

    if (toolCalls.length === 0) {
      const answer = cleanFinalAnswer(msg.content || "");
      if (answer) return answer;

      messages.push({
        role: "user",
        content: "请直接输出最终简短答案，不要再调用工具。",
      });

      const fallback = await createCompletionWithRetry({
        model: config.deepseekModel,
        messages,
        temperature: 0.1,
        max_tokens: 1024,
      });

      return cleanFinalAnswer(
        fallback.choices[0]?.message?.content || "无法确定答案。"
      );
    }

        // 执行工具调用
        for (const call of toolCalls) {
          // 只处理标准 function 类型的 tool_call，跳过 custom tool call
          const toolFn =
            "function" in call ? (call as any).function : undefined;
          if (!toolFn) {
            console.error(`[agent] 跳过非 function 类型的工具调用: ${call.type}`);
            continue;
          }
    
          const fnName = toolFn.name || "";
          const rawArgs = toolFn.arguments || "{}";
    
          let args: Record<string, any> = {};
          let parseError = "";
          try {
            args = JSON.parse(rawArgs);
          } catch {
            parseError = `工具参数 JSON 解析失败: ${rawArgs.slice(0, 200)}`;
          }
    
          const cacheKey = `${fnName}:${JSON.stringify(args)}`;
          let result: string;
    
          if (parseError) {
            result = `工具调用失败：${parseError}`;
          } else if (toolResultCache.has(cacheKey)) {
            result = toolResultCache.get(cacheKey)!;
            console.error(`[agent] 命中工具缓存: ${cacheKey.slice(0, 120)}`);
          } else {
            try {
              result = await executeTool(fnName, args, { originalQuestion });
            } catch (err: any) {
              result = `工具执行异常: ${err?.message || String(err)}`;
            }
            toolResultCache.set(cacheKey, result);
          }
    
          messages.push({
            role: "tool",
            tool_call_id: call.id,
            content: result,
          });
        }

    if (turn === config.maxTurns - 2) {
      messages.push({
        role: "user",
        content: "请基于已有信息直接给出最终简短答案，不要再进行新的搜索。",
      });
    }
  }

  console.error("[agent] 达到最大轮次，强制生成最终答案");
  messages.push({
    role: "user",
    content: "工具调用轮次已用完，请只根据已获得信息给出最可能的简短最终答案。",
  });

  const finalResp = await createCompletionWithRetry({
    model: config.deepseekModel,
    messages,
    tool_choice: "none",
    temperature: 0.1,
    max_tokens: 1024,
  });

  return cleanFinalAnswer(
    finalResp.choices[0]?.message?.content || "达到最大轮次仍未得到最终答案。"
  );
}