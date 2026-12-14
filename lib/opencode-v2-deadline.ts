import { Model, type Plugin } from "@opencode/plugin";
import type { SessionHooks } from "@opencode/plugin/promise/session";
import { GPT_63_ASTRA_MODEL_ID } from "./request/helpers/model-map.js";
import { hasPersistentDeadline, PERSISTENT_DEADLINE } from "./request/helpers/persistent-effort.js";
import { isRecord } from "./utils.js";

const variantID = Model.VariantID.make("persistent-24h");
const nativeID = Model.ID.make("oc-codex-internal-astra-deadline");
// The host's Azure Responses proxy route uses the OpenAI codec but never opens
// a WebSocket to a non-Azure endpoint. This URL is intercepted, never dialed.
const nativeBaseURL = "https://oc-codex-deadline.invalid";
const nativePackage = "@opencode/ai/providers/azure/responses";
const encrypted = "reasoning.encrypted_content";
const variant = {
	id: variantID,
	settings: {
		experimental: { persistentReasoning: { deadline: PERSISTENT_DEADLINE } },
		reasoningSummary: "detailed",
		textVerbosity: "medium",
		include: [encrypted],
		store: false,
		transport: "http",
	},
};

type DeadlineRoute = {
	readonly enabled: () => boolean;
	readonly pooledPackage: string;
	readonly send: (init: RequestInit, compact: boolean) => Promise<Response>;
	readonly track: (registration: { dispose: () => Promise<void> }) => void;
};

export async function registerPersistentDeadline(context: Plugin.Context, route: DeadlineRoute) {
	const version = /^2\.(\d+)\.(\d+)(?:$|[-+])/.exec(context.app.version);
	// 2.5.1 is the first host verified with this codec. The HTTP hook also
	// checks the serialized contract before any request reaches the pool.
	if (!version || Number(version[1]) < 5 || (Number(version[1]) === 5 && Number(version[2]) < 1) ||
		typeof context.session?.hook !== "function") return;

	// The bundled host supports a replacement response; the minimum SDK's
	// declaration predates that optional field.
	type HttpRequest = SessionHooks["http.request"] & { response?: Response };
	route.track(await context.session.hook("http.request", async (event: HttpRequest) => {
		if (event.model.id !== nativeID) return;
		const request = event.request;
		const compact = event.kind === "compaction";
		const path = compact ? "/responses/compact" : "/responses";
		if (!route.enabled() || event.model.variant !== variantID || (!compact && event.kind !== "primary") ||
			request.url !== `${nativeBaseURL}${path}` || request.method !== "POST" || request.headers.has("content-encoding")) {
			throw new Error("Astra persistent-24h requires the pooled native Responses HTTP route");
		}
		const body: unknown = await request.json();
		if (!isRecord(body) || body.model !== GPT_63_ASTRA_MODEL_ID ||
			(compact ? "store" in body || "stream" in body : body.store !== false || body.stream !== true) ||
			"truncation" in body || !Array.isArray(body.include) || !body.include.includes(encrypted) ||
			!isRecord(body.reasoning) || !hasPersistentDeadline(body.reasoning) || "effort" in body.reasoning ||
			!Array.isArray(body.tools) || !body.tools.some((tool: unknown) => isRecord(tool) && tool.type === "clock") ||
			"previous_response_id" in body || "conversation" in body) {
			throw new Error("OpenCode did not encode the native Astra persistent-24h contract");
		}
		// Never compact a text-only projection that lost both the active deadline
		// and any prior checkpoint: that could start a new deadline instead.
		if (compact && (!Array.isArray(body.input) || !body.input.some((item: unknown) =>
			isRecord(item) && ((item.type === "reasoning_deadline" && typeof item.id === "string" &&
				item.id.length > 0 && typeof item.deadline === "string") ||
				(item.type === "compaction" && typeof item.encrypted_content === "string" && item.encrypted_content.length > 0))))) {
			throw new Error("Astra persistent-24h compaction requires the active deadline or a checkpoint");
		}
		// Do not forward credentials or routing headers supplied by the host.
		// The pool owns authorization, account selection and turn-state headers.
		event.response = await route.send({
			method: "POST",
			headers: { "content-type": "application/json", "user-agent": `opencode/${context.app.version}` },
			body: JSON.stringify(body),
			signal: request.signal,
		}, compact);
	}, { providerID: "openai" }));

	route.track(await context.session.hook("experimental.model.resolve", (event) => {
		const { providerID, id, variant: selected } = event.model;
		if (id !== GPT_63_ASTRA_MODEL_ID || selected !== variantID) return;
		if (!route.enabled()) throw new Error("Astra persistent-24h requires a compatible Codex pool");
		if (event.kind === "title") {
			event.model = Model.Ref.make({ providerID, id });
			return;
		}
		if (event.kind !== "primary" && event.kind !== "compaction") {
			throw new Error("Astra persistent-24h requires a primary session or native compaction request");
		}
		event.model = Model.Ref.make({ providerID, id: nativeID, variant: variantID });
	}, { providerID: "openai" }));

	route.track(await context.model.transform((editor) => {
		const astra = editor.get("openai", GPT_63_ASTRA_MODEL_ID);
		if (!route.enabled() || !astra?.enabled || astra.modelID !== GPT_63_ASTRA_MODEL_ID ||
			astra.package !== route.pooledPackage) return;
		editor.update("openai", nativeID, (draft) => {
			Object.assign(draft, structuredClone(astra), {
				id: nativeID,
				enabled: false,
				package: nativePackage,
				settings: { baseURL: nativeBaseURL, encoding: "none", compaction: { type: "native" } },
				variants: [structuredClone(variant)],
			});
		});
		editor.update("openai", astra.id, (draft) => {
			draft.variants = [...draft.variants.filter((entry) => entry.id !== variantID), structuredClone(variant)];
		});
	}));
}
