import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { REVIEW_MAX_BYTES } from "../../src/cline/tools/toolSupport.js";
import { writeFileTool } from "../../src/cline/tools/writeFileTool.js";

describe("reviewable write_file chunks", () => {
    let root: string;
    const path = "page.html";
    const context = { agentId: "local", iteration: 1 };
    const execute = (content: string, appendAfter?: string): Promise<unknown> =>
        Promise.resolve(writeFileTool(root).tool.execute({ path, content, append_after: appendAfter }, context));
    const cursorFrom = (result: unknown): string => {
        const match = /\nappend_after: (\S+)$/.exec(String(result));
        assert.ok(match?.[1]);
        return match[1];
    };

    beforeEach(() => {
        root = mkdtempSync(join(tmpdir(), "localdesk-write-"));
    });
    afterEach(() => rmSync(root, { recursive: true, force: true }));

    it("preserves full replacement, displays exact append review, and counts UTF-8 bytes across two chunks", async () => {
        writeFileSync(join(root, path), "prior content");
        const first = "가".repeat(5000);
        const next = "✨".repeat(5000);
        const cursor = cursorFrom(await execute(first));
        const tool = writeFileTool(root);
        assert.equal(tool.requiresApproval, true);
        const input = { path, content: next, append_after: cursor };
        assert.deepEqual(tool.review(input), {
            kind: "file_change",
            summary: "append at byte 15000 of page.html",
            target_paths: [path],
            content: next,
            reviewable: true,
            content_truncated: false,
        });
        const second = await execute(next, cursor);
        assert.match(cursorFrom(second), /^30000:/);
        assert.equal(await execute(next, cursor), second);
        assert.equal(readFileSync(join(root, path), "utf8"), first + next);
    });

    it("rechecks the file after approval and refuses conflicting bytes or same-size prefix edits", async () => {
        const cursor = cursorFrom(await execute("one"));
        const input = { path, content: " suffix", append_after: cursor };
        assert.ok(writeFileTool(root).review(input).reviewable);
        for (const changed of ["two", "one other", "on"]) {
            writeFileSync(join(root, path), changed);
            await assert.rejects(execute(input.content, cursor), /file changed/);
            assert.equal(readFileSync(join(root, path), "utf8"), changed);
        }
    });

    it("resumes an interrupted append without duplicating its bytes", async () => {
        const cursor = cursorFrom(await execute("가"));
        writeFileSync(join(root, path), Buffer.from("가✨").subarray(0, 4));
        await execute("✨", cursor);
        assert.equal(readFileSync(join(root, path), "utf8"), "가✨");
    });

    it("retains the preview ceiling and rejects malformed cursors and redirected destinations", async () => {
        const tool = writeFileTool(root);
        const large = "x".repeat(REVIEW_MAX_BYTES + 1);
        assert.equal(tool.review({ path, content: large }).reviewable, false);
        await assert.rejects(execute(large), /smaller approved chunks/);
        assert.throws(() => tool.review({ path, content: "z", append_after: "" }), /append_after/);
        const cursor = cursorFrom(await execute("ok"));
        const other = join(root, "other.txt");
        writeFileSync(other, "ok");
        rmSync(join(root, path));
        symlinkSync(other, join(root, path));
        await assert.rejects(execute("do not append", cursor), /links/);
        assert.equal(readFileSync(other, "utf8"), "ok");
    });
});
