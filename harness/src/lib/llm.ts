/** 带 Langfuse 记录的 Messages API 调用（主循环、压缩摘要、记忆 side-query 共用） */
import type Anthropic from "@anthropic-ai/sdk";
import { startActiveObservation } from "@langfuse/tracing";

/**
 * 调用一次 Messages API，并把这次调用记成 Langfuse generation。
 * 请求参数只构造一次：发给 API 的和记到 Langfuse 的是同一个对象，所以 Langfuse 里的 input 就是真实请求体，
 * output 是 API 原样返回的 Message。主循环、压缩摘要、记忆的 side-query 都走这里，用 name 区分。
 */
export function createMessage(client: Anthropic, params: Anthropic.MessageCreateParamsNonStreaming, name = "anthropic.messages.create") {
  return startActiveObservation(
    name,
    async (generation) => {
      generation.update({ model: params.model, input: structuredClone(params), modelParameters: { max_tokens: params.max_tokens } });
      const response = await client.messages.create(params);
      const u = response.usage;
      generation.update({
        output: response,
        usageDetails: {
          input: u.input_tokens,
          output: u.output_tokens,
          ...(u.cache_read_input_tokens ? { cache_read_input_tokens: u.cache_read_input_tokens } : {}),
          ...(u.cache_creation_input_tokens ? { cache_creation_input_tokens: u.cache_creation_input_tokens } : {}),
        },
        metadata: { stop_reason: response.stop_reason, message_id: response.id },
        ...(response.stop_reason === "max_tokens" || response.stop_reason === "refusal"
          ? { level: "WARNING" as const, statusMessage: `stop_reason: ${response.stop_reason}` }
          : {}),
      });
      return response;
    },
    { asType: "generation" },
  );
}

/** 取出回复里的所有文字 */
export const textOf = (content: Anthropic.ContentBlock[]) =>
  content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("\n");
