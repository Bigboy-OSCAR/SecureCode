/** Real HTTP checks for the production UI proxy, bootstrap cookie, streaming and file confinement. */
import assert from "node:assert/strict";
import { createServer, request } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { findFreePorts } from "../lib/ports.js";
import { startDesktopUi } from "../desktop/uiServer.js";

it("serves built files, confines paths and streams API cookies without rewriting the browser origin", async () => {
    const directory = mkdtempSync(join(tmpdir(), "localdesk-ui-"));
    writeFileSync(join(directory, "index.html"), '<div id="root">built</div>');
    const ports = await findFreePorts();
    const host = createServer((req, res) => {
        assert.equal(req.headers.host, `127.0.0.1:${ports.hostPort}`);
        assert.equal(req.headers.origin, `http://127.0.0.1:${ports.uiPort}`);
        res.writeHead(200, { "content-type": "text/event-stream", "set-cookie": "session=test; HttpOnly; Path=/api" });
        res.write("event: ready\ndata: one\n\n");
        res.end("event: ready\ndata: two\n\n");
    });
    await new Promise<void>((done) => host.listen(ports.hostPort, "127.0.0.1", done));
    const ui = await startDesktopUi({ ...ports, directory });
    try {
        assert.match(await (await fetch(ui.url)).text(), /built/);
        assert.equal((await fetch(ui.url + "/%2e%2e%2fsecret")).status, 404);
        assert.equal((await fetch(ui.url + "/missing.js")).status, 404);
        const response = await fetch(ui.url + "/api/v1/events", { headers: { origin: ui.url } });
        assert.match(response.headers.get("set-cookie") ?? "", /HttpOnly/);
        assert.match(await response.text(), /data: one\n\nevent: ready\ndata: two/);
        const rebindingStatus = await new Promise<number | undefined>((done, reject) => {
            const req = request(ui.url, { headers: { host: "attacker.invalid" } }, (res) => {
                res.resume();
                done(res.statusCode);
            });
            req.on("error", reject);
            req.end();
        });
        assert.equal(rebindingStatus, 403);
    } finally {
        await ui.stop();
        await new Promise<void>((done) => host.close(() => done()));
        rmSync(directory, { recursive: true, force: true });
    }
});

it("ends an interrupted response so the desktop can reconnect to the same host", async () => {
    const directory = mkdtempSync(join(tmpdir(), "localdesk-stream-"));
    writeFileSync(join(directory, "index.html"), "LocalDesk");
    const ports = await findFreePorts();
    let interrupt: (() => void) | undefined;
    const host = createServer((req, res) => {
        if (req.url === "/api/events") {
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.write("data: first\n\n");
            interrupt = () => res.destroy();
        } else res.end("ready");
    });
    await new Promise<void>((done) => host.listen(ports.hostPort, "127.0.0.1", done));
    const ui = await startDesktopUi({ ...ports, directory });
    try {
        const signal = AbortSignal.timeout(3000);
        const stream = await fetch(ui.url + "/api/events", { signal });
        assert.ok(stream.body);
        const reader = stream.body.getReader();
        const first = await reader.read();
        assert.ok(!first.done);
        assert.ok(first.value instanceof Uint8Array);
        assert.match(new TextDecoder().decode(first.value), /data: first/);
        assert.ok(interrupt);
        interrupt();
        await assert.rejects(reader.read());
        assert.equal(signal.aborted, false, "the proxy must end the broken stream before the client times out");
        assert.equal(await (await fetch(ui.url + "/api/health")).text(), "ready");
    } finally {
        await ui.stop();
        await new Promise<void>((done) => host.close(() => done()));
        rmSync(directory, { recursive: true, force: true });
    }
});
