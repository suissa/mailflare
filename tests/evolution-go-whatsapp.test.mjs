import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = mkdtempSync(join(tmpdir(), "mailflare-evolution-go-whatsapp-"));
after(() => rmSync(outDir, { recursive: true, force: true }));

await build({
	stdin: {
		contents: `export { forwardInboundEmailToWhatsApp } from "./src/lib/email/evolution-go-whatsapp.ts";`,
		resolveDir: root,
		sourcefile: "evolution-go-whatsapp-test-entry.ts",
	},
	outfile: join(outDir, "entry.mjs"),
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node22",
	tsconfig: join(root, "tsconfig.json"),
	packages: "external",
	alias: { "@": join(root, "src") },
	logLevel: "silent",
});

const { forwardInboundEmailToWhatsApp } = await import(pathToFileURL(join(outDir, "entry.mjs")).href);

const raw = (body = "The email body should reach WhatsApp.") => new TextEncoder().encode([
	"From: Sender <sender@example.org>",
	"To: inbox@example.net",
	"Subject: Account notification",
	"Date: Thu, 25 Dec 2026 03:00:00 -0300",
	"Message-ID: <message-001@example.org>",
	"MIME-Version: 1.0",
	"Content-Type: text/plain; charset=utf-8",
	"",
	body,
].join("\r\n")).buffer;

const config = {
	MAILFLARE_RUNTIME: "node",
	EVOLUTION_GO_URL: "http://127.0.0.1:4000",
	EVOLUTION_GO_API_KEY: "instance-secret",
	EVOLUTION_GO_NUMBER: "55 (11) 99999-9999",
};

function mockEvolution(t, respond = () => new Response(JSON.stringify({ message: "success" }), { status: 200 })) {
	const calls = [];
	t.mock.method(globalThis, "fetch", async (url, init) => {
		calls.push({ url: String(url), init });
		return respond(String(url), init);
	});
	return calls;
}

test("is disabled when the self-hosted Evolution Go credentials are absent", async () => {
	assert.equal(await forwardInboundEmailToWhatsApp({}, { from: "sender@example.org", to: "inbox@example.net", raw: raw() }), false);
});

test("does not activate when only the Evolution Go URL is configured", async () => {
	assert.equal(await forwardInboundEmailToWhatsApp({
		MAILFLARE_RUNTIME: "node",
		EVOLUTION_GO_URL: "http://host.docker.internal:4000",
	}, { from: "sender@example.org", to: "inbox@example.net", raw: raw() }), false);
});

test("rejects partial credentials rather than silently skipping configured forwarding", async () => {
	await assert.rejects(
		forwardInboundEmailToWhatsApp({ MAILFLARE_RUNTIME: "node", EVOLUTION_GO_API_KEY: "instance-secret" }, {
			from: "sender@example.org", to: "inbox@example.net", raw: raw(),
		}),
		/EVOLUTION_GO_API_KEY and EVOLUTION_GO_NUMBER/,
	);
});

test("sends a readable email summary to Evolution Go using the instance apikey", async (t) => {
	const calls = mockEvolution(t);
	const sent = await forwardInboundEmailToWhatsApp(config, {
		from: "sender@example.org",
		to: "inbox@example.net",
		raw: raw(),
	});
	assert.equal(sent, true);
	assert.equal(calls.length, 1);
	assert.equal(calls[0].url, "http://127.0.0.1:4000/send/text");
	assert.equal(new Headers(calls[0].init.headers).get("apikey"), "instance-secret");
	const payload = JSON.parse(String(calls[0].init.body));
	assert.equal(payload.number, "5511999999999");
	assert.match(payload.text, /MAILFLARE \| NOVO E-MAIL/);
	assert.match(payload.text, /Sender <sender@example.org>|sender@example.org/);
	assert.match(payload.text, /inbox@example.net/);
	assert.match(payload.text, /Account notification/);
	assert.match(payload.text, /The email body should reach WhatsApp/);
	assert.match(payload.id, /^mailflare-[a-f0-9]{32}$/);
});

