import { buildSnippet, parseRawMime } from "@/lib/email/parse";
import { sanitizeFilename } from "@/lib/email/attachments";

const DEFAULT_EVOLUTION_GO_URL = "http://127.0.0.1:4000";
const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_TIMEOUT_MS = 60_000;
const MAX_WHATSAPP_TEXT_BODY_CHARS = 2_800;
const MAX_WHATSAPP_ATTACHMENT_BYTES = 25 * 1024 * 1024;

type WhatsAppForwardInput = {
	from: string;
	to: string;
	raw: ArrayBuffer;
};

type EvolutionGoConfig = {
	baseUrl: URL;
	apiKey: string;
	number: string;
	timeoutMs: number;
	forwardAttachments: boolean;
};

function cleanText(value: string | null | undefined, max = 500): string {
	return (value ?? "")
		.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, max);
}

function getConfig(env: CloudflareEnv): EvolutionGoConfig | null {
	// Evolution Go is intentionally a self-hosted Node service, not a public Cloudflare Worker binding.
	if (env.MAILFLARE_RUNTIME !== "node") return null;

	const apiKey = env.EVOLUTION_GO_API_KEY?.trim() ?? "";
	const rawNumber = env.EVOLUTION_GO_NUMBER?.trim() ?? "";
	const rawUrl = env.EVOLUTION_GO_URL?.trim() ?? "";
	if (!apiKey && !rawNumber && !rawUrl) return null;
	if (!apiKey || !rawNumber) {
		throw new Error("Evolution Go forwarding requires EVOLUTION_GO_API_KEY and EVOLUTION_GO_NUMBER");
	}

	const number = rawNumber.replace(/\D/g, "");
	if (number.length < 8 || number.length > 15) {
		throw new Error("EVOLUTION_GO_NUMBER must contain an international phone number with 8 to 15 digits");
	}

	let baseUrl: URL;
	try {
		baseUrl = new URL(rawUrl || DEFAULT_EVOLUTION_GO_URL);
	} catch {
		throw new Error("EVOLUTION_GO_URL must be a valid HTTP or HTTPS URL");
	}
	if (!["http:", "https:"].includes(baseUrl.protocol) || baseUrl.username || baseUrl.password || baseUrl.search || baseUrl.hash) {
		throw new Error("EVOLUTION_GO_URL must be an HTTP or HTTPS URL without credentials, query parameters or fragments");
	}

	const timeout = Number.parseInt(env.EVOLUTION_GO_TIMEOUT_MS ?? "", 10);
	return {
		baseUrl,
		apiKey,
		number,
		timeoutMs: Number.isFinite(timeout) ? Math.min(Math.max(timeout, 1_000), MAX_TIMEOUT_MS) : DEFAULT_TIMEOUT_MS,
		forwardAttachments: env.EVOLUTION_GO_FORWARD_ATTACHMENTS !== "0" && env.EVOLUTION_GO_FORWARD_ATTACHMENTS !== "false",
	};
}

