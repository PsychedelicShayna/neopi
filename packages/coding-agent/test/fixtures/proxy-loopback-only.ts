// Guards Bun fetch and preconnect. Run the integration suite in a loopback-only
// network namespace to constrain native transports that do not use these APIs.
const realFetch = globalThis.fetch;
const stalledVideoNotification = process.env.NPI_TEST_STALLED_VIDEO_NOTIFICATION;
const openAIOrigin = process.env.NPI_TEST_OPENAI_ORIGIN;

function checkLoopback(url: URL): void {
	if (url.hostname === "127.0.0.1" && (url.protocol === "http:" || url.protocol === "https:")) return;
	// A discovery fallback could swallow a rejected fetch; fail the subprocess instead.
	process.stderr.write(`Non-loopback request refused in proxy test: ${url.origin}\n`);
	process.exit(1);
}

function loopbackFetch(input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]): Promise<Response> {
	checkLoopback(new URL(input instanceof Request ? input.url : input));
	return realFetch(input, { ...init, redirect: "error" });
}
globalThis.fetch = Object.assign(
	async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
		const url = new URL(input instanceof Request ? input.url : input);
		const method = init?.method ?? (input instanceof Request ? input.method : "GET");
		if (
			method === "GET" &&
			(url.href === "https://catalog.stencil.so/models.json.zstd" || url.origin === "https://registry.npmjs.org")
		) {
			// Optional catalog and update metadata are unavailable in the fixture.
			return new Response(null, { status: 503 });
		}
		if (stalledVideoNotification && url.origin === "https://openrouter.ai" && method === "GET") {
			return Response.json({ data: [] });
		}
		if (
			stalledVideoNotification &&
			url.origin === "https://openrouter.ai" &&
			url.pathname === "/api/v1/videos" &&
			method === "POST"
		) {
			await loopbackFetch(new URL(stalledVideoNotification), { method: "POST" });
			// Deliberately ignore AbortSignal entirely; the gateway must stop waiting on its own.
			return Promise.withResolvers<Response>().promise;
		}
		if (url.origin === "https://api.anthropic.com" && url.pathname === "/v1/models") {
			const loopback = process.env.ANTHROPIC_BASE_URL;
			if (loopback) return loopbackFetch(new URL(`${url.pathname}${url.search}`, loopback), init);
		}
		if (openAIOrigin && url.origin === "https://api.openai.com") {
			const target = new URL(`${url.pathname}${url.search}`, openAIOrigin);
			return loopbackFetch(
				target,
				input instanceof Request
					? { method: input.method, headers: input.headers, body: input.body, signal: input.signal, ...init }
					: init,
			);
		}
		return loopbackFetch(input, init);
	},
	{
		preconnect(url: string | URL, options?: Parameters<typeof fetch.preconnect>[1]) {
			checkLoopback(new URL(url));
			realFetch.preconnect(url, options);
		},
	},
);
