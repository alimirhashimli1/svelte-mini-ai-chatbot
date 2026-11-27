<script lang="ts">
	import ChatMessage from '#lib/ChatMessage.svelte';
	import { MODES, type ModeId } from '#lib/modes.js';

	type Message = { role: 'user' | 'assistant'; content: string };
	type Doc = { name: string; mediaType: 'application/pdf' | 'text/plain'; data: string };

	const MAX_FILE_BYTES = 3 * 1024 * 1024;

	let messages = $state<Message[]>([]);
	let input = $state('');
	let mode = $state<ModeId>('review');
	let jurisdiction = $state('');
	let doc = $state<Doc | null>(null);
	let errorText = $state('');
	let controller = $state<AbortController | null>(null);
	let log: HTMLElement;
	let textarea: HTMLTextAreaElement;

	let streaming = $derived(controller !== null);
	let canSend = $derived(input.trim() !== '' && !streaming);

	// Reruns whenever the messages change, including each streamed chunk.
	$effect(() => {
		messages.at(-1)?.content;
		log.scrollTop = log.scrollHeight;
	});

	async function attach(event: Event) {
		const fileInput = event.currentTarget as HTMLInputElement;
		const file = fileInput.files?.[0];
		fileInput.value = '';
		if (!file) return;
		errorText = '';
		if (file.size > MAX_FILE_BYTES) {
			errorText = 'File is too large (max 3MB).';
			return;
		}
		if (file.type === 'application/pdf') {
			const buffer = new Uint8Array(await file.arrayBuffer());
			let binary = '';
			for (let i = 0; i < buffer.length; i += 0x8000) {
				binary += String.fromCharCode(...buffer.subarray(i, i + 0x8000));
			}
			doc = { name: file.name, mediaType: 'application/pdf', data: btoa(binary) };
		} else {
			doc = { name: file.name, mediaType: 'text/plain', data: await file.text() };
		}
	}

	function useStarter(text: string) {
		input = text;
		textarea.focus();
	}

	async function send(event?: SubmitEvent) {
		event?.preventDefault();
		if (!canSend) return;

		const text = input.trim();
		input = '';
		errorText = '';
		messages.push({ role: 'user', content: text });
		const history = $state.snapshot(messages);
		messages.push({ role: 'assistant', content: '' });
		const reply = messages[messages.length - 1];

		controller = new AbortController();
		try {
			const res = await fetch('/api/chat', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ messages: history, mode, jurisdiction, document: doc }),
				signal: controller.signal
			});
			if (!res.ok || !res.body) {
				const data = await res.json().catch(() => null);
				throw new Error(data?.message ?? 'Something went wrong.');
			}

			const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
			while (true) {
				const { done, value } = await reader.read();
				if (done) break;
				reply.content += value;
			}
		} catch (err) {
			if (!controller?.signal.aborted) {
				errorText = err instanceof Error ? err.message : 'Something went wrong.';
			}
		} finally {
			// Nothing arrived: drop the turn and give the text back so it can be retried.
			if (!reply.content.trim()) {
				messages.splice(-2, 2);
				input = text;
			}
			controller = null;
		}
	}

	function onkeydown(event: KeyboardEvent) {
		if (event.key === 'Enter' && !event.shiftKey) {
			event.preventDefault();
			send();
		}
	}

	function newMatter() {
		controller?.abort();
		messages = [];
		doc = null;
		errorText = '';
	}
</script>

<svelte:head>
	<title>LexAssist · Legal AI Workspace</title>
</svelte:head>

