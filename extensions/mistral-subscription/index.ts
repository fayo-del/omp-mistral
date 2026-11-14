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
 */

import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const PROVIDER_ID = "mistral-subscription";
const API_PROVIDER_ID = "mistral-api";
const BASE_URL = "https://api.mistral.ai/v1";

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

function requiredString(record: Record<string, unknown>, field: string, message: string): string {
	const value = record[field];
	if (typeof value === "string" && value.length > 0) return value;
	throw new Error(`${message}: response is missing "${field}"`);
}

/** Reject any URL the sign-in server returns outside its own origin. */
function assertUrlUnder(value: string, baseUrl: string, message: string): string {
	const url = new URL(value);
	const base = new URL(baseUrl);
	if (url.origin !== base.origin || !url.pathname.startsWith(base.pathname.replace(/\/$/, ""))) {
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

const TEXT_AND_IMAGE_INPUT = ["text", "image"];
const TEXT_INPUT = ["text"];
// Mistral accepts reasoning_effort values "none" and "high" only. The default
// is "low" because it maps to "none": cheapest option until a task needs it.
const MISTRAL_THINKING = {
	mode: "effort",
	efforts: ["low", "medium", "high", "xhigh"],
	defaultLevel: "low",
	effortMap: { low: "none", medium: "high", high: "high", xhigh: "high" },
};

// Mistral's public list prices, USD per million tokens (docs.mistral.ai
// "API pricing"). Cached input bills at 10% of the input price; cache writes
// are free. The subscription covers actual spend, so OMP reports a notional
// figure, but relative differences between models still guide routing.
const MODELS = [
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
];

// Metadata rules for live-discovered ids. Exact curated ids keep their full
// entries; these prefixes attach verified prices and limits to new or
// versioned ids (mistral-medium-2604, mistral-large-2610, deepseek-…). First
// match wins.
const LIVE_METADATA_RULES: Array<{ prefix: RegExp; metadata: Omit<(typeof MODELS)[number], "id"> }> = [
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
		},
	},
];

// Live ids that are not chat-completion models (OCR, audio, embeddings,
// moderation, time series, code embeddings) never belong in the catalog.
const NON_CHAT_ID = /embed|ocr|voxtral|tts|transcribe|moderation|shieldstral|timestral|codestral-mamba/;

// Cheapest capable model per OMP role, for /mistral-optimise. Roles follow
// OMP's modelRoles names; every pick is the least expensive model that still
// handles the role's workload.
const RECOMMENDED_ROLES = [
	["default", "mistral-subscription/mistral-medium-2604", "flagship coding; raise thinking effort only for hard tasks"],
	["plan", "mistral-subscription/mistral-medium-2604", "planning benefits from reasoning; keep effort low while drafting"],
	["task", "mistral-subscription/codestral-latest", "subagents and background code work; 5x cheaper in, 8x cheaper out than Medium"],
	["smol", "mistral-subscription/ministral-3b-2512", "titles, labels, trivial calls; cheapest model in the catalog"],
	["commit", "mistral-subscription/ministral-3b-2512", "commit messages are short and formulaic"],
	["title", "mistral-subscription/ministral-3b-2512", "session titles need a few cheap tokens"],
];

const CACHE_TIPS = [
	"Prompt caching is automatic on Mistral for long stable prefixes; cached input bills at 10% of the input rate.",
	"Keep the system prompt and tool list identical across requests in a session so the prefix stays cacheable.",
	"Thinking defaults to low (maps to reasoning_effort none); switch with /model or :high only when needed.",
	"Route background work to task/smol roles instead of the default model; see /mistral-optimise.",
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
async function fetchLiveModels(apiKey: string | undefined): Promise<unknown[]> {
	const message = "Failed to fetch the Mistral model list";
	const response = await fetch(`${BASE_URL}/models`, {
		headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
	});
	if (!response.ok) throw new Error(`${message}: HTTP ${response.status}`);
	const payload = asRecord(await readJson(response, message), message);
	const data = payload.data;
	if (!Array.isArray(data)) throw new Error(`${message}: malformed JSON response`);

	const seen = new Set<string>();
	const live: unknown[] = [];
	for (const entry of data) {
		const record = asRecord(entry, message);
		const id = requiredString(record, "id", message);
		if (seen.has(id) || NON_CHAT_ID.test(id)) continue;
		seen.add(id);
		const curated = MODELS.find((model) => model.id === id);
		if (curated) {
			live.push(curated);
			continue;
		}
		const rule = LIVE_METADATA_RULES.find((candidate) => candidate.prefix.test(id));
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
					},
		);
	}
	for (const model of MODELS) {
		if (!seen.has(model.id)) live.push(model);
	}
	return live;
}

// Local usage ledger: Mistral publishes no public quota endpoint (verified
// against the official mistralai SDK), so the extension records token usage
// itself and prices it with the verified rate table. For subscription users
// the figure is the notional list-price equivalent of the plan quota spent;
// the real quota percentage is visible at console.mistral.ai under
// Code > CLI > View organization usage.
type UsageLedger = Record<string, { input: number; output: number; cacheRead: number; cacheWrite: number }>;

const LEDGER_PATH = join(homedir(), ".omp", "agent", "mistral-usage.json");
const MISTRAL_PROVIDER_IDS = new Set([PROVIDER_ID, API_PROVIDER_ID]);

