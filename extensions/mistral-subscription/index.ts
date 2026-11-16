/**
 * Mistral subscription provider for OMP.
 *
 * Registers the provider `mistral-subscription`, which authenticates through
 * Mistral's browser sign-in (the flow Mistral Vibe's CLI uses on
 * console.mistral.ai) and then calls Mistral's chat endpoint with the API key
 * that flow returns. Usage is billed against the Mistral plan attached to the
 * signed-in account (Pro or higher) rather than a separate pay-as-you-go key.
 *
 * Port of https://github.com/5omeOtherGuy/pi-mistral-subscription to OMP's
 * extension API. Two differences: `api: "openai-completions"`, because OMP has
 * no `mistral-conversations` transport and its built-in `mistral` provider uses
 * the same wire contract, and a baseUrl carrying the `/v1` suffix that contract
 * needs.
 *
 * Model costs are Mistral's public list prices (USD per million tokens) for the
 * same models, so OMP reports a notional spend. The subscription plan covers
 * these calls, so no invoice matches the figure.
 *
 * `/usage` is backed by Mistral's documented billing endpoints
 * (`GET /v1/billing/budget` and `GET /v1/billing/subscription`), which report
 * the organization's API and Vibe Code budgets for the current billing period.
 * The local ledger behind `/mistral-credits` remains as a per-install,
 * per-model token record.
 */

import type { ExtensionAPI, ProviderModelConfig } from "@oh-my-pi/pi-coding-agent";
import type {
	UsageFetchContext,
	UsageFetchParams,
	UsageLimit,
	UsageProvider,
	UsageReport,
	UsageStatus,
} from "@oh-my-pi/pi-ai";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const PROVIDER_ID = "mistral-subscription";
const API_PROVIDER_ID = "mistral-api";
const BASE_URL = "https://api.mistral.ai/v1";
const BUDGET_URL = `${BASE_URL}/billing/budget`;
const SUBSCRIPTION_URL = `${BASE_URL}/billing/subscription`;

const BROWSER_AUTH_BASE_URL = "https://console.mistral.ai";
const BROWSER_AUTH_API_BASE_URL = "https://console.mistral.ai/api";
const SIGN_IN_PATH = "/vibe/sign-in";
const POLL_INTERVAL_MS = 3000;
const API_KEY_EXPIRES_MS = 10 * 365 * 24 * 60 * 60 * 1000;

type SignInProcess = {
	processId: string;
	signInUrl: string;
	pollUrl: string;
	expiresAt: number;
};

type PollResult = {
	status: "pending" | "completed" | "expired" | "denied" | "error";
	exchangeToken?: string;
	message?: string;
};

type LoginCallbacks = {
	onAuth: (info: { url: string; instructions?: string }) => void;
	onProgress?: (message: string) => void;
	onPrompt?: (prompt: { message: string; placeholder?: string; secret?: boolean }) => Promise<string>;
	signal?: AbortSignal;
};

/** Narrow a decoded JSON body at the network boundary, once per response. */
function asRecord(value: unknown, message: string): Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw new Error(`${message}: malformed JSON response`);
	}
	return value as Record<string, unknown>;
}

function asOptionalRecord(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

function finiteNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function parseTimestamp(value: unknown): number | undefined {
	if (typeof value !== "string" || value.length === 0) return undefined;
	const parsed = Date.parse(value);
	return Number.isFinite(parsed) ? parsed : undefined;
}

/** Same thresholds OMP uses for every provider status badge. */
function usageStatus(usedFraction: number | undefined): UsageStatus {
	if (usedFraction === undefined) return "unknown";
	if (usedFraction >= 1) return "exhausted";
	if (usedFraction >= 0.9) return "warning";
	return "ok";
}

function requiredString(record: Record<string, unknown>, field: string, message: string): string {
	const value = record[field];
	if (typeof value === "string" && value.length > 0) return value;
	throw new Error(`${message}: response is missing "${field}"`);
}

/** Reject any URL the sign-in server returns outside its own origin. */
function assertUrlUnder(value: string, baseUrl: string, message: string): string {
	const url = new URL(value);
	const base = new URL(baseUrl);
	const basePath = base.pathname.replace(/\/$/, "");
	if (url.origin !== base.origin || (url.pathname !== basePath && !url.pathname.startsWith(`${basePath}/`))) {
		throw new Error(`${message}: unexpected URL ${value}`);
	}
	return value;
}

async function readJson(response: Response, message: string): Promise<unknown> {
	if (!response.ok) throw new Error(`${message}: HTTP ${response.status}`);
	try {
		return await response.json();
	} catch (error) {
		throw new Error(`${message}: malformed JSON response`, { cause: error });
	}
}

async function startSignIn(codeChallenge: string): Promise<SignInProcess> {
	const message = "Failed to start Mistral browser sign-in";
	const response = await fetch(`${BROWSER_AUTH_API_BASE_URL}${SIGN_IN_PATH}`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ code_challenge: codeChallenge, code_challenge_method: "S256" }),
	});
	const payload = asRecord(await readJson(response, message), message);

	const expiresAt = Date.parse(requiredString(payload, "expires_at", message));
	if (!Number.isFinite(expiresAt)) throw new Error(`${message}: invalid expires_at`);

	return {
		processId: requiredString(payload, "process_id", message),
		signInUrl: assertUrlUnder(requiredString(payload, "sign_in_url", message), BROWSER_AUTH_BASE_URL, message),
		pollUrl: assertUrlUnder(requiredString(payload, "poll_url", message), BROWSER_AUTH_API_BASE_URL, message),
		expiresAt,
	};
}