function endpoint(config: EvolutionGoConfig, path: string): string {
	const base = config.baseUrl.toString().endsWith("/") ? config.baseUrl : new URL(`${config.baseUrl.toString()}/`);
	return new URL(path.replace(/^\//, ""), base).toString();
}

async function request(config: EvolutionGoConfig, url: string, init: RequestInit, operation: string): Promise<void> {
	let response: Response;
	try {
		response = await fetch(url, { ...init, signal: AbortSignal.timeout(config.timeoutMs) });
	} catch (error) {
		const reason = error instanceof Error && error.name === "TimeoutError" ? "timed out" : "could not be reached";
		throw new Error(`Evolution Go ${operation} ${reason}`);
	}
	if (!response.ok) {
		throw new Error(`Evolution Go ${operation} failed with HTTP ${response.status}`);
	}
	const result = await response.json().catch(() => null) as { message?: unknown; error?: unknown } | null;
	if (result?.error || (typeof result?.message === "string" && result.message.toLowerCase() !== "success")) {
		throw new Error(`Evolution Go rejected the ${operation} request`);
	}
}

async function deliveryId(input: WhatsAppForwardInput, number: string): Promise<string> {
	const rawDigest = await crypto.subtle.digest("SHA-256", input.raw);
	const rawHex = Array.from(new Uint8Array(rawDigest), (byte) => byte.toString(16).padStart(2, "0")).join("");
	const value = new TextEncoder().encode(`mailflare-whatsapp\n${number}\n${input.to.toLowerCase()}\n${rawHex}`);
	const digest = await crypto.subtle.digest("SHA-256", value);
	const hex = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
	return `mailflare-${hex.slice(0, 32)}`;
}

/**
 * Sends an accepted inbound email to the configured WhatsApp number.
 * The same path covers the account's primary mailbox, secondary mailboxes,
 * aliases and addresses resolved through Routing rules because it runs after
 * Mailflare resolves the envelope recipient and before an email-only forward
 * can finish without storing a local copy.
 *
 * The message is plain text (never remote HTML). Real MIME attachments are
 * uploaded as WhatsApp documents through Evolution Go's /send/media endpoint.
 */
export async function forwardInboundEmailToWhatsApp(
	env: CloudflareEnv,
	input: WhatsAppForwardInput,
): Promise<boolean> {
	const config = getConfig(env);
	if (!config) return false;

	const parsed = await parseRawMime(input.raw);
	const from = cleanText(parsed.fromAddr || input.from, 350);
	const to = cleanText(input.to, 350);
	const subject = cleanText(parsed.subject || "(sem assunto)", 500);
	const body = buildSnippet(parsed.text, parsed.html, MAX_WHATSAPP_TEXT_BODY_CHARS);
	const id = await deliveryId(input, config.number);
	const attachmentStatuses: string[] = [];

	for (const attachment of parsed.attachments) {
		const filename = sanitizeFilename(cleanText(attachment.filename, 180) || "attachment");
		const size = attachment.content?.byteLength ?? 0;
		if (attachment.disposition === "inline") continue;
		if (!config.forwardAttachments) {
			attachmentStatuses.push(`- ${filename} (envio de anexos desativado)`);
			continue;
		}
		if (!attachment.content || size === 0 || size > MAX_WHATSAPP_ATTACHMENT_BYTES) {
			attachmentStatuses.push(`- ${filename} (não enviado: conteúdo indisponível ou acima de 25 MiB)`);
			continue;
		}

		const form = new FormData();
		form.set("number", config.number);
		form.set("type", "document");
		form.set("filename", filename);
		form.set("caption", `Anexo do e-mail: ${subject}`.slice(0, 900));
		form.set("file", new Blob([attachment.content], { type: cleanText(attachment.type, 120) || "application/octet-stream" }), filename);
		try {
			await request(config, endpoint(config, "send/media"), {
				method: "POST",
				headers: { apikey: config.apiKey },
				body: form,
			}, "media forwarding");
			attachmentStatuses.push(`- ${filename} (enviado)`);
		} catch (error) {
			// Do not make the mail server reject a message after some attachments have already gone out.
			// The main email notification below will identify any file that Evolution Go could not send.
			console.error("Evolution Go could not forward an email attachment", error);
			attachmentStatuses.push(`- ${filename} (falha no envio pelo WhatsApp)`);
		}
	}

	const lines = [
		"MAILFLARE | NOVO E-MAIL",
		`De: ${from || "(remetente não identificado)"}`,
		`Para: ${to || "(destinatário não identificado)"}`,
		`Assunto: ${subject}`,
		parsed.date ? `Data: ${parsed.date.toISOString()}` : null,
		"",
		"Mensagem:",
		body ? (body.length >= MAX_WHATSAPP_TEXT_BODY_CHARS ? `${body}\n[trecho truncado]` : body) : "(sem conteúdo de texto)",
		"",
		parsed.attachments.length ? "Anexos:" : null,
		...attachmentStatuses,
	].filter((line): line is string => line !== null);

	await request(config, endpoint(config, "send/text"), {
		method: "POST",
		headers: { "Content-Type": "application/json", apikey: config.apiKey },
		body: JSON.stringify({
			number: config.number,
			text: lines.join("\n").slice(0, 4_000),
			id,
			formatJid: true,
		}),
	}, "text forwarding");

	return true;
}
