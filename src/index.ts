import "dotenv/config";
import { runAgent } from "./agent";

function extractQuestion(input: string): string {
  const text = input.trim();
  if (!text) return "";

  if (text.startsWith("{")) {
    try {
      const obj = JSON.parse(text);
      const q =
        obj.question ??
        obj.query ??
        obj.prompt ??
        obj.input ??
        obj.user_question;
      if (typeof q === "string") return q.trim();
    } catch {
      // 按纯文本处理
    }
  }

  return text;
}

async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return "";

  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function resolveQuestion(): Promise<string> {
  const argv = process.argv.slice(2).join(" ").trim();
  if (argv) return extractQuestion(argv);

  const envQuestion =
    process.env.HARNESS_QUESTION ||
    process.env.QUESTION ||
    process.env.QUERY ||
    process.env.PROMPT ||
    "";
  if (envQuestion.trim()) return extractQuestion(envQuestion);

  const stdinText = await readStdin();
  return extractQuestion(stdinText);
}

async function main() {
  const question = await resolveQuestion();

  if (!question) {
    console.error("[index] 未接收到问题输入（argv / env / stdin 均为空）");
    process.exit(1);
  }

  console.error(
    `[index] 收到问题(${question.length} chars): ${question.slice(0, 120)}`
  );

  const answer = await runAgent(question);
  process.stdout.write(answer.trim() + "\n");
}

main().catch((err) => {
  console.error("[index] Agent 运行失败:", err);
  process.exit(1);
});