async function pollSignIn(pollUrl: string): Promise<PollResult> {
	const message = "Mistral sign-in status unavailable";
	const response = await fetch(assertUrlUnder(pollUrl, BROWSER_AUTH_API_BASE_URL, message));
	if (response.status === 410) return { status: "expired" };
	const payload = asRecord(await readJson(response, message), message);

	const status = payload.status;
	if (status !== "pending" && status !== "completed" && status !== "expired" && status !== "denied" && status !== "error") {
		throw new Error("Mistral sign-in returned an unknown state");
	}
	const exchangeToken = payload.exchange_token;
	const detail = payload.message;
	return {
		status,
		exchangeToken: typeof exchangeToken === "string" && exchangeToken.length > 0 ? exchangeToken : undefined,
		message: typeof detail === "string" && detail.length > 0 ? detail : undefined,
	};
}

async function waitForSignIn(attempt: SignInProcess, callbacks: LoginCallbacks): Promise<string> {
	while (Date.now() < attempt.expiresAt) {
		if (callbacks.signal?.aborted) throw new Error("Mistral sign-in cancelled");
		const result = await pollSignIn(attempt.pollUrl);
		switch (result.status) {
			case "pending": {
				const { promise, resolve } = Promise.withResolvers<void>();
				setTimeout(resolve, POLL_INTERVAL_MS);
				await promise;
				break;
			}
			case "completed":
				if (result.exchangeToken) return result.exchangeToken;
				throw new Error("Mistral sign-in completed without an exchange token");
			case "expired":
				throw new Error("Mistral sign-in expired, run /login again");
			case "denied":
				throw new Error("Mistral sign-in was denied");
			case "error":
				throw new Error(result.message ?? "Mistral sign-in failed");
		}
	}
	throw new Error("Mistral sign-in timed out");
}

async function exchangeForApiKey(processId: string, exchangeToken: string, codeVerifier: string): Promise<string> {
	const message = "Failed to exchange Mistral sign-in for an API key";
	const response = await fetch(`${BROWSER_AUTH_API_BASE_URL}${SIGN_IN_PATH}/${processId}/exchange`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ exchange_token: exchangeToken, code_verifier: codeVerifier }),
	});
	const payload = asRecord(await readJson(response, message), message);
	return requiredString(payload, "api_key", message);
}

const mistralOAuth = {
	name: "Mistral subscription (console.mistral.ai sign-in)",
	async login(callbacks: LoginCallbacks) {
		const codeVerifier = randomBytes(64).toString("base64url");
		const codeChallenge = createHash("sha256").update(codeVerifier, "ascii").digest("base64url");
		const attempt = await startSignIn(codeChallenge);
		callbacks.onAuth({
			url: attempt.signInUrl,
			instructions: "Sign in with your Mistral Pro (or higher) account, then return here.",
		});
		callbacks.onProgress?.("Waiting for Mistral sign-in to complete...");
		const exchangeToken = await waitForSignIn(attempt, callbacks);
		callbacks.onProgress?.("Exchanging sign-in for a Mistral API key...");
		const apiKey = await exchangeForApiKey(attempt.processId, exchangeToken, codeVerifier);
		return { access: apiKey, refresh: "mistral-browser-sign-in", expires: Date.now() + API_KEY_EXPIRES_MS };
	},
	async refreshToken(credentials: { access: string; refresh: string; expires: number }) {
		return { ...credentials, expires: Date.now() + API_KEY_EXPIRES_MS };
	},
	getApiKey(credentials: { access: string }) {
		return credentials.access;
	},
};

const TEXT_AND_IMAGE_INPUT: ProviderModelConfig["input"] = ["text", "image"];
const TEXT_INPUT: ProviderModelConfig["input"] = ["text"];
// Mistral accepts reasoning_effort values "none" and "high" only. The default
// is "low" because it maps to "none": cheapest option until a task needs it.
const MISTRAL_THINKING = {
	mode: "effort",
	efforts: ["low", "medium", "high", "xhigh"],
	defaultLevel: "low",
	effortMap: { low: "none", medium: "high", high: "high", xhigh: "high" },
} as NonNullable<ProviderModelConfig["thinking"]>;

// Mistral derives cache affinity from the top-level `prompt_cache_key`; without
// it only replica-local implicit cache is reachable. OMP sends the key when
// this compat axis is on, using the stable session id. The sparse compat type
// in this OMP version omits the resolved-only axis, so assert it.
const MISTRAL_COMPAT = {
	supportsMultipleSystemMessages: true,
	supportsPromptCacheKey: true,
	// Mistral streams and replays reasoning as typed `thinking` content parts,
	// not OpenAI/DeepSeek top-level reasoning fields.
	mistralReasoningContentParts: true,
} as unknown as ProviderModelConfig["compat"];