function readLedger(): UsageLedger {
	try {
		const parsed = JSON.parse(readFileSync(LEDGER_PATH, "utf8")) as unknown;
		if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) return parsed as UsageLedger;
	} catch {
		// Missing or unreadable ledger starts empty.
	}
	return {};
}

function writeLedger(ledger: UsageLedger): void {
	const dir = join(LEDGER_PATH, "..");
	if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
	writeFileSync(LEDGER_PATH, JSON.stringify(ledger, null, "\t"));
}

function recordUsage(model: string, usage: { input: number; output: number; cacheRead: number; cacheWrite: number }): void {
	const ledger = readLedger();
	const entry = ledger[model] ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
	entry.input += usage.input;
	entry.output += usage.output;
	entry.cacheRead += usage.cacheRead;
	entry.cacheWrite += usage.cacheWrite;
	ledger[model] = entry;
	writeLedger(ledger);
}

function estimatePrice(model: string, usage: { input: number; output: number; cacheRead: number; cacheWrite: number }): number | undefined {
	const rates = MODELS.find((candidate) => candidate.id === model)?.cost;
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
	const rows = MODELS.map((model) => {
		const cache = model.cost.cacheRead > 0 ? `$${model.cost.cacheRead}` : "-";
		return `${model.id.padEnd(26)} $${String(model.cost.input).padEnd(6)} $${String(model.cost.output).padEnd(6)} ${cache}`;
	});
	return ["id                         in/M   out/M  cache/M", ...rows].join("\n");
}

export default function mistralSubscription(pi: ExtensionAPI) {
	pi.registerProvider(PROVIDER_ID, {
		baseUrl: BASE_URL,
		api: "openai-completions",
		authHeader: true,
		oauth: mistralOAuth,
		models: MODELS,
		fetchDynamicModels: fetchLiveModels,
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
	});

	pi.registerCommand("mistral-subscription-status", {
		description: "Show how the Mistral subscription provider is configured",
		handler: async (_args, ctx) => {
			ctx.ui.notify(
				`${PROVIDER_ID}: browser sign-in on console.mistral.ai, models served from ${BASE_URL} over openai-completions.`,
				"info",
			);
		},
	});

	// Track Mistral token usage for /mistral-credits. provider may arrive as
	// an object with an id or as a plain string; both are handled.
	pi.on("message_end", (event) => {
		const provider = event.message.provider as unknown;
		const providerId = typeof provider === "string" ? provider : ((provider as { id?: string } | null)?.id ?? "");
		if (!MISTRAL_PROVIDER_IDS.has(providerId)) return;
		const usage = event.message.usage;
		if (!usage) return;
		recordUsage(event.message.model, {
			input: usage.input ?? 0,
			output: usage.output ?? 0,
			cacheRead: usage.cacheRead ?? 0,
			cacheWrite: usage.cacheWrite ?? 0,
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
			const entries = Object.entries(ledger).filter(([, usage]) => usage.input + usage.output + usage.cacheRead + usage.cacheWrite > 0);
			if (entries.length === 0) {
					ctx.ui.notify("No Mistral usage recorded yet. Use a mistral-subscription/ or mistral-api/ model, then run /mistral-credits again.", "info");
					return;
			}
			let total = 0;
			const rows = entries.map(([model, usage]) => {
				const price = estimatePrice(model, usage);
			if (price !== undefined) total += price;
			const priceText = price === undefined ? "unpriced" : `$${price.toFixed(4)}`;
			return `${model.padEnd(26)} in ${usage.input.toLocaleString()}  out ${usage.output.toLocaleString()}  cached ${usage.cacheRead.toLocaleString()}  est ${priceText}`;
			});
			ctx.ui.notify(
				[
					"Mistral usage recorded by this OMP install (ledger: ~/.omp/agent/mistral-usage.json):",
					...rows.map((row) => `  ${row}`),
					`Estimated price at list rates: $${total.toFixed(4)}`,
					"",
					"Mistral publishes no public quota endpoint, so remaining credits cannot be fetched.",
					"Subscription: this estimate is the notional list-price equivalent of plan quota spent; see the real quota at console.mistral.ai > Code > CLI > View organization usage.",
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
				`${PROVIDER_ID} notional costs (USD per million tokens, list prices):\n${costTable()}\nCached input bills at 10% of the input rate; cache writes are free. The Mistral plan covers actual spend.`,
				"info",
			);
		},
	});

	pi.registerCommand("mistral-optimise", {
		description: "Print the cheapest model-role routing and caching tips for this provider",
		handler: async (_args, ctx) => {
			const roles = RECOMMENDED_ROLES.map(([role, selector, why]) => `  ${role}: ${selector}  # ${why}`).join("\n");
			const snippet = [
				"Add to ~/.omp/agent/config.yml:",
				"",
				"modelRoles:",
				roles,
				"fallbackChains:",
				"  default:",
				"    - mistral-subscription/mistral-medium-2604",
				"    - mistral-subscription/mistral-small-latest",
				"  task:",
				"    - mistral-subscription/codestral-latest",
				"    - mistral-subscription/ministral-8b-2512",
				"",
				"Then reload with /model or restart omp.",
			].join("\n");
			ctx.ui.notify(snippet, "info");
			ctx.ui.notify(`Caching and cost tips:\n${CACHE_TIPS.map((tip) => `- ${tip}`).join("\n")}`, "info");
		},
	});
}
