import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Agent, Connection, Credential, Model, Provider, type Plugin } from "@opencode/plugin";
import { Session } from "@opencode/schema/session";
import { z } from "zod";
import { createOpenAI } from "@ai-sdk/openai";
import type { AISDKHooks } from "@opencode/plugin/promise/aisdk";
import type { SessionHooks } from "@opencode/plugin/promise/session";
import type { IntegrationOAuthMethodRegistration } from "@opencode/plugin/promise/integration";
import type { Info as ToolInfo } from "@opencode/plugin/promise/tool";
import { CodexStatusRpc } from "../lib/opencode-v2-rpc.js";

const mocks = vi.hoisted(() => ({
	runtime: vi.fn(), loadAccounts: vi.fn(), refresh: vi.fn(), openBrowser: vi.fn(), interactive: vi.fn(),
	logWarn: vi.fn(), switchAccount: vi.fn(), listAccounts: vi.fn(),
}));
vi.mock("@ai-sdk/openai", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@ai-sdk/openai")>();
	return { ...actual, createOpenAI: vi.fn(actual.createOpenAI) };
});
vi.mock("../lib/auth/browser.js", () => ({ openBrowserUrl: mocks.openBrowser }));
vi.mock("../lib/storage.js", () => ({ loadAccounts: mocks.loadAccounts }));
vi.mock("../lib/storage/coordinated-refresh.js", () => ({ coordinatePersistedRefresh: mocks.refresh }));
vi.mock("../lib/opencode-v2-status.js", () => ({ readV2Status: vi.fn(), readV2SwitchAccounts: mocks.listAccounts }));
vi.mock("../lib/logger.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../lib/logger.js")>()),
	logWarn: mocks.logWarn,
}));
import { createV2Fetch, missingV2SdkSurface, promptCacheKeyFromHeaders, setupV2 } from "../lib/opencode-v2.js";
import { createCodexHeaders, transformRequestForCodex } from "../lib/request/fetch-helpers.js";
import { createStorageScope, getStoragePath, setStoragePathDirect, subscribeToStoragePathChanges } from "../lib/storage/state.js";
import { OAUTH_CALLBACK_PORT } from "../lib/oauth-constants.js";

function host() {
	const methods: IntegrationOAuthMethodRegistration[] = [];
	const tools: ToolInfo[] = [];
	const hooks = new Map<string, (event: AISDKHooks["sdk"] | AISDKHooks["language"]) => Promise<void>>();
	// Every SDK registration returns a Registration; cleanup must dispose them all.
	const registrations: Array<{ dispose: ReturnType<typeof vi.fn> }> = [];
	const registered = () => {
		const registration = { dispose: vi.fn(async () => {}) };
		registrations.push(registration);
		return registration;
	};
	const model = Model.Info.default(Provider.ID.make("openai"), Model.ID.make("gpt-5.5"));
	const provider = Provider.Info.empty(Provider.ID.make("openai"));
	const models = new Map([[model.id, model]]);
	const sessionHook = vi.fn(async <K extends keyof SessionHooks>(
		_name: K,
		_handler: (event: SessionHooks[K]) => void | Promise<void>,
	) => registered());
	const editor = {
		update: (_id: string, update: (value: typeof provider) => void) => update(provider),
		get: () => ({ provider, models: new Map([...models, [model.id, model]]) }),
		models: { update: (_provider: string, id: Model.ID, update: (value: typeof model) => void) => {
			const info = id === model.id ? model : models.get(id);
			if (info) update(info);
		} },
	};
	const context = {
		app: { version: "2.0.16" },
		location: { directory: "/tmp/opencode/v2-test", project: { directory: "/tmp/opencode/v2-test" } },
		rpc: { register: vi.fn<Plugin.Context["rpc"]["register"]>(async () => registered()) },
		integration: {
			connection: { active: vi.fn(), resolve: vi.fn() },
			transform: async (callback: (input: unknown) => void) => {
				callback({ method: { update: (value: IntegrationOAuthMethodRegistration) => methods.push(value) } });
				return registered();
			},
		},
		provider: { reload: vi.fn(), transform: async (callback: (input: unknown) => void) => { callback(editor); return registered(); } },
		model: { transform: async (callback: (input: unknown) => void) => {
			callback({
				list: () => [...models.values()],
				get: (_provider: string, id: Model.ID) => models.get(id),
				update: (_provider: string, id: Model.ID, update: (value: typeof model) => void) => {
					const item = models.get(id) ?? Model.Info.default(provider.id, id);
					update(item);
					models.set(id, item);
				},
			});
			return registered();
		} },
		aisdk: { hook: vi.fn(async (name, callback) => { hooks.set(name, callback); return registered(); }) },
		tool: { transform: async (callback: (input: unknown) => void) => { callback({ add: (value: ToolInfo) => tools.push(value) }); return registered(); } },
		session: { hook: sessionHook },
		event: { subscribe: vi.fn(async function* () { /* empty public event stream */ }) },
	};
	return { context: context as unknown as Plugin.Context, app: context.app, models, sessionHook, registerRpc: context.rpc.register, methods, tools, hooks, model, provider, registrations };
}

