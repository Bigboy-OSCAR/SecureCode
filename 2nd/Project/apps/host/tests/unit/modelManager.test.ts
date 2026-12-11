import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ContractValidator, SCHEMA_REFS, type ModelListResponse } from "@securecode/contracts";
import { ModelManager } from "../../src/app/models/modelManager.js";
import { localModelProfiles, type ModelProfile } from "../../src/app/models/modelProfiles.js";
import { BrowserAuth, SESSION_TTL_MS } from "../../src/security/browserAuth.js";

const profile: ModelProfile = {
    model_id: "local-test",
    display_name: "Local model",
    runtime: "llama-cpp",
    context_limit_tokens: 32768,
    maxOutputTokens: 2048,
    available: true,
    baseUrl: "http://127.0.0.1:8080/v1",
    modelPath: "/private/model.gguf",
    executable: "/private/llama-server",
    apiKey: "fixture-private-key",
};

test("local model profiles reserve independent output budgets for file generation", () => {
    const env = { SECURECODE_MODEL_CONTEXT_LIMIT: "32768", SECURECODE_MAX_OUTPUT_TOKENS: "2048" };
    const budgets = (overrides: NodeJS.ProcessEnv) =>
        localModelProfiles({ ...env, ...overrides }, tmpdir()).map((model) => [model.model_id, model.maxOutputTokens]);
    assert.deepEqual(budgets({}), [
        ["qwen3.8-27b-mlx", 8192],
        ["qwen2.5-7b-instruct", 2048],
    ]);
    assert.deepEqual(budgets({ SECURECODE_MODEL_CONTEXT_LIMIT: "8192", SECURECODE_MAX_OUTPUT_TOKENS: "6000" }), [
        ["qwen3.8-27b-mlx", 2048],
        ["qwen2.5-7b-instruct", 4096],
    ]);
    assert.deepEqual(budgets({ SECURECODE_STUDIO_MAX_OUTPUT_TOKENS: "3000" }), [
        ["qwen3.8-27b-mlx", 3000],
        ["qwen2.5-7b-instruct", 2048],
    ]);
    assert.throws(() => budgets({ SECURECODE_STUDIO_MAX_OUTPUT_TOKENS: "32768" }), /SECURECODE_STUDIO_MAX_OUTPUT/);
});

test("startup selects an installed model when the saved or configured model has been removed", (t) => {
    const dir = mkdtempSync(join(tmpdir(), "localdesk-startup-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const selectionFile = join(dir, "selection.json");
    const profiles = [
        { ...profile },
        { ...profile, model_id: "configured" },
        { ...profile, model_id: "missing", available: false },
    ];
    const manager = new ModelManager({
        profiles,
        selectionFile,
        activeModelId: null,
        hasActiveRuns: () => false,
        activate: async () => {},
    });
    writeFileSync(selectionFile, JSON.stringify({ model_id: "missing" }));
    assert.equal(manager.startupSelection("configured"), "configured");
    assert.equal(manager.startupSelection("missing"), profile.model_id);
    writeFileSync(selectionFile, JSON.stringify({ model_id: profile.model_id }));
    assert.equal(manager.startupSelection("configured"), profile.model_id);
    for (const model of profiles) model.available = false;
    assert.equal(manager.startupSelection("configured"), null);
});

test("model switching blocks concurrent turns, exposes loading, persists only the model ID and fails closed", async () => {
    const directory = mkdtempSync(join(tmpdir(), "localdesk-models-"));
    let running = true;
    let finish: (() => void) | undefined;
    let fail = false;
    const manager = new ModelManager({
        profiles: [profile],
        selectionFile: join(directory, "selection.json"),
        activeModelId: null,
        hasActiveRuns: () => running,
        activate: async () => {
            if (fail) throw new Error("private provider details");
            await new Promise<void>((resolve) => {
                finish = resolve;
            });
        },
    });
    try {
        await assert.rejects(manager.select(profile.model_id), /끝난 뒤/);
        running = false;
        const loading = manager.select(profile.model_id);
        assert.equal(manager.snapshot().status, "loading");
        assert.equal(manager.ready(), false);
        await assert.rejects(manager.select(profile.model_id), /끝난 뒤/);
        finish?.();
        const result = ContractValidator.load().parse<ModelListResponse>(SCHEMA_REFS.modelListResponse, await loading);
        assert.equal(result.active_model_id, profile.model_id);
        assert.equal(manager.startupSelection("missing"), profile.model_id);
        assert.equal(JSON.stringify(result).includes("private"), false);
        const failed = new ModelManager({
            profiles: [profile],
            selectionFile: join(directory, "failed.json"),
            activeModelId: null,
            hasActiveRuns: () => false,
            activate: async () => {
                throw new Error("secret");
            },
        });
        fail = true;
        await assert.rejects(failed.select(profile.model_id));
        assert.equal(failed.ready(), false);
        assert.equal(failed.snapshot().active_model_id, null);
        assert.equal(failed.snapshot().status, "error");
        assert.equal(JSON.stringify(failed.snapshot()).includes("secret"), false);
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
});

test("launcher can reissue a one-time code after browser expiry without replacing host state", () => {
    let now = 1000;
    const auth = new BrowserAuth("old-fixture-bootstrap", () => now);
    const first = auth.exchange("old-fixture-bootstrap");
    assert.equal(first.kind, "ok");
    if (first.kind !== "ok") return;
    now += SESSION_TTL_MS + 1;
    assert.equal(auth.isAuthenticated(`securecode_session=${first.token}`), false);
    const code = auth.reissueCode();
    assert.equal(auth.exchange("old-fixture-bootstrap").kind, "invalid");
    const renewed = auth.exchange(code);
    assert.equal(renewed.kind, "ok");
    assert.equal(auth.exchange(code).kind, "invalid");
});
