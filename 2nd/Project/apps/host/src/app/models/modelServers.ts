/** Owns only model processes started by this host; never stops unrelated local servers. */
import { spawn, type ChildProcess } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import type { ModelProfile } from "./modelProfiles.js";

import { LocalStudioRuntime, type OwnedStudioModel, type StudioRuntime } from "./studioRuntime.js";

/** A busy port must never be mistaken for the selected model, including during cold startup. */
async function llamaStatus(profile: ModelProfile, signal: AbortSignal): Promise<"offline" | "loading" | "ready"> {
    const options = {
        headers: { authorization: `Bearer ${profile.apiKey}` },
        signal: AbortSignal.any([signal, AbortSignal.timeout(1000)]),
    };
    const response = await fetch(`${profile.baseUrl}/models`, options).catch(() => null);
    signal.throwIfAborted();
    if (!response) return "offline";
    if (!response.ok) await response.body?.cancel();
    if (response.status === 503) return "loading";
    const catalog = response.ok ? ((await response.json()) as { data?: { id: string }[] }) : null;
    if (!catalog?.data?.some((model) => model.id === profile.model_id)) {
        throw new Error("the local endpoint does not serve the selected model with the configured credentials");
    }
    const health = await fetch(new URL("/health", profile.baseUrl), options).catch(() => null);
    await health?.body?.cancel();
    return health?.ok ? "ready" : "loading";
}

export class ModelServers {
    private llama: ChildProcess | null = null;
    private loadedStudio: OwnedStudioModel | null = null;
    private pending: { controller: AbortController; done: Promise<void> } | null = null;

    constructor(private readonly studio: StudioRuntime = new LocalStudioRuntime()) {}

    load(profile: ModelProfile): Promise<void> {
        const previous = this.stop();
        const controller = new AbortController();
        const pending = { controller, done: Promise.resolve() };
        this.pending = pending;
        pending.done = (async () => {
            await previous;
            const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(240000)]);
            signal.throwIfAborted();
            await this.loadProfile(profile, signal);
            signal.throwIfAborted();
        })().catch(async (error: unknown) => {
            await this.releaseOwned();
            throw error;
        });
        return pending.done.finally(() => {
            if (this.pending === pending) this.pending = null;
        });
    }

    private async loadProfile(profile: ModelProfile, signal: AbortSignal): Promise<void> {
        if (profile.runtime === "lm-studio") {
            this.loadedStudio = await this.studio.load(profile, signal);
            return;
        }
        const existing = await llamaStatus(profile, signal);
        if (existing === "ready") return;
        let failed = false;
        if (existing === "offline") {
            this.llama = spawn(
                profile.executable,
                [
                    "--model",
                    profile.modelPath,
                    "--host",
                    "127.0.0.1",
                    "--port",
                    new URL(profile.baseUrl).port || "80",
                    "--ctx-size",
                    String(profile.context_limit_tokens),
                    "--parallel",
                    "1",
                    "--jinja",
                    "--alias",
                    profile.model_id,
                    "--api-key",
                    profile.apiKey,
                ],
                { stdio: "ignore", windowsHide: true },
            );
            this.llama.once("error", () => {
                failed = true;
            });
            this.llama.once("exit", () => {
                failed = true;
            });
        }
        while (!failed) {
            await delay(500, undefined, { signal });
            if (!failed && (await llamaStatus(profile, signal)) === "ready") return;
        }
        throw new Error("local model server did not become ready");
    }

    async stop(): Promise<void> {
        const pending = this.pending;
        this.pending = null;
        pending?.controller.abort(new Error("model load stopped"));
        await pending?.done.catch(() => {});
        await this.releaseOwned();
    }

    private async releaseOwned(): Promise<void> {
        const child = this.llama;
        this.llama = null;
        if (child?.pid && child.exitCode === null && child.signalCode === null) {
            const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
            child.kill("SIGTERM");
            await Promise.race([exited, delay(4000, undefined, { ref: false })]);
            if (child.exitCode === null && child.signalCode === null) {
                child.kill("SIGKILL");
                await exited;
            }
        }
        const studio = this.loadedStudio;
        this.loadedStudio = null;
        if (studio) await studio.stop().catch(() => {});
    }
}