// Mistral's public list prices, USD per million tokens (docs.mistral.ai
// "API pricing"). Cached input bills at each model's published cached-input
// rate (often 10% of input, but GLM 5.3 Flash is $0.03 and DeepSeek V4.1
// Flash $0.007); cache writes are free. The subscription covers actual spend,
// so OMP reports a notional figure, but relative differences between models
// still guide routing.
const MODELS: ProviderModelConfig[] = ([
	{
		id: "mistral-medium-2604",
		name: "Mistral Medium 3.5 (subscription)",
		reasoning: true,
		thinking: MISTRAL_THINKING,
		input: TEXT_AND_IMAGE_INPUT,
		cost: { input: 1.5, output: 7.5, cacheRead: 0.15, cacheWrite: 0 },
		contextWindow: 262144,
		maxTokens: 32768,
	},
	{
		id: "mistral-small-latest",
		name: "Mistral Small 4 (subscription)",
		reasoning: true,
		thinking: MISTRAL_THINKING,
		input: TEXT_AND_IMAGE_INPUT,
		cost: { input: 0.15, output: 0.6, cacheRead: 0.015, cacheWrite: 0 },
		contextWindow: 256000,
		maxTokens: 32768,
	},
	{
		id: "mistral-large-latest",
		name: "Mistral Large 4 (subscription)",
		reasoning: false,
		input: TEXT_AND_IMAGE_INPUT,
		cost: { input: 0.7, output: 2.1, cacheRead: 0.07, cacheWrite: 0 },
		contextWindow: 262144,
		maxTokens: 32768,
	},
	{
		id: "devstral-medium-latest",
		name: "Devstral 2 (subscription)",
		reasoning: false,
		input: TEXT_INPUT,
		cost: { input: 0.4, output: 2, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 262144,
		maxTokens: 32768,
	},
	{
		id: "codestral-latest",
		name: "Codestral (subscription)",
		reasoning: false,
		input: TEXT_INPUT,
		cost: { input: 0.3, output: 0.9, cacheRead: 0.03, cacheWrite: 0 },
		contextWindow: 256000,
		maxTokens: 32768,
	},
	{
		id: "ministral-14b-2512",
		name: "Ministral 3 14B (subscription)",
		reasoning: false,
		input: TEXT_AND_IMAGE_INPUT,
		cost: { input: 0.2, output: 0.2, cacheRead: 0.02, cacheWrite: 0 },
		contextWindow: 262144,
		maxTokens: 32768,
	},
	{
		id: "ministral-8b-2512",
		name: "Ministral 3 8B (subscription)",
		reasoning: false,
		input: TEXT_AND_IMAGE_INPUT,
		cost: { input: 0.15, output: 0.15, cacheRead: 0.015, cacheWrite: 0 },
		contextWindow: 131072,
		maxTokens: 32768,
	},
	{
		id: "ministral-3b-2512",
		name: "Ministral 3 3B (subscription)",
		reasoning: false,
		input: TEXT_AND_IMAGE_INPUT,
		cost: { input: 0.1, output: 0.1, cacheRead: 0.01, cacheWrite: 0 },
		contextWindow: 131072,
		maxTokens: 32768,
	},
	// Z.ai's GLM 5.3, served through Mistral's own API (owned_by mistralai,
	// billing_model_name zai-glm-*), so it counts as available from Mistral.
	// No thinking surface is declared: Mistral exposes no documented
	// reasoning_effort control for it.
	{
		id: "zai-glm-5-3",
		name: "Z.ai GLM 5.3 via Mistral (subscription)",
		reasoning: true,
		input: TEXT_INPUT,
		cost: { input: 1.4, output: 4.4, cacheRead: 0.14, cacheWrite: 0 },
		contextWindow: 1048576,
		maxTokens: 32768,
	},
	// Multimodal Flash variant of GLM 5.3, same hosting and billing route.
	{
		id: "zai-glm-5-3-flash",
		name: "Z.ai GLM 5.3 Flash via Mistral (subscription)",
		reasoning: true,
		input: TEXT_AND_IMAGE_INPUT,
		cost: { input: 0.15, output: 0.5, cacheRead: 0.03, cacheWrite: 0 },
		contextWindow: 1048576,
		maxTokens: 32768,
	},
	// Mistral Vibe's own wire IDs. Vibe's CLI sends these; the plan's Vibe
	// quota maps them to Medium/Small list prices.
	{
		id: "mistral-vibe-cli-latest",
		name: "Mistral Vibe CLI (subscription)",
		reasoning: true,
		thinking: MISTRAL_THINKING,
		input: TEXT_AND_IMAGE_INPUT,
		cost: { input: 1.5, output: 7.5, cacheRead: 0.15, cacheWrite: 0 },
		contextWindow: 262144,
		maxTokens: 32768,
	},
	{
		id: "mistral-vibe-cli-with-tools",
		name: "Mistral Vibe CLI with tools (subscription)",
		reasoning: true,
		thinking: MISTRAL_THINKING,
		input: TEXT_AND_IMAGE_INPUT,
		cost: { input: 1.5, output: 7.5, cacheRead: 0.15, cacheWrite: 0 },
		contextWindow: 262144,
		maxTokens: 32768,
	},
	{
		id: "mistral-vibe-cli-fast",
		name: "Mistral Vibe CLI Fast (subscription)",
		reasoning: true,
		thinking: MISTRAL_THINKING,
		input: TEXT_AND_IMAGE_INPUT,
		cost: { input: 0.15, output: 0.6, cacheRead: 0.015, cacheWrite: 0 },
		contextWindow: 262144,
		maxTokens: 32768,
	},
] satisfies ProviderModelConfig[]).map((model) => ({
	...model,
	compat: MISTRAL_COMPAT,
}));

// Metadata rules for live-discovered ids. Exact curated ids keep their full
// entries; these prefixes attach verified prices and limits to new or
// versioned ids (mistral-medium-2604, mistral-large-2610, deepseek-…). First
// match wins.
const LIVE_METADATA_RULES: Array<{ prefix: RegExp; metadata: Omit<ProviderModelConfig, "id"> }> = [
	{ prefix: /^mistral-vibe-cli-fast/, metadata: MODELS.find((m) => m.id === "mistral-vibe-cli-fast")! },
	{ prefix: /^mistral-vibe-cli/, metadata: MODELS.find((m) => m.id === "mistral-vibe-cli-latest")! },
	{ prefix: /^mistral-medium-26/, metadata: MODELS[0] },
	{ prefix: /^mistral-large-26|^mistral-large-latest/, metadata: MODELS.find((m) => m.id === "mistral-large-latest")! },
	{ prefix: /^mistral-small/, metadata: MODELS.find((m) => m.id === "mistral-small-latest")! },
	{ prefix: /^devstral/, metadata: MODELS.find((m) => m.id === "devstral-medium-latest")! },
	{ prefix: /^codestral(?!-embed|-mamba)/, metadata: MODELS.find((m) => m.id === "codestral-latest")! },
	{ prefix: /^ministral-14b/, metadata: MODELS.find((m) => m.id === "ministral-14b-2512")! },
	{ prefix: /^ministral-8b/, metadata: MODELS.find((m) => m.id === "ministral-8b-2512")! },
	{ prefix: /^ministral-3b/, metadata: MODELS.find((m) => m.id === "ministral-3b-2512")! },
	{ prefix: /^zai-glm-5-3-flash/, metadata: MODELS.find((m) => m.id === "zai-glm-5-3-flash")! },
	{ prefix: /^zai-glm/, metadata: MODELS.find((m) => m.id === "zai-glm-5-3")! },
	{
		prefix: /^deepseek-v/,
		metadata: {
			name: "DeepSeek V4.1 Flash via Mistral (subscription)",
			reasoning: true,
			input: TEXT_AND_IMAGE_INPUT,
			cost: { input: 0.3, output: 1.2, cacheRead: 0.007, cacheWrite: 0 },
			contextWindow: 1048576,
			maxTokens: 32768,
			compat: MISTRAL_COMPAT,
		},
	},
];

// Live ids that are not chat-completion models (OCR, audio, embeddings,
// moderation, time series, code embeddings) never belong in the catalog.
const NON_CHAT_ID = /embed|ocr|voxtral|tts|transcribe|moderation|shieldstral|timestral|codestral-mamba/;

// Cheapest capable model per OMP role, for /mistral-optimise. The default and
// plan roles stay the user's choice; the rest move background work off the
// chosen model so a session costs the least without changing what answers.
const RECOMMENDED_ROLES = [
	["default", "mistral-subscription/mistral-medium-2604", "your choice; replace with the model you want to use"],
	["plan", "mistral-subscription/mistral-medium-2604", "usually the same as default; reasoning helps while planning"],
	["task", "mistral-subscription/zai-glm-5-3-flash", "subagents and background code work; cheapest 1M-context reasoning model"],
	["smol", "mistral-subscription/ministral-3b-2512", "titles, labels, trivial calls; cheapest model in the catalog"],
	["commit", "mistral-subscription/ministral-3b-2512", "commit messages are short and formulaic"],
	["title", "mistral-subscription/ministral-3b-2512", "session titles need a few cheap tokens"],
];

const CACHE_TIPS = [
	"OMP sends a stable prompt_cache_key per session, which is Mistral's documented cache affinity; keep one session per task.",
	"Cached input bills at each model's cacheRead rate (typically 10% of input); /mistral-credits shows cached tokens and the cache hit rate.",
	"Keep the system prompt and tool list identical across requests in a session so the prefix stays cacheable.",
	"Thinking defaults to low (maps to reasoning_effort none); switch with /model or :high only when needed.",
	"Route background work to task/smol roles instead of your chosen default; see /mistral-optimise.",
	"No subscription? Set MISTRAL_API_KEY and use mistral-api/ selectors instead; the catalog and prices are identical.",
];

const DEFAULT_CONTEXT_WINDOW = 128000;
const DEFAULT_MAX_TOKENS = 32768;

/**
 * Fetch Mistral's live model list and merge it with the curated catalog:
 * exact curated ids keep their verified entries; other chat ids get prices
 * and limits from the prefix rules; genuinely unknown ids appear with
 * conservative defaults and a zero cost (unpriced until curated); curated
 * ids missing from the live list (plan-gated) remain as fallbacks. Non-chat
 * ids (OCR, audio, embeddings, moderation, time series) are dropped.
 */
async function fetchLiveModels(apiKey: string | undefined): Promise<ProviderModelConfig[]> {
	// No credential yet (e.g. subscription before /login): keep the curated
	// catalog and skip a guaranteed 401 that would surface as a startup warning.
	if (!apiKey) return MODELS;
	const message = "Failed to fetch the Mistral model list";
	const response = await fetch(`${BASE_URL}/models`, {
		headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
	});
	if (!response.ok) throw new Error(`${message}: HTTP ${response.status}`);
	const payload = asRecord(await readJson(response, message), message);
	const data = payload.data;
	if (!Array.isArray(data)) throw new Error(`${message}: malformed JSON response`);

	const seen = new Set<string>();
	const live: ProviderModelConfig[] = [];
	for (const entry of data) {
		const record = asRecord(entry, message);
		const id = requiredString(record, "id", message);
		if (seen.has(id) || NON_CHAT_ID.test(id) || record.deprecation) continue;
		const capabilities = asOptionalRecord(record.capabilities);
		if (capabilities?.completion_chat === false) continue;
		seen.add(id);
		const curated = MODELS.find((model) => model.id === id);
		if (curated) {
			live.push(curated);
			continue;
		}
		const billing = typeof record.billing_model_name === "string" ? record.billing_model_name : undefined;
		const rule =
			LIVE_METADATA_RULES.find((candidate) => candidate.prefix.test(id)) ??
			(billing ? LIVE_METADATA_RULES.find((candidate) => candidate.prefix.test(billing)) : undefined);
		live.push(
			rule
				? { ...rule.metadata, id }
				: {
						id,
						name: id,
						reasoning: false,
						input: TEXT_INPUT,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
						contextWindow: DEFAULT_CONTEXT_WINDOW,
						maxTokens: DEFAULT_MAX_TOKENS,
						compat: MISTRAL_COMPAT,
					},
		);
	}
	for (const model of MODELS) {
		if (!seen.has(model.id)) live.push(model);
	}
	return live;
}

/**
 * Top-level fields Mistral's chat message schema accepts. Its API rejects any
 * other property with HTTP 422 (`extra_forbidden`), unlike OpenAI-compatible
 * endpoints that ignore unknown fields. OMP stores reasoning in OpenAI-style
 * top-level fields for replay; Mistral wants typed `content` parts instead.
 */
const MISTRAL_MESSAGE_FIELDS: Record<string, readonly string[]> = {
	assistant: ["role", "content", "tool_calls", "prefix"],
	tool: ["role", "content", "tool_call_id", "name"],
	user: ["role", "content"],
	system: ["role", "content"],
};

function sanitizeMistralMessage(message: unknown): unknown {
	if (typeof message !== "object" || message === null || Array.isArray(message)) return message;
	const record = message as Record<string, unknown>;
	const role = record.role === "developer" ? "system" : record.role;
	const allowed = typeof role === "string" ? MISTRAL_MESSAGE_FIELDS[role] : undefined;
	if (!allowed) return message;
	const unchanged = role === record.role && Object.keys(record).every((key) => allowed.includes(key));
	if (unchanged) return message;
	const next: Record<string, unknown> = { role };
	for (const key of allowed) {
		if (key !== "role" && key in record) next[key] = record[key];
	}
	return next;
}

// Local usage ledger: `/usage` reads Mistral's live billing endpoints, while
// this ledger records token usage per model for `/mistral-credits`. The two
// answer different questions: billing budgets are organization-wide, the
// ledger is what this OMP install actually sent. For subscription users the
// ledger's price is the notional list-price equivalent of plan quota spent.
type TokenUsage = { input: number; output: number; cacheRead: number; cacheWrite: number };
type UsageLedger = Record<string, TokenUsage>;

const LEDGER_PATH = join(homedir(), ".omp", "agent", "mistral-usage.json");
const MISTRAL_PROVIDER_IDS = new Set([PROVIDER_ID, API_PROVIDER_ID]);
const USD = new Intl.NumberFormat("en-US", {
	style: "currency",
	currency: "USD",
	minimumFractionDigits: 2,
	maximumFractionDigits: 3,
});

function readLedger(): UsageLedger {
	try {
		const parsed = asOptionalRecord(JSON.parse(readFileSync(LEDGER_PATH, "utf8")) as unknown);
		if (!parsed) return {};
		const ledger: UsageLedger = {};
		for (const [model, raw] of Object.entries(parsed)) {
			const entry = asOptionalRecord(raw);
			if (!entry) continue;
			const input = finiteNumber(entry.input);
			const output = finiteNumber(entry.output);
			const cacheRead = finiteNumber(entry.cacheRead);
			const cacheWrite = finiteNumber(entry.cacheWrite);
			if (
				input === undefined ||
				output === undefined ||
				cacheRead === undefined ||
				cacheWrite === undefined ||
				input < 0 ||
				output < 0 ||
				cacheRead < 0 ||
				cacheWrite < 0
			) {
				continue;
			}
			ledger[model] = { input, output, cacheRead, cacheWrite };
		}
		return ledger;
	} catch {
		// Missing or unreadable ledger starts empty.
	}
	return {};
}

function writeLedger(ledger: UsageLedger): void {
	mkdirSync(join(LEDGER_PATH, ".."), { recursive: true });
	const payload = JSON.stringify(ledger, null, "\t");
	const temporary = `${LEDGER_PATH}.${process.pid}.tmp`;
	try {
		writeFileSync(temporary, payload);
		renameSync(temporary, LEDGER_PATH);
	} catch {
		rmSync(temporary, { force: true });
		writeFileSync(LEDGER_PATH, payload);
	}
}

function recordUsage(model: string, usage: TokenUsage): void {
	if (usage.input + usage.output + usage.cacheRead + usage.cacheWrite <= 0) return;
	const ledger = readLedger();
	const entry = ledger[model] ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
	entry.input += usage.input;
	entry.output += usage.output;
	entry.cacheRead += usage.cacheRead;
	entry.cacheWrite += usage.cacheWrite;
	ledger[model] = entry;
	writeLedger(ledger);
}

/** Curated entries first, then the same prefix rules used for live-discovered ids. */
function metadataForModel(id: string): Omit<ProviderModelConfig, "id"> | undefined {
	const curated = MODELS.find((model) => model.id === id);
	if (curated) return curated;
	return LIVE_METADATA_RULES.find((rule) => rule.prefix.test(id))?.metadata;
}

function estimatePrice(model: string, usage: TokenUsage): number | undefined {
	const rates = metadataForModel(model)?.cost;
	if (!rates) return undefined;
	return (
		(usage.input * rates.input +
			usage.output * rates.output +
			usage.cacheRead * rates.cacheRead +
			usage.cacheWrite * rates.cacheWrite) /
		1_000_000
	);
}

function costTable(): string {
	const idWidth = Math.max("id".length, ...MODELS.map((model) => model.id.length));
	const header = [
		"id".padEnd(idWidth),
		"in/M".padStart(8),
		"out/M".padStart(8),
		"cache/M".padStart(9),
	].join("  ");
	const rows = MODELS.map((model) =>
		[
			model.id.padEnd(idWidth),
			USD.format(model.cost.input).padStart(8),
			USD.format(model.cost.output).padStart(8),
			(model.cost.cacheRead > 0 ? USD.format(model.cost.cacheRead) : "-").padStart(9),
		].join("  "),
	);
	return [header, ...rows].join("\n");
}

// Live billing budgets for `/usage`. Mistral documents both endpoints in its
// OpenAPI spec (billing_api_public_get_budget / _get_subscription); the key
// needs the see_org_inference_usage permission, which Vibe sign-in keys have.
const BUDGET_WINDOWS = [
	{ key: "api_budget", label: "API budget" },
	{ key: "vibe_budget", label: "Vibe Code budget" },
] as const;

function buildUsageLimit(
	provider: string,
	window: (typeof BUDGET_WINDOWS)[number],
	raw: Record<string, unknown> | undefined,
): UsageLimit | undefined {
	const percentage = raw ? finiteNumber(raw.usage_percentage) : undefined;
	if (percentage === undefined || percentage < 0) return undefined;
	const usedFraction = percentage / 100;
	const initial = raw ? finiteNumber(raw.initial_budget) : undefined;
	const currency =
		typeof raw?.currency === "string" && /^[A-Za-z]{3}$/.test(raw.currency)
			? raw.currency.toUpperCase()
			: undefined;
	const notes: string[] = [];
	if (initial !== undefined && initial > 0 && currency) {
		const used = initial * (percentage / 100);
		notes.push(`${currency} ${used.toFixed(2)} of ${currency} ${initial.toFixed(2)} used`);
	} else {
		notes.push("Budget amount unavailable; percentage only");
	}
	if (raw?.payg_enabled === true) notes.push("Pay-as-you-go overage enabled");
	const resetAt = raw ? parseTimestamp(raw.reset_at) : undefined;
	return {
		id: `mistral:${window.key.replace("_", "-")}`,
		label: window.label,
		scope: { provider, shared: true },
		window: {
			id: "billing-period",
			label: "Billing period",
			...(resetAt !== undefined ? { resetsAt: resetAt } : {}),
		},
		amount: {
			used: percentage,
			limit: 100,
			remaining: Math.max(100 - percentage, 0),
			usedFraction,
			remainingFraction: Math.max(1 - usedFraction, 0),
			unit: "percent",
		},
		status: usageStatus(usedFraction),
		...(notes.length > 0 ? { notes } : {}),
	};
}

async function fetchMistralUsage(params: UsageFetchParams, ctx: UsageFetchContext): Promise<UsageReport | null> {
	const token = params.credential.type === "oauth" ? params.credential.accessToken : params.credential.apiKey;
	if (!token) return null;
	const init: RequestInit = {
		headers: { Accept: "application/json", Authorization: `Bearer ${token}` },
		signal: params.signal,
	};
	const [budgetResult, subscriptionResult] = await Promise.allSettled([
		ctx.fetch(BUDGET_URL, init),
		ctx.fetch(SUBSCRIPTION_URL, init),
	]);
	if (budgetResult.status === "rejected") {
		ctx.logger?.warn("Mistral budget fetch failed", { provider: params.provider, error: String(budgetResult.reason) });
		return null;
	}
	const budgetResponse = budgetResult.value;
	if (!budgetResponse.ok) {
		ctx.logger?.warn("Mistral budget fetch failed", {
			provider: params.provider,
			status: budgetResponse.status,
			statusText: budgetResponse.statusText,
		});
		return null;
	}
	let budgetPayload: unknown;
	try {
		budgetPayload = await budgetResponse.json();
	} catch (error) {
		ctx.logger?.warn("Mistral budget response was not JSON", { provider: params.provider, error: String(error) });
		return null;
	}
	const budget = asOptionalRecord(budgetPayload);
	if (!budget) return null;

	let subscription: Record<string, unknown> | undefined;
	if (subscriptionResult.status === "rejected") {
		ctx.logger?.debug("Mistral subscription fetch failed", {
			provider: params.provider,
			error: String(subscriptionResult.reason),
		});
	} else if (subscriptionResult.value.ok) {
		try {
			subscription = asOptionalRecord(await subscriptionResult.value.json());
		} catch (error) {
			ctx.logger?.debug("Mistral subscription response was not JSON", { error: String(error) });
		}
	}
	const planName =
		typeof subscription?.plan_name === "string" && subscription.plan_name ? subscription.plan_name : undefined;
	const limits: UsageLimit[] = [];
	for (const window of BUDGET_WINDOWS) {
		const limit = buildUsageLimit(params.provider, window, asOptionalRecord(budget[window.key]));
		if (limit) limits.push(limit);
	}
	if (limits.length === 0) {
		ctx.logger?.warn("Mistral billing response had no usable budgets", { provider: params.provider });
		return null;
	}
	const notes = ["Mistral budgets are organization-wide and cover the current billing period."];
	if (planName) notes.push(`Plan: ${planName}`);
	if (subscription?.enterprise === true) notes.push("Enterprise organization");
	return {
		provider: params.provider,
		fetchedAt: Date.now(),
		limits,
		notes,
		metadata: {
			...(params.credential.email ? { email: params.credential.email } : {}),
			...(params.credential.accountId ? { accountId: params.credential.accountId } : {}),
			...(params.credential.orgId ? { orgId: params.credential.orgId } : {}),
			...(params.credential.orgName ? { orgName: params.credential.orgName } : {}),
			...(planName ? { planName } : {}),
			...(subscription?.payg_enabled === true ? { paygEnabled: true } : {}),
			...(subscription?.vibe_payg_enabled === true ? { vibePaygEnabled: true } : {}),
			...(subscription?.enterprise === true ? { enterprise: true } : {}),
		},
		raw: { budget: budgetPayload, subscription: subscription ?? null },
	};
}

const MISTRAL_USAGE_BASE = {
	cacheVersion: 1,
	supports: (params: UsageFetchParams) =>
		(params.provider === PROVIDER_ID || params.provider === API_PROVIDER_ID) &&
		Boolean(params.credential.type === "oauth" ? params.credential.accessToken : params.credential.apiKey),
	fetchUsage: fetchMistralUsage,
};
const mistralSubscriptionUsage: UsageProvider = { id: PROVIDER_ID, ...MISTRAL_USAGE_BASE };
// `mistral-api` is normally configured by MISTRAL_API_KEY rather than a stored
// row, so probe the key inference would send instead of only stored accounts.
const mistralApiUsage: UsageProvider = { id: API_PROVIDER_ID, ...MISTRAL_USAGE_BASE, usesRequestKey: true };

export default function mistralSubscription(pi: ExtensionAPI) {
	pi.registerProvider(PROVIDER_ID, {
		baseUrl: BASE_URL,
		api: "openai-completions",
		authHeader: true,
		oauth: mistralOAuth,
		models: MODELS,
		fetchDynamicModels: fetchLiveModels,
		usage: mistralSubscriptionUsage,
	});

	// The same Mistral-native catalog over the normal API-key route for users
	// without a subscription, or who prefer pay-as-you-go billing. The key is
	// resolved from the MISTRAL_API_KEY environment variable; without it the
	// provider simply shows up as not configured.
	pi.registerProvider(API_PROVIDER_ID, {
		baseUrl: BASE_URL,
		api: "openai-completions",
		authHeader: true,
		apiKey: "MISTRAL_API_KEY",
		fetchDynamicModels: fetchLiveModels,
		models: MODELS.map((model) => ({
			...model,
			name: model.name.replace(" (subscription)", " (API)"),
		})),
		usage: mistralApiUsage,
	});

	// Mistral's chat schema rejects unknown top-level message fields with 422.
	// Strip OpenAI/DeepSeek replay fields (`reasoning_content`, `thinking_blocks`)
	// and convert `developer` to `system`; typed thinking parts stay in content.
	pi.on("before_provider_request", (event, ctx) => {
		if (!MISTRAL_PROVIDER_IDS.has(ctx.model?.provider ?? "")) return;
		const payload = event.payload as { messages?: unknown } | null;
		if (!payload || !Array.isArray(payload.messages)) return;
		let changed = false;
		const messages = payload.messages.map((message) => {
			const sanitized = sanitizeMistralMessage(message);
			if (sanitized !== message) changed = true;
			return sanitized;
		});
		return changed ? { ...payload, messages } : undefined;
	});

	pi.registerCommand("mistral-subscription-status", {
		description: "Show how the Mistral subscription provider is configured",
		handler: async (_args, ctx) => {
			ctx.ui.notify(
				`${PROVIDER_ID}: browser sign-in on console.mistral.ai, models served from ${BASE_URL} over openai-completions. Run /usage for live API and Vibe Code budgets.`,
				"info",
			);
		},
	});

	// Track Mistral token usage for /mistral-credits. `message_end` also fires
	// for non-assistant messages, so narrow before reading provider/model/usage.
	pi.on("message_end", (event) => {
		const message = event.message;
		if (message.role !== "assistant") return;
		if (!MISTRAL_PROVIDER_IDS.has(message.provider)) return;
		recordUsage(message.model, {
			input: message.usage.input ?? 0,
			output: message.usage.output ?? 0,
			cacheRead: message.usage.cacheRead ?? 0,
			cacheWrite: message.usage.cacheWrite ?? 0,
		});
	});

	pi.registerCommand("mistral-credits", {
		description: "Show recorded Mistral token usage and its estimated price (run with 'reset' to clear)",
		handler: async (args, ctx) => {
			if (args.trim() === "reset") {
				writeLedger({});
				ctx.ui.notify("Mistral usage ledger cleared.", "info");
				return;
			}
			const ledger = readLedger();
			const entries = Object.entries(ledger).filter(
				([, usage]) => usage.input + usage.output + usage.cacheRead + usage.cacheWrite > 0,
			);
			if (entries.length === 0) {
				ctx.ui.notify(
					"No Mistral usage recorded yet. Use a mistral-subscription/ or mistral-api/ model, then run /mistral-credits again.",
					"info",
				);
				return;
			}
			let total = 0;
			let totalSaved = 0;
			const rows = entries.map(([model, usage]) => {
				const rates = metadataForModel(model)?.cost;
				const price = estimatePrice(model, usage);
				if (price !== undefined) total += price;
				const promptTokens = usage.input + usage.cacheRead;
				const hitRate = promptTokens > 0 ? (usage.cacheRead / promptTokens) * 100 : 0;
				const uncached =
					rates === undefined
						? undefined
						: (promptTokens * rates.input +
								usage.output * rates.output +
								usage.cacheWrite * rates.cacheWrite) /
							1_000_000;
				const saved = price !== undefined && uncached !== undefined ? uncached - price : undefined;
				if (saved !== undefined) totalSaved += saved;
				const priceText = price === undefined ? "unpriced" : `$${price.toFixed(4)}`;
				const savedText = saved === undefined ? "" : `  saved $${saved.toFixed(4)}`;
				return `${model.padEnd(26)} in ${usage.input.toLocaleString("en-US")}  out ${usage.output.toLocaleString("en-US")}  cached ${usage.cacheRead.toLocaleString("en-US")} (${hitRate.toFixed(0)}% hit)  est ${priceText}${savedText}`;
			});
			ctx.ui.notify(
				[
					"Mistral token usage recorded by this OMP install (ledger: ~/.omp/agent/mistral-usage.json):",
					...rows.map((row) => `  ${row}`),
					`Estimated price at list rates: $${total.toFixed(4)}`,
					`Saved by prompt caching vs uncached input: $${totalSaved.toFixed(4)}`,
					"",
					"Run /usage for live organization-wide API and Vibe Code budgets from Mistral's billing endpoints.",
					"Subscription: this ledger is what this install sent; /usage shows the plan's actual budget consumption.",
					"mistral-api: this estimate approximates your pay-as-you-go spend.",
					"Run /mistral-credits reset to clear the ledger.",
				].join("\n"),
				"info",
			);
		},
	});

	pi.registerCommand("mistral-costs", {
		description: "Show per-model token costs, including cached-input rates",
		handler: async (_args, ctx) => {
			ctx.ui.notify(
				`${PROVIDER_ID} notional costs (USD per million tokens, list prices):\n${costTable()}\nCached input bills at each model's cacheRead rate (typically 10% of input; see the table). Cache writes are free. OMP sends a stable prompt_cache_key per session so Mistral can reuse the prefix. The Mistral plan covers actual spend.`,
				"info",
			);
		},
	});

	pi.registerCommand("mistral-optimise", {
		description: "Print the cheapest model-role routing and caching tips for this provider",
		handler: async (_args, ctx) => {
			const roles = RECOMMENDED_ROLES.map(([role, selector, why]) => `  ${role}: ${selector}  # ${why}`).join("\n");
			const snippet = [
				"Add to ~/.omp/agent/config.yml (keep your preferred default model):",
				"",
				"modelRoles:",
				roles,
				"fallbackChains:",
				"  default:",
				"    - mistral-subscription/mistral-medium-2604",
				"    - mistral-subscription/mistral-small-latest",
				"  task:",
				"    - mistral-subscription/zai-glm-5-3-flash",
				"    - mistral-subscription/codestral-latest",
				"",
				"Then reload with /model or restart omp.",
			].join("\n");
			ctx.ui.notify(snippet, "info");
			ctx.ui.notify(`Caching and cost tips:\n${CACHE_TIPS.map((tip) => `- ${tip}`).join("\n")}`, "info");
		},
	});
}
