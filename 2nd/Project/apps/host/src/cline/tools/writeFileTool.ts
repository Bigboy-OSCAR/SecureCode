import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { field, objectSchema, review, REVIEW_MAX_BYTES, ToolInputFieldError, type ProjectTool } from "./toolSupport.js";
import { resolveForWrite, toRelative } from "./workspacePaths.js";

const WRITE_MAX_BYTES = 1024 * 1024;
const CURSOR_PATTERN = /^(0|[1-9][0-9]{0,6}):([a-f0-9]{64})$/;

function writeCursor(bytes: Buffer): string {
    return `${bytes.length}:${createHash("sha256").update(bytes).digest("hex")}`;
}

function appendOffset(cursor: string): number {
    const match = CURSOR_PATTERN.exec(cursor);
    if (!match || Number(match[1]) > WRITE_MAX_BYTES) {
        throw new ToolInputFieldError('copy "append_after" exactly from the preceding write_file result');
    }
    return Number(match[1]);
}

/** All workspace writes execute synchronously in the host. Verify the prior bytes again after approval.
 * Keeping the same descriptor for the read and append avoids reopening a replaced target. */
function appendChunk(target: string, cursor: string, chunk: Buffer): Buffer {
    const offset = appendOffset(cursor);
    const end = offset + chunk.length;
    if (end > WRITE_MAX_BYTES) throw new Error("resulting file exceeds 1 MiB");
    const descriptor = openSync(target, constants.O_RDWR | constants.O_APPEND | constants.O_NOFOLLOW);
    try {
        const stat = fstatSync(descriptor);
        const mismatch = "file changed since the preceding write; inspect it before retrying";
        if (!stat.isFile() || stat.size < offset || stat.size > end) throw new Error(mismatch);
        const current = readFileSync(descriptor);
        const suffix = current.subarray(offset);
        if (writeCursor(current.subarray(0, offset)) !== cursor || !suffix.equals(chunk.subarray(0, suffix.length))) {
            throw new Error(mismatch);
        }
        // A repeated chunk is a no-op. A retry after a short OS write resumes at the first missing byte.
        const remaining = chunk.subarray(suffix.length);
        if (remaining.length > 0) writeFileSync(descriptor, remaining);
        return Buffer.concat([current, remaining]);
    } finally {
        closeSync(descriptor);
    }
}

export function writeFileTool(root: string): ProjectTool {
    return {
        requiresApproval: true,
        review: (input) => {
            const path = field(input, "path", true);
            const content = field(input, "content", true);
            const cursor = field(input, "append_after", false);
            const summary =
                cursor === undefined ? `write ${path}` : `append at byte ${appendOffset(cursor)} of ${path}`;
            return review("file_change", summary, content, [path]);
        },
        refuse: () => null,
        tool: {
            name: "write_file",
            description:
                "Create or replace a UTF-8 workspace file with path and content. For a larger file, write successive small chunks: " +
                "omit append_after for the first chunk, then copy append_after from the previous successful result and send only new content. " +
                `Each chunk must fit the generation budget and the ${REVIEW_MAX_BYTES}-byte approval preview.`,
            inputSchema: objectSchema(
                {
                    path: { type: "string" },
                    content: { type: "string" },
                    append_after: {
                        type: "string",
                        description: "Continuation value from the preceding write_file result.",
                    },
                },
                ["path", "content"],
            ),
            execute: async (input) => {
                const path = field(input, "path", true);
                const content = Buffer.from(field(input, "content", true), "utf8");
                const cursor = field(input, "append_after", false);
                if (content.length > REVIEW_MAX_BYTES) throw new Error("split the file into smaller approved chunks");
                const target = resolveForWrite(root, path);
                let bytes: Buffer = content;
                if (cursor === undefined) writeFileSync(target, content);
                else bytes = appendChunk(target, cursor, content);
                return `wrote ${toRelative(root, target)} (${bytes.length} bytes)\nappend_after: ${writeCursor(bytes)}`;
            },
        },
    };
}