describe("V2 compatibility adapter", () => {
	const event = vi.fn();
	const callback = vi.fn();
	type Fetch = NonNullable<NonNullable<Parameters<typeof createOpenAI>[0]>["fetch"]>;
	const transport = vi.fn<Fetch>(async () => new Response("ok"));
	const loader = vi.fn(async (getAuth: () => Promise<unknown>): Promise<{ readonly apiKey: string; readonly fetch: Fetch }> => {
		await getAuth();
		return { apiKey: "placeholder", fetch: transport };
	});
	beforeEach(() => {
		vi.clearAllMocks();
		mocks.loadAccounts.mockResolvedValue({ activeIndex: 0, accounts: [{ refreshToken: "test-refresh", accessToken: "test-access", expiresAt: 123 }] });
		callback.mockResolvedValue({ type: "success", access: "new-access", refresh: "new-refresh", expires: 456 });
		mocks.runtime.mockResolvedValue({ event, switchAccount: mocks.switchAccount, auth: { loader, methods: [
			{ type: "oauth", label: "Interactive setup", authorize: mocks.interactive },
			{ type: "oauth", label: "Codex OAuth (Open URL Manually)", authorize: async () => ({ url: "https://example.com", instructions: "Sign in", method: "auto", callback }) },
			{ type: "oauth", label: "Manual", authorize: async () => ({ url: "https://example.com", instructions: "Paste code", method: "code", callback }) },
		] }, tool: {
			"codex-test": { description: "Example", args: { value: z.number().default(2) }, execute: async (input: { value: number }) => String(input.value) },
			"codex-meta": { description: "Meta", args: {}, execute: async () => ({ output: "done", metadata: { source: "test" } }) },
		} });
	});
	afterEach(() => vi.restoreAllMocks());

	type HostOptions = Parameters<NonNullable<AISDKHooks["language"]["language"]>["doStream"]>[0];
	type ResponsesModel = ReturnType<ReturnType<typeof createOpenAI>["languageModel"]>;
	type ResponsesOptions = Parameters<ResponsesModel["doStream"]>[0];
	type V2Model = ResponsesModel & { doStream(options: HostOptions): ReturnType<ResponsesModel["doStream"]> };

	async function language(h: ReturnType<typeof host>, fetch: Fetch, options: AISDKHooks["sdk"]["options"] = {}) {
		loader.mockResolvedValueOnce({ apiKey: "placeholder", fetch });
		const sdkEvent: AISDKHooks["sdk"] = { model: h.model, package: h.provider.package, options };
		await h.hooks.get("sdk")?.(sdkEvent);
		const sdk: { languageModel(id: string): V2Model } | undefined = sdkEvent.sdk;
		if (!sdk) throw new Error("Expected the Codex SDK");
		return sdk.languageModel(h.model.modelID);
	}

	// The surface probe warn-logs once per process, so this case has to be the
	// first setupV2 call in the file — the module-level flag is consumed by it.
	it("warn-logs once when the connected SDK surface misses expected members", async () => {
		const h = host();
		const context = { ...h.context, rpc: undefined } as unknown as Plugin.Context;
		// The probe warns first; setup still fails later when the missing member is called.
		await expect(setupV2(context, mocks.runtime)).rejects.toThrow();
		expect(mocks.logWarn).toHaveBeenCalledTimes(1);
		expect(mocks.logWarn.mock.calls[0]?.[0]).toContain("@opencode/plugin");
		expect(mocks.logWarn.mock.calls[0]?.[1]).toMatchObject({ missing: "rpc.register" });
		const second = host();
		const broken = { ...second.context, tool: undefined } as unknown as Plugin.Context;
		await expect(setupV2(broken, mocks.runtime)).rejects.toThrow();
		expect(mocks.logWarn).toHaveBeenCalledTimes(1);
	});

	it("dispatches picker reads and switches through the location's runtime", async () => {
		const h = host();
		const list = [{ index: 1, label: "Fixture", enabled: true, active: true, fingerprint: "0123456789abcdef" }];
		mocks.listAccounts.mockResolvedValueOnce(list);
		mocks.switchAccount.mockResolvedValueOnce({ kind: "ok", label: "Internal label" });
		const cleanup = await setupV2(h.context, mocks.runtime);
		try {
			expect(mocks.runtime).toHaveBeenCalledWith({ directory: h.context.location.directory });
			const [definition, handlers] = h.registerRpc.mock.calls[0]!;
			expect(definition).toBe(CodexStatusRpc);
			const signal = new AbortController().signal;
			const rpcContext = { signal, error: vi.fn() };
			await expect(handlers.listAccounts?.({}, rpcContext)).resolves.toEqual(list);
			const input = { index: 1, fingerprint: "0123456789abcdef" };
			await expect(handlers.switchAccount?.(input, rpcContext)).resolves.toEqual({ kind: "ok" });
			expect(mocks.switchAccount).toHaveBeenCalledWith(1, { fingerprint: input.fingerprint, signal });
		} finally {
			await cleanup();
		}
	});

	it("names the SDK members the adapter expects but the host lacks", () => {
		const h = host();
		expect(missingV2SdkSurface(h.context)).toEqual([]);
		const withoutTool = { ...h.context, tool: { transform: "nope" } } as unknown as Plugin.Context;
		expect(missingV2SdkSurface(withoutTool)).toEqual(["tool.transform"]);
		const withoutNested = { ...h.context, integration: { ...h.context.integration, connection: {} } } as unknown as Plugin.Context;
		expect(missingV2SdkSurface(withoutNested)).toEqual([
			"integration.connection.active",
			"integration.connection.resolve",
		]);
		const withoutConnection = { ...h.context, integration: { ...h.context.integration, connection: undefined } } as unknown as Plugin.Context;
		expect(missingV2SdkSurface(withoutConnection)).toEqual([
			"integration.connection.active",
			"integration.connection.resolve",
			"integration.connection",
		]);
		// An intermediate member that is a *callable* namespace (a function
		// carrying properties, e.g. `event` with `event.subscribe`) must still
		// be walked — it is not "missing" merely for being a function.
		const callableIntegration = {
			...h.context,
			integration: Object.assign(() => undefined, h.context.integration),
		} as unknown as Plugin.Context;
		expect(missingV2SdkSurface(callableIntegration)).toEqual([]);
		const callableEvent = {
			...h.context,
			event: Object.assign(() => undefined, h.context.event),
		} as unknown as Plugin.Context;
		expect(missingV2SdkSurface(callableEvent)).toEqual([]);
	});

	it("uses a distinct provider package so V2 cannot rewrite the transport to native OpenAI", async () => {
		const h = host();
		const cleanup = await setupV2(h.context, mocks.runtime);
		expect(h.model.package).toMatch(/^aisdk:file:.*opencode-v2-provider\.(ts|js)$/);
		expect(h.provider.package).not.toBe(h.model.package);
		const sdkEvent: AISDKHooks["sdk"] = { model: h.model, package: h.model.package, options: {} };
		await h.hooks.get("sdk")?.(sdkEvent);
		expect(sdkEvent.sdk).toBeDefined();
		expect(loader).toHaveBeenCalled();
		expect(h.context.aisdk.hook).toHaveBeenCalledWith("sdk", expect.any(Function), { providerID: "openai" });
		await cleanup();
		expect(event).toHaveBeenCalledWith(expect.objectContaining({ event: expect.objectContaining({ type: "server.instance.disposed" }) }));
	});

	it("reroutes mixed-case unknown GPT chat selectors through the shared runtime", async () => {
		const h = host();
		h.model.modelID = Model.ID.make("Gpt-6.3-Unreleased-high");
		const cleanup = await setupV2(h.context, mocks.runtime);
		expect(h.model.package).toMatch(/^aisdk:file:.*opencode-v2-provider\.(ts|js)$/);
		await cleanup();
	});

	it.each(["API key", "no connection or pool"])("keeps OpenAI native and hides persistent-24h with %s", async (mode) => {
		const h = host();
		h.app.version = "2.5.1";
		const astraID = Model.ID.make("gpt-6.3-astra");
		h.models.set(astraID, Model.Info.default(h.provider.id, astraID));
		if (mode === "API key") {
			vi.mocked(h.context.integration.connection.active).mockResolvedValue(Connection.EnvInfo.make({ type: "env", name: "OPENAI_API_KEY" }));
			vi.mocked(h.context.integration.connection.resolve).mockResolvedValue(Credential.Key.make({ type: "key", key: "fixture" }));
		} else {
			mocks.loadAccounts.mockResolvedValue(null);
		}
		const original = h.provider.package;
		const cleanup = await setupV2(h.context, mocks.runtime);
		expect(h.provider.package).toBe(original);
		expect(h.models.get(astraID)?.variants).toEqual([]);
		await h.hooks.get("sdk")?.({ model: h.model, package: original, options: {} });
		expect(loader).not.toHaveBeenCalled();
		await cleanup();
	});

	it.each(["doGenerate", "doStream"] as const)("preserves multi-turn history before %s serialization", async (method) => {
		const h = host();
		const cleanup = await setupV2(h.context, mocks.runtime);
		const captured: Record<string, unknown>[] = [];
		const stop = new Error("captured request");
		const model = await language(h, async (_input, init) => {
			captured.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
			throw stop;
		});
		const options: Parameters<typeof model.doGenerate>[0] = {
			providerOptions: { openai: { store: true, previousResponseId: "resp_old", conversation: "conv_old", parallelToolCalls: false } },
			prompt: [
				{ role: "user", content: [{ type: "text", text: "hi" }] },
				{ role: "assistant", content: [
					{ type: "text", text: "Hello!", providerOptions: { openai: { itemId: "msg_previous" } } },
					{ type: "reasoning", text: "", providerOptions: { openai: { itemId: "rs_previous", reasoningEncryptedContent: "encrypted-history" } } },
					{ type: "tool-call", toolCallId: "call_limits", toolName: "codex_limits", input: "{}" },
				] },
				{ role: "tool", content: [{ type: "tool-result", toolCallId: "call_limits", toolName: "codex_limits", output: { type: "text", value: "Quota available" } }] },
				{ role: "user", content: [{ type: "text", text: "what are my limits?" }] },
			],
		};
		try {
			await expect(model[method](options)).rejects.toThrow("captured request");
			expect(captured).toHaveLength(1);
			const body = captured[0]!;
			expect(body).toMatchObject({ store: false, parallel_tool_calls: false });
			expect(body).not.toHaveProperty("previous_response_id");
			expect(body).not.toHaveProperty("conversation");
			expect(body.input).toEqual(expect.arrayContaining([
				expect.objectContaining({ role: "assistant", content: "Hello!" }),
				expect.objectContaining({ type: "reasoning", encrypted_content: "encrypted-history" }),
				expect.objectContaining({ type: "function_call", call_id: "call_limits" }),
				expect.objectContaining({ type: "function_call_output", call_id: "call_limits", output: "Quota available" }),
			]));
			expect(body.input).not.toEqual(expect.arrayContaining([expect.objectContaining({ type: "item_reference" })]));
			expect(options.providerOptions?.openai?.store).toBe(true);
		} finally {
			await cleanup();
		}
	});

	it.each(["doGenerate", "doStream"] as const)("derives prompt_cache_key from the session affinity headers before %s (#296)", async (method) => {
		const h = host();
		const cleanup = await setupV2(h.context, mocks.runtime);
		const captured: Record<string, unknown>[] = [];
		const stop = new Error("captured request");
		const model = await language(h, async (_input, init) => {
			captured.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
			throw stop;
		});
		const affinity = `ses_${"a1".repeat(32)}`;
		const prompt: Parameters<typeof model.doGenerate>[0]["prompt"] = [
			{ role: "user", content: [{ type: "text", text: "run it" }] },
			{ role: "assistant", content: [{ type: "tool-call", toolCallId: "call_1", toolName: "bash", input: "{}" }] },
			{ role: "tool", content: [{ type: "tool-result", toolCallId: "call_1", toolName: "bash", output: { type: "text", value: "done" } }] },
		];
		try {
			// OpenCode's AI SDK bridge forwards these headers but not LLMRequest.promptCacheKey.
			await expect(model[method]({
				prompt,
				headers: { "x-session-affinity": affinity, "X-Session-Id": affinity, "x-opencode-session": affinity },
			})).rejects.toThrow("captured request");
			await expect(model[method]({
				prompt,
				headers: { "x-session-affinity": affinity },
				providerOptions: { openai: { promptCacheKey: "host-supplied" } },
			})).rejects.toThrow("captured request");
			await expect(model[method]({ prompt })).rejects.toThrow("captured request");
			expect(captured).toHaveLength(3);
			expect(captured[0]!.prompt_cache_key).toBe("a1".repeat(32));
			expect(captured[1]!.prompt_cache_key).toBe("host-supplied");
			expect(captured[2]).not.toHaveProperty("prompt_cache_key");
		} finally {
			await cleanup();
		}
	});

	it("falls back to provider-configured session affinity headers when the call carries none", async () => {
		const h = host();
		const cleanup = await setupV2(h.context, mocks.runtime);
		const configured = `ses_${"c3".repeat(32)}`;
		const captured: Record<string, unknown>[] = [];
		const stop = new Error("captured request");
		const model = await language(h, async (_input, init) => {
			captured.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
			throw stop;
		}, { headers: { "x-session-affinity": configured } });
		const prompt: Parameters<typeof model.doGenerate>[0]["prompt"] = [
			{ role: "user", content: [{ type: "text", text: "hi" }] },
		];
		try {
			await expect(model.doGenerate({ prompt })).rejects.toThrow("captured request");
			// Per-call affinity headers still win over the provider-level ones.
			await expect(model.doGenerate({ prompt, headers: { "x-session-affinity": "per-call" } }))
				.rejects.toThrow("captured request");
			expect(captured).toHaveLength(2);
			expect(captured[0]!.prompt_cache_key).toBe("c3".repeat(32));
			expect(captured[1]!.prompt_cache_key).toBe("per-call");
		} finally {
			await cleanup();
		}
	});

	it("normalizes session affinity headers like OpenCode's promptCacheKey", () => {
		const hex = "0f".repeat(32);
		expect(promptCacheKeyFromHeaders(undefined)).toBeUndefined();
		expect(promptCacheKeyFromHeaders({ "user-agent": "opencode/2.0.32", "x-session-affinity": "  " })).toBeUndefined();
		expect(promptCacheKeyFromHeaders({ "x-session-affinity": `ses_${hex}` })).toBe(hex);
		expect(promptCacheKeyFromHeaders({ "X-Session-Id": "ses_custom" })).toBe("ses_custom");
		expect(promptCacheKeyFromHeaders({ "x-opencode-session": "s1", "X-Session-Affinity": "s2" })).toBe("s2");
		const long = promptCacheKeyFromHeaders({ "x-session-affinity": `${"k".repeat(64)}-first` });
		expect(long).toMatch(/^[0-9a-f]{64}$/);
		expect(promptCacheKeyFromHeaders({ "x-session-affinity": `${"k".repeat(64)}-first` })).toBe(long);
		expect(promptCacheKeyFromHeaders({ "x-session-affinity": `${"k".repeat(64)}-second` })).not.toBe(long);
	});

	it("pins prompt_cache_key, session_id and conversation_id to the session for a tool call and its continuation", async () => {
		const h = host();
		const cleanup = await setupV2(h.context, mocks.runtime);
		const wire: Array<{ init: RequestInit | undefined }> = [];
		const stop = new Error("captured request");
		const model = await language(h, async (_input, init) => {
			wire.push({ init });
			throw stop;
		});
		const affinity = `ses_${"b2".repeat(32)}`;
		const headers = { "x-session-affinity": affinity, "X-Session-Id": affinity, "x-opencode-session": affinity };
		const toolCallTurn: Parameters<typeof model.doStream>[0]["prompt"] = [
			{ role: "system", content: "You are a coding agent." },
			{ role: "user", content: [{ type: "text", text: "run printf" }] },
		];
		const continuation: typeof toolCallTurn = [
			...toolCallTurn,
			{ role: "assistant", content: [
				{ type: "reasoning", text: "", providerOptions: { openai: { itemId: "rs_1", reasoningEncryptedContent: "enc" } } },
				{ type: "tool-call", toolCallId: "call_1", toolName: "bash", input: "{\"command\":\"printf ok\"}" },
			] },
			{ role: "tool", content: [{ type: "tool-result", toolCallId: "call_1", toolName: "bash", output: { type: "text", value: "ok" } }] },
		];
		try {
			for (const prompt of [toolCallTurn, continuation]) {
				await expect(model.doStream({ prompt, headers })).rejects.toThrow("captured request");
			}
			expect(wire).toHaveLength(2);
			const expected = "b2".repeat(32);
			for (const { init } of wire) {
				// Same hand-off as the V1 fetch pipeline in index.ts.
				const transformed = await transformRequestForCodex(
					init, "https://chatgpt.com/backend-api/codex/responses", { global: {}, models: {} }, true,
					JSON.parse(String(init?.body)) as Record<string, unknown>, { requestTransformMode: "native" },
				);
				const promptCacheKey = transformed?.body.prompt_cache_key;
				expect(promptCacheKey).toBe(expected);
				const codexHeaders = createCodexHeaders(transformed?.updatedInit, "acct", "token", { model: transformed?.body.model, promptCacheKey });
				expect(codexHeaders.get("session_id")).toBe(expected);
				expect(codexHeaders.get("conversation_id")).toBe(expected);
			}
		} finally {
			await cleanup();
		}
	});

	it.each(["v3", "v4"] as const)("sends %s prompt images and media tool results through the V4 SDK", async (version) => {
		const h = host();
		const cleanup = await setupV2(h.context, mocks.runtime);
		const outbound = vi.fn();
		try {
			const model = await language(h, async (_input, init) => {
				outbound(JSON.parse(String(init?.body)));
				throw new Error("captured request");
			});
			const bytes = new Uint8Array([1, 2, 3]);
			const url = new URL("https://example.test/tool.png");
			const document = { mediaType: "application/pdf", filename: "tool.pdf" } as const;
			const call = { type: "tool-call", toolCallId: "call_1", toolName: "inspect", input: {} } as const;
			const result = { type: "tool-result", toolCallId: call.toolCallId, toolName: call.toolName } as const;
			if (version === "v3") {
				const options: HostOptions = { prompt: [
					{ role: "user", content: [{ type: "file", mediaType: "image/png", data: bytes }] },
					{ role: "assistant", content: [call] },
					{ role: "tool", content: [{ ...result, output: { type: "content", value: [
						{ type: "image-url", url: url.href },
						{ ...document, type: "file-data", data: "BAUG" },
					] } }] },
				] };
				await expect(model.doStream(options)).rejects.toThrow("captured request");
			} else {
				const options: ResponsesOptions = { prompt: [
					{ role: "user", content: [{ type: "file", mediaType: "image/png", data: { type: "data", data: bytes } }] },
					{ role: "assistant", content: [call] },
					{ role: "tool", content: [{ ...result, output: { type: "content", value: [
						{ type: "file", mediaType: "image", data: { type: "url", url } },
						{ ...document, type: "file", data: { type: "data", data: "BAUG" } },
					] } }] },
				] };
				await expect(model.doStream(options)).rejects.toThrow("captured request");
			}
			expect(outbound.mock.calls).toEqual([[expect.objectContaining({ input: expect.arrayContaining([
				expect.objectContaining({ role: "user", content: [{ type: "input_image", image_url: "data:image/png;base64,AQID" }] }),
				{ type: "function_call_output", call_id: "call_1", output: [
					{ type: "input_image", image_url: url.href },
					{ type: "input_file", filename: "tool.pdf", file_data: "data:application/pdf;base64,BAUG" },
				] },
			]) })]]);
		} finally {
			await cleanup();
		}
	});

	it("offers persistent-24h only on pooled Astra and routes its native POST through the authenticated fetch", async () => {
		const h = host();
		const astraID = Model.ID.make("gpt-6.3-astra");
		const base = Model.Info.default(h.provider.id, astraID);
		base.variants = [{ id: Model.VariantID.make("persistent"), settings: { reasoningEffort: "disabled" } }];
		h.app.version = "2.5.1";
		h.provider.settings = { transport: "websocket", encoding: "zstd" };
		h.models.set(astraID, base);
		const response = new Response("synthetic stream");
		const fetcher = vi.fn<Fetch>().mockResolvedValue(response);
		loader.mockImplementationOnce(async (getAuth) => {
			await getAuth();
			return { apiKey: "placeholder", fetch: fetcher };
		});
		const dispose = await setupV2(h.context, mocks.runtime);
		try {
			const variant = Model.VariantID.make("persistent-24h");
			expect(h.models.get(astraID)?.variants).toMatchObject([
				{ id: "persistent", settings: { reasoningEffort: "disabled" } },
				{ id: variant, settings: { experimental: { persistentReasoning: { deadline: "24h" } },
					reasoningSummary: "detailed", textVerbosity: "medium", include: ["reasoning.encrypted_content"] } },
			]);
			expect(h.model.variants).toEqual([]);
			expect(h.provider.settings).toEqual({ transport: "websocket", encoding: "zstd" });
			const resolve = h.sessionHook.mock.calls.find(([name]) => name === "experimental.model.resolve")?.[1];
			const send = h.sessionHook.mock.calls.find(([name]) => name === "http.request")?.[1];
			if (!resolve || !send) throw new Error("Expected the native deadline hooks");
			const ordinary = {
				sessionID: Session.ID.make("ses_test"), agent: Agent.ID.make("build"), kind: "primary" as const,
				model: Model.Ref.make({ providerID: h.provider.id, id: astraID, variant: Model.VariantID.make("persistent") }),
			};
			const route = { ...ordinary, model: { ...ordinary.model, variant } };
			await resolve(ordinary);
			expect(ordinary.model.id).toBe(astraID);
			await resolve(route);
			const hidden = h.models.get(route.model.id);
			expect(hidden).toMatchObject({ enabled: false, modelID: astraID, package: "@opencode/ai/providers/azure/responses", settings: { encoding: "none", compaction: { type: "native" } } });
			expect(hidden?.settings).not.toHaveProperty("apiKey");
			const native = { model: astraID, include: ["reasoning.encrypted_content"], tools: [{ type: "clock" }], reasoning: { experimental: { persistent: { deadline: "24h" } } } };
			const body = { ...native, store: false, stream: true };
			const request = (data: unknown, headers: Record<string, string> = {}, suffix = "") => new Request(`${hidden?.settings?.baseURL}/responses${suffix}`, {
				method: "POST", body: JSON.stringify(data), headers,
			});
			await expect(send({ ...route, request: request({ ...body, reasoning: { effort: "disabled" } }) })).rejects.toThrow("did not encode");
			await expect(send({ ...route, request: request(body, { "content-encoding": "zstd" }) })).rejects.toThrow("HTTP route");
			await expect(send({ ...route, request: request({ ...body, truncation: "disabled" }) })).rejects.toThrow("did not encode");
			const compact = { ...route, kind: "compaction" as const, model: { ...ordinary.model, variant } };
			await resolve(compact);
			expect(compact.model).toEqual(route.model);
			const compactWire = { ...native, input: [{ type: "reasoning_deadline", id: "rd_1", deadline: "2026-12-16T00:00:00Z" }] };
			await expect(send({ ...compact, request: request({ ...compactWire, store: false }, {}, "/compact") })).rejects.toThrow("did not encode");
			await expect(send({ ...compact, request: request({ ...compactWire, input: [] }, {}, "/compact") })).rejects.toThrow("requires the active deadline");
			expect(fetcher).not.toHaveBeenCalled();
			const event = { ...route, request: request(body, { authorization: "fixture", "api-key": "fixture" }), response: undefined };
			await send(event);
			expect(event.response).toBe(response);
			const compactEvent = { ...compact, request: request(compactWire, {}, "/compact"), response: undefined };
			await send(compactEvent);
			expect(compactEvent.response).toBe(response);
			const checkpointWire = { ...native, input: [{ type: "compaction", encrypted_content: "fixture-checkpoint" }] };
			const checkpointEvent = { ...compact, request: request(checkpointWire, {}, "/compact"), response: undefined };
			await send(checkpointEvent);
			expect(checkpointEvent.response).toBe(response);
			const headers = { "content-type": "application/json", "user-agent": "opencode/2.5.1" };
			expect(fetcher.mock.calls).toEqual([
				["https://chatgpt.com/backend-api/codex/responses", { method: "POST", body: JSON.stringify(body), signal: event.request.signal, headers }],
				["https://chatgpt.com/backend-api/codex/responses/compact", { method: "POST", body: JSON.stringify(compactWire), signal: compactEvent.request.signal, headers }],
				["https://chatgpt.com/backend-api/codex/responses/compact", { method: "POST", body: JSON.stringify(checkpointWire), signal: checkpointEvent.request.signal, headers }],
			]);
		} finally {
			await dispose();
		}
	});

	it.each([
		["persistent", "disabled"],
		["high", "high"],
	])("sends Astra effort %s as %s and decodes the streamed tool call", async (reasoningEffort, wireEffort) => {
		const h = host();
		h.model.modelID = Model.ID.make("gpt-6.3-astra");
		const cleanup = await setupV2(h.context, mocks.runtime);
		const item = { type: "function_call", id: "fc_1", call_id: "call_1", name: "inspect" };
		const events = [
			{ type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "" } },
			{ type: "response.function_call_arguments.delta", item_id: item.id, output_index: 0, delta: "{}" },
			{ type: "response.output_item.done", output_index: 0, item: { ...item, arguments: "{}", status: "completed" } },
			{ type: "response.output_item.done", output_index: 1, item: { type: "compaction", id: "cmp_1", encrypted_content: "opaque" } },
			{ type: "response.completed", response: { usage: { input_tokens: 7, output_tokens: 3, total_tokens: 10 } } },
		];
		const outbound = vi.fn(async (_body: unknown) => new Response(
			events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""),
			{ headers: { "content-type": "text/event-stream" } },
		));
		try {
			const model = await language(h, async (_input, init) => {
				const request = await transformRequestForCodex(
					init, "https://chatgpt.com/backend-api/codex/responses", { global: {}, models: {} }, true,
					undefined, { requestTransformMode: "native" },
				);
				return outbound(JSON.parse(String(request?.updatedInit.body)));
			});
			const { stream } = await model.doStream({
				prompt: [{ role: "user", content: [{ type: "text", text: "Inspect" }] }],
				providerOptions: { openai: { reasoningEffort } },
				tools: [{ type: "function", name: "inspect", inputSchema: { type: "object", properties: {} } }],
			});
			const parts = [];
			for await (const part of stream) parts.push(part);
			expect(outbound.mock.calls).toEqual([[expect.objectContaining({
				model: "gpt-6.3-astra", reasoning: expect.objectContaining({ effort: wireEffort }), stream: true,
			})]]);
			expect(model.specificationVersion).toBe("v4");
			expect(parts.filter((part) => part.type !== "stream-start")).toMatchObject([
				{ type: "tool-input-start", id: "call_1", toolName: "inspect" },
				{ type: "tool-input-delta", id: "call_1", delta: "{}" },
				{ type: "tool-input-end", id: "call_1" },
				{ type: "tool-call", toolCallId: "call_1", toolName: "inspect", input: "{}" },
				{
					type: "finish", finishReason: { unified: "tool-calls" },
					usage: { inputTokens: { total: 7 }, outputTokens: { total: 3 } },
				},
			]);
		} finally {
			await cleanup();
		}
	});

	it.each(["doGenerate", "doStream"] as const)("emits strict:false for function tools that omit it so optional args stay optional (%s)", async (method) => {
		const h = host();
		const cleanup = await setupV2(h.context, mocks.runtime);
		const captured: Record<string, unknown>[] = [];
		const stop = new Error("captured request");
		const model = await language(h, async (_input, init) => {
			captured.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
			throw stop;
		});
		// Mirrors OpenCode's task tool: sessionID is optional because a fresh
		// subagent has no session to continue.
		const options: Parameters<typeof model.doGenerate>[0] = {
			prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
			tools: [
				{
					type: "function",
					name: "task",
					description: "Launch a subagent",
					inputSchema: {
						type: "object",
						properties: {
							prompt: { type: "string" },
							sessionID: { type: "string", description: "Existing subagent session to continue" },
						},
						required: ["prompt"],
						additionalProperties: false,
					},
				},
				{
					type: "function",
					name: "explicit_strict",
					inputSchema: { type: "object", properties: {} },
					strict: true,
				},
				{
					type: "function",
					name: "explicit_relaxed",
					inputSchema: { type: "object", properties: {} },
					strict: false,
				},
				{ type: "provider", id: "openai.web_search", name: "web_search", args: {} },
			],
		};
		try {
			await expect(model[method](options)).rejects.toThrow("captured request");
			expect(captured).toHaveLength(1);
			const tools = captured[0]!.tools as Array<Record<string, unknown>>;
			expect(tools.find((tool) => tool.name === "task")).toMatchObject({ strict: false });
			expect(tools.find((tool) => tool.name === "explicit_strict")).toMatchObject({ strict: true });
			expect(tools.find((tool) => tool.name === "explicit_relaxed")).toMatchObject({ strict: false });
			const providerTool = tools.find((tool) => tool.type === "web_search");
			expect(providerTool).toBeDefined();
			expect(providerTool).not.toHaveProperty("strict");
			expect(options.tools?.[0]).not.toHaveProperty("strict");
		} finally {
			await cleanup();
		}
	});

	it("adapts automatic and pasted-code OAuth without invoking terminal-interactive setup", async () => {
		const h = host();
		const cleanup = await setupV2(h.context, mocks.runtime);
		expect(h.methods.map((method) => method.method.label)).toEqual([
			"Codex OAuth (Add account — ChatGPT Plus/Pro)", "Codex OAuth (Open URL Manually)", "Manual",
		]);
		const browser = await h.methods[0]!.authorize({});
		expect(browser.mode).toBe("auto");
		expect(await browser.callback).toMatchObject({ type: "oauth", methodID: "codex-multi-0", refresh: "new-refresh" });
		expect(browser.instructions).toContain("Repeat opencode auth login");
		expect(browser.instructions).toContain(`localhost:${OAUTH_CALLBACK_PORT} on the OpenCode service host`);
		expect(browser.instructions).toContain("Codex OAuth (Device Code)");
		expect(browser.instructions).toContain("Codex OAuth (Manual URL Paste)");
		// OpenCode opens the returned URL on the client; the service must not
		// launch another browser for the same authorization attempt.
		expect(browser.url).toBe("https://example.com");
		expect(mocks.openBrowser).not.toHaveBeenCalled();
		expect(mocks.interactive).not.toHaveBeenCalled();
		mocks.openBrowser.mockClear();
		const link = await h.methods[1]!.authorize({});
		expect(link.instructions).toContain(`localhost:${OAUTH_CALLBACK_PORT} on the OpenCode service host`);
		expect(link.instructions).toContain("Codex OAuth (Device Code)");
		expect(link.instructions).toContain("Codex OAuth (Manual URL Paste)");
		await link.callback;
		expect(mocks.openBrowser).not.toHaveBeenCalled();
		const manual = await h.methods[2]!.authorize({});
		if (manual.mode !== "code") throw new Error("Expected code mode");
		await manual.callback("callback-code");
		expect(callback).toHaveBeenCalledWith("callback-code");
		callback.mockResolvedValue({ type: "failed" });
		await expect(manual.callback("invalid")).rejects.toThrow("sign-in failed");
		await cleanup();
	});

	it("pins host refresh to the original seat after the pool rotates its token", async () => {
		const h = host();
		const cleanup = await setupV2(h.context, mocks.runtime);
		const access = `header.${Buffer.from(JSON.stringify({
			"https://api.openai.com/auth": { chatgpt_account_id: "workspace", chatgpt_account_user_id: "member-b" },
		})).toString("base64url")}.signature`;
		mocks.loadAccounts.mockResolvedValue({ activeIndex: 0, accounts: [
			{ organizationId: "org", accountId: "workspace", accountUserId: "member-a", refreshToken: "rotated-a" },
			{ organizationId: "org", accountId: "workspace", accountUserId: "member-b", refreshToken: "rotated-b" },
		] });
		mocks.refresh.mockResolvedValue({ type: "success", access: "updated", refresh: "rotated-b", expires: 456 });
		const refreshed = await h.methods[0]!.refresh({ type: "oauth", methodID: "codex-multi-0", access, refresh: "old-b", expires: 0 });
		expect(mocks.refresh).toHaveBeenCalledWith({
			refreshToken: "old-b", organizationId: "org", accountId: "workspace", accountUserId: "member-b",
		});
		expect(refreshed).toMatchObject({ access: "updated", refresh: "rotated-b" });
		await cleanup();
	});

	it("chooses the access-token seat when several accounts share a refresh token", async () => {
		const h = host();
		const cleanup = await setupV2(h.context, mocks.runtime);
		const access = `header.${Buffer.from(JSON.stringify({
			"https://api.openai.com/auth": { chatgpt_account_id: "workspace", chatgpt_account_user_id: "member-b" },
		})).toString("base64url")}.signature`;
		mocks.loadAccounts.mockResolvedValue({ activeIndex: 0, accounts: [
			{ organizationId: "org", accountId: "workspace", accountUserId: "member-a", refreshToken: "shared" },
			{ organizationId: "org", accountId: "workspace", accountUserId: "member-b", refreshToken: "shared" },
		] });
		mocks.refresh.mockResolvedValue({ type: "success", access: "updated", refresh: "rotated", expires: 456 });
		const credential = { type: "oauth" as const, methodID: "codex-multi-0", access, refresh: "shared", expires: 0 };
		await h.methods[0]!.refresh(credential);
		expect(mocks.refresh).toHaveBeenCalledWith({
			refreshToken: "shared", organizationId: "org", accountId: "workspace", accountUserId: "member-b",
		});
		mocks.refresh.mockClear();
		await expect(h.methods[0]!.refresh({ ...credential, access: "unidentifiable" })).rejects.toThrow("ambiguous");
		expect(mocks.refresh).not.toHaveBeenCalled();
		await cleanup();
	});

	it("registers every runtime tool and retains validation, defaults, and metadata", async () => {
		const h = host();
		const cleanup = await setupV2(h.context, mocks.runtime);
		// The registry registration is the bridge's whole contract: every
		// runtime tool lands, none silently dropped.
		expect(h.tools.map((tool) => tool.name)).toEqual(["codex-test", "codex-meta"]);
		const tool = h.tools[0]!;
		expect(tool.input).toMatchObject({ type: "object" });
		const call = { signal: new AbortController().signal, progress: vi.fn() } as unknown as Parameters<typeof tool.execute>[1];
		await expect(tool.execute({}, call)).resolves.toEqual({ content: "2" });
		// Omitted input parses as {} so optional/defaulted args still apply.
		await expect(tool.execute(undefined, call)).resolves.toEqual({ content: "2" });
		await expect(tool.execute({ value: "wrong" }, call)).rejects.toThrow();
		// Structured results forward output as content and keep metadata.
		const meta = h.tools[1]!;
		await expect(meta.execute({}, call)).resolves.toEqual({ content: "done", metadata: { source: "test" } });
		await cleanup();
	});

	it("does not let an in-flight credential-event reload outlive teardown", async () => {
		const h = host();
		// The credential event fires once, then the stream idles — the consumer
		// is then parked inside reload() while cleanup aborts the subscription.
		(h.context as { event: unknown }).event = {
			subscribe: vi.fn(async function* () {
				yield { type: "credential.updated", location: h.context.location };
				await new Promise(() => {});
			}),
		};
		let releasePool: (value: unknown) => void = () => {};
		const poolGate = new Promise((resolve) => { releasePool = resolve; });
		mocks.loadAccounts
			// setup's own hasOAuth() probe resolves normally…
			.mockResolvedValueOnce({ activeIndex: 0, accounts: [{ refreshToken: "seed" }] })
			// …but the credential-event reload parks inside hasOAuth() until the
			// test releases it — i.e. teardown lands mid-reload.
			.mockImplementationOnce(() => poolGate);
		const cleanup = await setupV2(h.context, mocks.runtime);
		await vi.waitFor(() =>
			expect(mocks.loadAccounts.mock.calls.length).toBeGreaterThanOrEqual(2),
		);
		const teardown = cleanup();
		releasePool({ activeIndex: 0, accounts: [{ refreshToken: "fresh" }] });
		await teardown;
		// Abort landed before provider.reload(): the in-flight handler must be
		// awaited and must not reload the provider post-teardown.
		expect(h.context.provider.reload).not.toHaveBeenCalled();
	});

	it("hands the V1 loader a real model-keyed provider record", async () => {
		const h = host();
		const cleanup = await setupV2(h.context, mocks.runtime);
		const sdkEvent: AISDKHooks["sdk"] = {
			model: h.model,
			package: h.provider.package,
			options: { reasoningEffort: "high" },
		};
		await h.hooks.get("sdk")?.(sdkEvent);
		const provider = loader.mock.calls.at(-1)?.[1] as {
			options: Record<string, unknown>;
			models: Record<string, { id: string; name: string; status: string; options: object; variants: object }>;
		};
		// models:{} used to reach the loader — per-model config and prewarm
		// silently degraded. The record now mirrors the host's model inventory.
		expect(provider.options).toEqual({ reasoningEffort: "high" });
		expect(provider.models["gpt-5.5"]).toMatchObject({
			id: "gpt-5.5",
			name: "gpt-5.5",
			status: "active",
			options: {},
			variants: {},
			api: { id: "gpt-5.5", npm: "@ai-sdk/openai" },
		});
		await cleanup();
	});

	it("skips disabled pool accounts when resolving the request credential", async () => {
		mocks.loadAccounts.mockResolvedValue({ activeIndex: 0, accounts: [
			{ refreshToken: "disabled-refresh", enabled: false },
			{ refreshToken: "enabled-refresh", accessToken: "enabled-access", expiresAt: 42 },
		] });
		const h = host();
		const cleanup = await setupV2(h.context, mocks.runtime);
		let getAuth: (() => Promise<unknown>) | undefined;
		loader.mockImplementationOnce(async (resolve) => {
			getAuth = resolve as () => Promise<unknown>;
			return { apiKey: "placeholder", fetch: transport };
		});
		await h.hooks.get("sdk")?.({ model: h.model, package: h.provider.package, options: {} });
		if (getAuth === undefined) throw new Error("loader did not capture resolveAuth");
		await expect(getAuth()).resolves.toMatchObject({ refresh: "enabled-refresh", access: "enabled-access" });
		await cleanup();
	});

	it("falls back to the host openai connection when every pooled account is disabled", async () => {
		mocks.loadAccounts.mockResolvedValue({ activeIndex: 0, accounts: [
			{ refreshToken: "disabled-refresh", enabled: false },
		] });
		const h = host();
		const connection = h.context.integration.connection as unknown as {
			active: ReturnType<typeof vi.fn>;
			resolve: ReturnType<typeof vi.fn>;
		};
		connection.active.mockResolvedValue({ id: "host-conn" });
		connection.resolve.mockResolvedValue({ type: "oauth", methodID: "chatgpt-browser", access: "host-access", refresh: "host-refresh", expires: 9 });
		const cleanup = await setupV2(h.context, mocks.runtime);
		let getAuth: (() => Promise<unknown>) | undefined;
		loader.mockImplementationOnce(async (resolve) => {
			getAuth = resolve as () => Promise<unknown>;
			return { apiKey: "placeholder", fetch: transport };
		});
		await h.hooks.get("sdk")?.({ model: h.model, package: h.provider.package, options: {} });
		if (getAuth === undefined) throw new Error("loader did not capture resolveAuth");
		// The host credential may still serve requests outside the managed pool —
		// the same path codex-doctor surfaces as a finding.
		await expect(getAuth()).resolves.toMatchObject({ access: "host-access" });
		await cleanup();
	});

	it("points at codex-enable when the pool flips to all-disabled before a request", async () => {
		// Enabled at setup so the adapter arms; the pool then flips all-disabled
		// before the first request resolves its credential.
		mocks.loadAccounts.mockResolvedValue({ activeIndex: 0, accounts: [
			{ refreshToken: "enabled-refresh" },
		] });
		const h = host();
		const cleanup = await setupV2(h.context, mocks.runtime);
		mocks.loadAccounts.mockResolvedValue({ activeIndex: 0, accounts: [
			{ refreshToken: "disabled-refresh", enabled: false },
		] });
		let getAuth: (() => Promise<unknown>) | undefined;
		loader.mockImplementationOnce(async (resolve) => {
			getAuth = resolve as () => Promise<unknown>;
			return { apiKey: "placeholder", fetch: transport };
		});
		await h.hooks.get("sdk")?.({ model: h.model, package: h.provider.package, options: {} });
		if (getAuth === undefined) throw new Error("loader did not capture resolveAuth");
		await expect(getAuth()).rejects.toThrow("codex-enable");
		await cleanup();
	});

	it("forwards provider options the host resolved into the OpenAI SDK factory", async () => {
		const h = host();
		const cleanup = await setupV2(h.context, mocks.runtime);
		await h.hooks.get("sdk")?.({
			model: { ...h.model, headers: { "x-model": "yes" } },
			package: h.provider.package,
			options: {
				organization: "org-1",
				project: "proj-1",
				name: "custom-openai",
				headers: { "x-provider": "yes", "x-model": "provider-wins-not" },
				ignored: 42,
			},
		});
		expect(createOpenAI).toHaveBeenCalledWith(expect.objectContaining({
			apiKey: "placeholder",
			organization: "org-1",
			project: "proj-1",
			name: "custom-openai",
			// Model headers override provider-level headers on the same key.
			headers: { "x-provider": "yes", "x-model": "yes" },
			fetch: expect.any(Function),
		}));
		await cleanup();
	});

	it("disposes every SDK registration on unload", async () => {
		const h = host();
		const cleanup = await setupV2(h.context, mocks.runtime);
		expect(h.registrations).toHaveLength(6);
		await cleanup();
		for (const registration of h.registrations) {
			expect(registration.dispose).toHaveBeenCalledTimes(1);
		}
	});

	it("sends the generated user-agent on non-POST requests too", async () => {
		const fetcher = vi.fn(async (_input: Request | string | URL, _init?: RequestInit) => new Response("ok"));
		await createV2Fetch(fetcher, "2.0.16")("https://example.com/models", {
			method: "GET", headers: { "x-test": "preserved" },
		});
		const input = fetcher.mock.calls[0]![0];
		expect(input).toBeInstanceOf(Request);
		const headers = new Headers((input as Request).headers);
		expect(headers.get("user-agent")).toBe("opencode/2.0.16");
		expect(headers.get("x-test")).toBe("preserved");
	});

	it.each([
		"{broken json",
		"42",
		'["an", "array"]',
		"plain text body",
	] as const)("passes a non-object POST body through untouched (%s)", async (raw) => {
		const fetcher = vi.fn(async (_input: Request | string | URL, _init?: RequestInit) => new Response("ok"));
		await createV2Fetch(fetcher, "2.0.16")("https://example.com/responses", { method: "POST", body: raw });
		const input = fetcher.mock.calls[0]![0];
		expect(input).toBeInstanceOf(Request);
		expect(await (input as Request).text()).toBe(raw);
		expect(new Headers((input as Request).headers).get("user-agent")).toBe("opencode/2.0.16");
	});

	it("enforces stateless wire defaults and preserves headers and cancellation", async () => {
		const abort = new AbortController();
		const fetcher = vi.fn(async (_input: Request | string | URL, _init?: RequestInit) => new Response("ok"));
		await createV2Fetch(fetcher, "2.0.16")("https://example.com/responses", {
			method: "POST", headers: { "x-test": "preserved" }, signal: abort.signal,
			body: JSON.stringify({ model: "gpt-5.5", store: true, include: ["other"] }),
		});
		const init = fetcher.mock.calls[0]![1]!;
		expect(JSON.parse(String(init.body))).toMatchObject({ store: false, include: ["other", "reasoning.encrypted_content"] });
		expect(new Headers(init.headers).get("x-test")).toBe("preserved");
		expect(new Headers(init.headers).get("user-agent")).toBe("opencode/2.0.16");
		abort.abort();
		expect(init.signal?.aborted).toBe(true);
	});
});

it("isolates simultaneous V2 location storage and path listeners", async () => {
	const first = createStorageScope();
	const second = createStorageScope();
	const listener = vi.fn();
	const previous = getStoragePath();
	await Promise.all([
		first(async () => {
			setStoragePathDirect("/tmp/opencode/first.json");
			subscribeToStoragePathChanges(listener);
			await Promise.resolve();
			expect(getStoragePath()).toBe("/tmp/opencode/first.json");
		}),
		second(async () => {
			setStoragePathDirect("/tmp/opencode/second.json");
			await Promise.resolve();
			expect(getStoragePath()).toBe("/tmp/opencode/second.json");
		}),
	]);
	expect(listener).not.toHaveBeenCalled();
	expect(getStoragePath()).toBe(previous);
});