<main>
	<header>
		<div class="brand">
			<span class="logo" aria-hidden="true">§</span>
			<div>
				<h1>LexAssist</h1>
				<p class="tagline">AI workspace for the in-house legal team</p>
			</div>
		</div>
		<button type="button" class="secondary" onclick={newMatter} disabled={messages.length === 0 && !doc}>
			New matter
		</button>
	</header>

	<div class="toolbar">
		<label>
			Task
			<select bind:value={mode}>
				{#each Object.entries(MODES) as [id, m]}
					<option value={id}>{m.label}</option>
				{/each}
			</select>
		</label>
		<label>
			Jurisdiction
			<input bind:value={jurisdiction} maxlength="80" placeholder="e.g. Germany, Delaware, EU" />
		</label>
		<label class="file secondary">
			{doc ? 'Replace document' : 'Attach document'}
			<input type="file" accept=".pdf,.txt,.md,application/pdf,text/plain" onchange={attach} disabled={streaming} />
		</label>
	</div>

	{#if doc}
		<p class="doc">
			<span>📄 {doc.name}</span>
			<button type="button" class="link" onclick={() => (doc = null)} disabled={streaming}>Remove</button>
		</p>
	{/if}

	<section class="log" role="log" bind:this={log}>
		{#each messages as message}
			<ChatMessage role={message.role} content={message.content} />
		{:else}
			<div class="empty">
				<h2>{MODES[mode].label}</h2>
				<p>Attach a contract (PDF or text) or ask a question. Try:</p>
				<div class="starters">
					{#each MODES[mode].starters as starter}
						<button type="button" class="secondary" onclick={() => useStarter(starter)}>{starter}</button>
					{/each}
				</div>
			</div>
		{/each}
	</section>

	{#if errorText}
		<p class="error" role="alert">{errorText}</p>
	{/if}

	<form onsubmit={send}>
		<textarea
			bind:this={textarea}
			bind:value={input}
			{onkeydown}
			rows="3"
			placeholder="Ask about a clause, paste contract text, or request a draft…"
			aria-label="Message"
		></textarea>
		{#if streaming}
			<button type="button" onclick={() => controller?.abort()}>Stop</button>
		{:else}
			<button type="submit" disabled={!canSend}>Send</button>
		{/if}
	</form>

	<p class="disclaimer">
		AI-generated output is not legal advice. A qualified lawyer must review all results and verify every citation.
	</p>
</main>

<style>
	:global(html) {
		color-scheme: light dark;
		--accent: light-dark(#1e3a5f, #7aa2d6);
		--accent-ink: light-dark(white, #0b1626);
		--gold: #b08d3c;
		--line: light-dark(#d6dae0, #3a3f47);
	}

	:global(body) {
		margin: 0;
		font-family: system-ui, sans-serif;
		background: light-dark(#f7f6f2, #14171c);
	}

	main {
		display: flex;
		flex-direction: column;
		gap: 0.75rem;
		box-sizing: border-box;
		height: 100dvh;
		max-width: 52rem;
		margin: 0 auto;
		padding: 1rem;
	}

	header {
		display: flex;
		align-items: center;
		justify-content: space-between;
		padding-bottom: 0.75rem;
		border-bottom: 2px solid var(--gold);
	}

	.brand {
		display: flex;
		align-items: center;
		gap: 0.6rem;
	}

	.logo {
		display: grid;
		place-items: center;
		width: 2.2rem;
		height: 2.2rem;
		border-radius: 0.5rem;
		background: var(--accent);
		color: var(--accent-ink);
		font: 700 1.3rem Georgia, serif;
	}

	h1 {
		margin: 0;
		font: 700 1.25rem Georgia, serif;
	}

	.tagline {
		margin: 0;
		font-size: 0.8rem;
		opacity: 0.7;
	}

	.toolbar {
		display: flex;
		flex-wrap: wrap;
		align-items: end;
		gap: 0.75rem;
	}

	.toolbar label {
		display: flex;
		flex-direction: column;
		gap: 0.25rem;
		font-size: 0.8rem;
		font-weight: 600;
	}

	select,
	input,
	textarea {
		padding: 0.5rem;
		border: 1px solid var(--line);
		border-radius: 0.5rem;
		background: light-dark(white, #1c2027);
		color: inherit;
		font: inherit;
		font-weight: 400;
	}

	.toolbar label.file {
		flex-direction: row;
		align-items: center;
		padding: 0.5rem 1rem;
		border: 1px dashed var(--accent);
		border-radius: 0.5rem;
		color: var(--accent);
		cursor: pointer;
	}

	.file input {
		display: none;
	}

	.doc {
		display: flex;
		gap: 0.75rem;
		align-items: center;
		margin: 0;
		padding: 0.4rem 0.75rem;
		border-radius: 0.5rem;
		background: light-dark(#e8edf4, #232a35);
		font-size: 0.9rem;
	}

	.log {
		flex: 1;
		display: flex;
		flex-direction: column;
		gap: 0.6rem;
		overflow-y: auto;
	}

	.empty {
		margin: auto;
		max-width: 32rem;
		text-align: center;
	}

	.empty h2 {
		margin: 0 0 0.25rem;
		font: 600 1.2rem Georgia, serif;
	}

	.empty p {
		opacity: 0.7;
	}

	.starters {
		display: flex;
		flex-direction: column;
		gap: 0.5rem;
	}

	.error {
		margin: 0;
		color: light-dark(#b91c1c, #fca5a5);
	}

	form {
		display: flex;
		gap: 0.5rem;
	}

	textarea {
		flex: 1;
		resize: none;
	}

	button {
		padding: 0.5rem 1rem;
		border: 0;
		border-radius: 0.5rem;
		background: var(--accent);
		color: var(--accent-ink);
		font: inherit;
		cursor: pointer;
	}

	button.secondary {
		background: transparent;
		color: inherit;
		border: 1px solid var(--line);
		text-align: left;
	}

	button.link {
		padding: 0;
		background: none;
		color: var(--accent);
		text-decoration: underline;
	}

	button:disabled {
		opacity: 0.5;
		cursor: not-allowed;
	}

	.disclaimer {
		margin: 0;
		font-size: 0.75rem;
		text-align: center;
		opacity: 0.6;
	}
</style>
