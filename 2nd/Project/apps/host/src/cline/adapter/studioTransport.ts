import { Agent } from "undici";

/** LM Studio can buffer an entire tool call without sending any SSE data while the model works. */
export class StudioTransport {
    private readonly agent = new Agent({ bodyTimeout: 0 });

    readonly fetch: typeof fetch = (input, init) =>
        // Node 22 types its pluggable dispatcher against Undici 6; the fetch dispatch interface also accepts v7.
        fetch(input, { ...init, dispatcher: this.agent as unknown as RequestInit["dispatcher"] });

    dispose(): Promise<void> {
        return this.agent.destroy();
    }
}
