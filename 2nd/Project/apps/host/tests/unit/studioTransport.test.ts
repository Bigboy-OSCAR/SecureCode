import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import { createRequire } from "node:module";
import { test } from "node:test";
import { StudioTransport } from "../../src/cline/adapter/studioTransport.js";

test("buffered LM Studio responses survive idle time and remain cancellable", { timeout: 5000 }, async (t) => {
    let stream: ServerResponse | undefined;
    const server = createServer((_request, response) => {
        stream = response;
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.write(": ready\n\n");
    });
    const transport = new StudioTransport();
    t.after(async () => {
        await transport.dispose();
        await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const url = `http://127.0.0.1:${address.port}/v1/chat/completions`;
    const response = await transport.fetch(url);
    assert.ok(stream);
    // The pinned Undici package exposes its coarse socket clock for transport tests.
    const timers = createRequire(import.meta.url)("undici/lib/util/timers.js") as { tick(ms: number): void };
    timers.tick(1000);
    timers.tick(6 * 60 * 1000);
    stream.end("data: [DONE]\n\n");
    assert.match(await response.text(), /\[DONE\]/);

    const controller = new AbortController();
    const pending = await transport.fetch(url, { signal: controller.signal });
    controller.abort();
    await assert.rejects(pending.text(), { name: "AbortError" });

    const closing = await transport.fetch(url);
    await transport.dispose();
    await assert.rejects(closing.text());
});