test("uses a stable external message id when the same inbound mail is retried", async (t) => {
	const calls = mockEvolution(t);
	const input = { from: "sender@example.org", to: "inbox@example.net", raw: raw() };
	await forwardInboundEmailToWhatsApp(config, input);
	await forwardInboundEmailToWhatsApp(config, input);
	const first = JSON.parse(String(calls[0].init.body));
	const second = JSON.parse(String(calls[1].init.body));
	assert.equal(first.id, second.id);
});

test("uploads MIME file attachments as WhatsApp documents", async (t) => {
	const calls = mockEvolution(t);
	const boundary = "mailflare-test-boundary";
	const multipart = [
		"From: sender@example.org",
		"To: inbox@example.net",
		"Subject: Document",
		"MIME-Version: 1.0",
		`Content-Type: multipart/mixed; boundary="${boundary}"`,
		"",
		`--${boundary}`,
		"Content-Type: text/plain; charset=utf-8",
		"",
		"Please see attached.",
		`--${boundary}`,
		'Content-Type: text/plain; name="note.txt"',
		'Content-Disposition: attachment; filename="note.txt"',
		"Content-Transfer-Encoding: base64",
		"",
		"SGVsbG8gV2hhdHNBcHAh",
		`--${boundary}--`,
		"",
	].join("\r\n");
	await forwardInboundEmailToWhatsApp(config, {
		from: "sender@example.org",
		to: "inbox@example.net",
		raw: new TextEncoder().encode(multipart).buffer,
	});
	assert.equal(calls.length, 2);
	assert.equal(calls[0].url, "http://127.0.0.1:4000/send/media");
	assert.equal(calls[1].url, "http://127.0.0.1:4000/send/text");
	const media = calls[0].init.body;
	assert.ok(media instanceof FormData);
	assert.equal(media.get("number"), "5511999999999");
	assert.equal(media.get("type"), "document");
	assert.equal(media.get("filename"), "note.txt");
	assert.equal(await media.get("file").text(), "Hello WhatsApp!");
});

test("fails the inbound attempt when the Evolution Go text endpoint is unavailable", async (t) => {
	mockEvolution(t, () => new Response("unavailable", { status: 503 }));
	await assert.rejects(
		forwardInboundEmailToWhatsApp(config, { from: "sender@example.org", to: "inbox@example.net", raw: raw() }),
		/Evolution Go text forwarding failed with HTTP 503/,
	);
});

test("does not permit an invalid Evolution Go URL", async () => {
	await assert.rejects(
		forwardInboundEmailToWhatsApp({ ...config, EVOLUTION_GO_URL: "ftp://127.0.0.1:4000" }, {
			from: "sender@example.org", to: "inbox@example.net", raw: raw(),
		}),
		/HTTP or HTTPS URL/,
	);
});

test("does not fail inbound delivery when the optional media endpoint rejects one attachment", async (t) => {
	const calls = mockEvolution(t, (url) => url.endsWith("/send/media")
		? new Response("attachment failure", { status: 503 })
		: new Response(JSON.stringify({ message: "success" }), { status: 200 }));
	const boundary = "mailflare-failed-media";
	const multipart = [
		"From: sender@example.org",
		"To: inbox@example.net",
		"Subject: Document",
		"MIME-Version: 1.0",
		`Content-Type: multipart/mixed; boundary="${boundary}"`,
		"",
		`--${boundary}`,
		"Content-Type: text/plain",
		"",
		"Body",
		`--${boundary}`,
		'Content-Type: text/plain; name="fail.txt"',
		'Content-Disposition: attachment; filename="fail.txt"',
		"Content-Transfer-Encoding: base64",
		"",
		"ZmFpbA==",
		`--${boundary}--`,
	].join("\r\n");
	const result = await forwardInboundEmailToWhatsApp(config, {
		from: "sender@example.org",
		to: "inbox@example.net",
		raw: new TextEncoder().encode(multipart).buffer,
	});
	assert.equal(result, true);
	assert.equal(calls.length, 2);
	const payload = JSON.parse(String(calls[1].init.body));
	assert.match(payload.text, /fail.txt \(falha no envio pelo WhatsApp\)/);
});
