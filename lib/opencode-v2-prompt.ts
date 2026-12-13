import type { createOpenAI } from "@ai-sdk/openai";
import type { AISDKHooks } from "@opencode/plugin/promise/aisdk";

type HostPrompt = Parameters<NonNullable<AISDKHooks["language"]["language"]>["doStream"]>[0]["prompt"];
type ResponsesPrompt = Parameters<ReturnType<ReturnType<typeof createOpenAI>["responses"]>["doStream"]>[0]["prompt"];
type HostFile = Extract<Extract<HostPrompt[number], { role: "user" }>["content"][number], { type: "file" }>;
type ResponsesFile = Extract<Extract<ResponsesPrompt[number], { role: "user" }>["content"][number], { type: "file" }>;
type HostToolResult = Extract<Extract<HostPrompt[number], { role: "tool" }>["content"][number], { type: "tool-result" }>;
type ResponsesToolResult = Extract<Extract<ResponsesPrompt[number], { role: "tool" }>["content"][number], { type: "tool-result" }>;
type ContentOutput = Extract<ResponsesToolResult["output"], { type: "content" }>;

function responsesFile(part: HostFile | ResponsesFile): ResponsesFile {
	const { data } = part;
	if (data instanceof URL) return { ...part, data: { type: "url", url: data } };
	if (typeof data === "string" || data instanceof Uint8Array) return { ...part, data: { type: "data", data } };
	return { ...part, data };
}

function responsesToolResult(part: HostToolResult | ResponsesToolResult): ResponsesToolResult {
	const { output } = part;
	if (output.type !== "content") return { ...part, output };
	const value = output.value.map((item): ContentOutput["value"][number] => {
		const { providerOptions } = item;
		switch (item.type) {
			case "image-data":
			case "file-data":
				return {
					type: "file", mediaType: item.mediaType, filename: item.type === "file-data" ? item.filename : undefined,
					data: { type: "data", data: item.data }, providerOptions,
				};
			case "image-url":
			case "file-url":
				return {
					type: "file", mediaType: item.type === "image-url" ? "image" : "application/octet-stream",
					data: { type: "url", url: new URL(item.url) }, providerOptions,
				};
			case "image-file-id":
			case "file-id":
				return {
					type: "file", mediaType: item.type === "image-file-id" ? "image" : "application/octet-stream",
					data: { type: "reference", reference: typeof item.fileId === "string" ? { openai: item.fileId } : item.fileId },
					providerOptions,
				};
			case "file":
			case "text":
			case "custom":
				return item;
			default:
				return item satisfies never;
		}
	});
	return { ...part, output: { ...output, value } };
}

export function responsesPrompt(prompt: readonly (HostPrompt[number] | ResponsesPrompt[number])[]): ResponsesPrompt {
	return prompt.map((message) => {
		switch (message.role) {
			case "system":
				return message;
			case "user":
				return { ...message, content: message.content.map((part) => part.type === "file" ? responsesFile(part) : part) };
			case "assistant":
				return { ...message, content: message.content.map((part) => {
					switch (part.type) {
						case "file": return responsesFile(part);
						case "tool-result": return responsesToolResult(part);
						case "text":
						case "reasoning":
						case "reasoning-file":
						case "tool-call":
						case "custom": return part;
						default: return part satisfies never;
					}
				}) };
			case "tool":
				return { ...message, content: message.content.map((part) => part.type === "tool-result" ? responsesToolResult(part) : part) };
			default:
				return message satisfies never;
		}
	});
}
