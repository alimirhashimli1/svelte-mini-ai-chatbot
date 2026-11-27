import Anthropic from '@anthropic-ai/sdk';
import { error } from '@sveltejs/kit';
import { ANTHROPIC_API_KEY } from '$app/env/private';
import { BASE_PROMPT, MODES, type ModeId } from '#lib/modes.js';
import type { RequestHandler } from './$types';

// Token limits: every request resends the whole history, so these bound its cost.
const MAX_OUTPUT_TOKENS = 4096;
const MAX_MESSAGES = 40;
const MAX_MESSAGE_CHARS = 20000;
// Base64 PDFs grow ~33%; this keeps the request under Vercel's 4.5MB body limit.
const MAX_DOCUMENT_CHARS = 4_000_000;

const client = new Anthropic({ apiKey: ANTHROPIC_API_KEY });

type Doc = { name: string; mediaType: 'application/pdf' | 'text/plain'; data: string };

function isValidHistory(value: unknown): value is { role: 'user' | 'assistant'; content: string }[] {
	return (
		Array.isArray(value) &&
		value.length > 0 &&
		value.at(-1)?.role === 'user' &&
		value.every(
			(m) => (m?.role === 'user' || m?.role === 'assistant') && typeof m?.content === 'string' && m.content.trim()
		)
	);
}

function isValidDocument(value: unknown): value is Doc {
	const d = value as Doc;
	return (
		typeof d?.name === 'string' &&
		(d.mediaType === 'application/pdf' || d.mediaType === 'text/plain') &&
		typeof d.data === 'string' &&
		d.data.length > 0 &&
		d.data.length <= MAX_DOCUMENT_CHARS
	);
}

function documentBlock(doc: Doc): Anthropic.Beta.BetaContentBlockParam {
	const title = doc.name.slice(0, 200);
	return doc.mediaType === 'application/pdf'
		? { type: 'document', title, source: { type: 'base64', media_type: 'application/pdf', data: doc.data } }
		: { type: 'document', title, source: { type: 'text', media_type: 'text/plain', data: doc.data } };
}

function friendlyError(err: unknown): { status: number; message: string } {
	if (err instanceof Anthropic.AuthenticationError) {
		return { status: 401, message: 'Invalid API key. Check ANTHROPIC_API_KEY in .env.' };
	}
	if (err instanceof Anthropic.RateLimitError) {
		return { status: 429, message: 'Rate limited. Wait a moment and try again.' };
	}
	if (err instanceof Anthropic.APIConnectionError) {
		return { status: 502, message: 'Could not reach the Claude API.' };
	}
	if (err instanceof Anthropic.APIError) {
		return { status: 502, message: `Claude API error: ${err.message}` };
	}
	return { status: 500, message: 'Could not start the request. Is ANTHROPIC_API_KEY set in .env?' };
}

export const POST: RequestHandler = async ({ request }) => {
	const body = await request.json().catch(() => null);
	const messages = body?.messages;
	const mode: ModeId = Object.hasOwn(MODES, body?.mode) ? body.mode : 'research';
	const jurisdiction = typeof body?.jurisdiction === 'string' ? body.jurisdiction.trim().slice(0, 80) : '';
	const doc = body?.document ?? null;

	if (!isValidHistory(messages)) error(400, 'Invalid messages.');
	if (messages.length > MAX_MESSAGES) error(413, 'This chat is too long. Start a new chat.');
	if (messages.some((m) => m.content.length > MAX_MESSAGE_CHARS)) {
		error(413, `Messages are limited to ${MAX_MESSAGE_CHARS} characters.`);
	}
	if (doc !== null && !isValidDocument(doc)) error(400, 'Invalid or too large document (max ~3MB).');

	// The document rides on the first user turn, so it stays in the cached prefix.
	const apiMessages: Anthropic.Beta.BetaMessageParam[] = messages.map((m, i) =>
		i === 0 && doc ? { role: m.role, content: [documentBlock(doc), { type: 'text', text: m.content }] } : m
	);

	const system = [
		BASE_PROMPT,
		`Current task: ${MODES[mode].label}.\n${MODES[mode].prompt}`,
		jurisdiction
			? `Jurisdiction: ${jurisdiction}. Apply this jurisdiction's law and note where it differs from common practice elsewhere.`
			: 'No jurisdiction given: say which jurisdiction your answer assumes.'
	].join('\n\n');

	const stream = client.beta.messages.stream({
		model: 'claude-opus-5-5',
		max_tokens: MAX_OUTPUT_TOKENS,
		output_config: { effort: 'low' },
		cache_control: { type: 'ephemeral' },
		betas: ['server-side-fallback-2026-07-01'],
		fallbacks: 'default',
		system,
		messages: apiMessages
	});

	// Wait for the API to accept the request so failures become real HTTP errors.
	try {
		await stream.withResponse();
	} catch (err) {
		console.error(err);
		const { status, message } = friendlyError(err);
		error(status, message);
	}

	const encoder = new TextEncoder();
	const responseBody = new ReadableStream<Uint8Array>({
		async start(controller) {
			try {
				for await (const event of stream) {
					if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') {
						controller.enqueue(encoder.encode(event.delta.text));
					}
				}

				const final = await stream.finalMessage();
				console.log('tokens', final.usage);
				if (final.stop_reason === 'max_tokens') {
					controller.enqueue(encoder.encode('\n\n[Reply cut off at the token limit.]'));
				} else if (final.stop_reason === 'refusal') {
					controller.enqueue(encoder.encode('\n\n[Claude declined to answer this.]'));
				}
				controller.close();
			} catch (err) {
				// A client disconnect lands in cancel() below, so only report real failures.
				if (!stream.aborted) {
					console.error(err);
					controller.error(err);
				}
			}
		},
		// The browser stopped reading: abort upstream so we stop paying for output.
		cancel() {
			stream.abort();
		}
	});

	return new Response(responseBody, {
		headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-cache' }
	});
};
