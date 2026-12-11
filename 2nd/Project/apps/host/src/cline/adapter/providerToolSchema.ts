/** llama.cpp expands bounded strings into grammar rules; many large limits overflow its parser.
 * The SDK still owns the original schemas and executor/service validation. Only the model-visible
 * generation hints are simplified, before the final payload is counted and sent.
 */
function generationSchema(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(generationSchema);
    if (typeof value !== "object" || value === null) return value;
    return Object.fromEntries(
        Object.entries(value)
            .filter(([key]) => key !== "maxLength")
            .map(([key, child]) => [key, generationSchema(child)]),
    );
}

export const QWEN_STUDIO_MODEL = "qwen3.8-27b-mlx";

export function providerSystemPrompt(
    prompt: string,
    { providerId, modelId }: { providerId: string; modelId: string },
): string {
    if (providerId !== "openai-compatible" || modelId !== QWEN_STUDIO_MODEL) return prompt;
    return (
        prompt +
        "\nFor file tasks, limit initial planning to one sentence, then call the next workspace tool. " +
        "Compose source only in the write_file content argument, including when retrying a failed edit."
    );
}

export function normalizeProviderRequest(body: string, providerId: string, modelId: string): string {
    if (providerId !== "openai-compatible") return body;
    let parsed: {
        messages?: { role?: string; reasoning_content?: unknown }[];
        tools?: { function?: { parameters?: unknown } }[];
    };
    try {
        parsed = JSON.parse(body) as typeof parsed;
    } catch {
        return body;
    }
    // The Studio template replays private drafts by default; its SDK counter uses only visible
    // content and tool history. Keep that same history on the wire, including every call/result.
    if (modelId === QWEN_STUDIO_MODEL && Array.isArray(parsed?.messages)) {
        for (const message of parsed.messages) {
            if (message?.role === "assistant") delete message.reasoning_content;
        }
    }
    if (Array.isArray(parsed?.tools)) {
        for (const tool of parsed.tools) {
            if (tool.function?.parameters) tool.function.parameters = generationSchema(tool.function.parameters);
        }
    }
    return JSON.stringify(parsed);
}
