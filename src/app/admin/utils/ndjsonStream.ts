const parseNdjsonLine = <T>(trimmed: string): T | null => {
    if (!trimmed) return null;
    try {
        return JSON.parse(trimmed) as T;
    } catch {
        throw new Error(`Malformed telemetry event from server: ${trimmed.slice(0, 120)}`);
    }
};

/**
 * Streams an `application/x-ndjson` Fetch Response line-by-line with UTF-8 chunk buffering,
 * trailing-line flush, and immediate `AbortSignal` reader cancellation.
 */
export async function consumeNdjsonStream<T>(
    response: Response,
    onEvent: (event: T) => void,
    signal?: AbortSignal
): Promise<void> {
    if (!response.body) return;
    if (signal?.aborted) {
        void response.body.cancel().catch(() => {});
        return;
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    const emitLine = (line: string) => {
        if (signal?.aborted) return;
        const parsed = parseNdjsonLine<T>(line.trim());
        if (parsed !== null) onEvent(parsed);
    };

    const onAbort = () => { void reader.cancel().catch(() => {}); };
    signal?.addEventListener("abort", onAbort, { once: true });

    let completed = false;
    try {
        while (true) {
            if (signal?.aborted) break;
            const { value, done } = await reader.read();
            if (done || signal?.aborted) break;
            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split("\n");
            buffer = lines.pop() ?? "";
            for (const line of lines) emitLine(line);
        }
        if (!signal?.aborted) {
            buffer += decoder.decode();
            if (buffer.trim()) emitLine(buffer);
            completed = true;
        }
    } finally {
        signal?.removeEventListener("abort", onAbort);
        if (!completed) {
            await reader.cancel().catch(() => { /* stream already cancelled */ });
        }
        reader.releaseLock();
    }
}

/** Shared XHR multipart POST with upload byte progress and streaming NDJSON event parsing. */
export const postFormDataNdjson = <T extends { error?: string }>(
    url: string,
    formData: FormData,
    handlers: {
        onEvent: (event: T) => void;
        onUploadProgress?: (loaded: number, total: number) => void;
        abortMessage?: string;
        networkErrorMessage?: string;
        signal?: AbortSignal;
    }
): Promise<void> =>
    new Promise((resolve, reject) => {
        const abortMsg = handlers.abortMessage ?? "Request aborted";
        if (handlers.signal?.aborted) { reject(new DOMException(abortMsg, "AbortError")); return; }
        const xhr = new XMLHttpRequest();
        let parsedOffset = 0;
        let settled = false;

        const detach = () => {
            handlers.signal?.removeEventListener("abort", onAbort);
            xhr.upload.onprogress = null;
            xhr.onprogress = null;
            xhr.onload = null;
            xhr.onerror = null;
            xhr.onabort = null;
        };
        const finishReject = (err: Error) => {
            if (settled) return;
            settled = true;
            detach();
            try { xhr.abort(); } catch { /* already closed */ }
            reject(err);
        };
        const onAbort = () => finishReject(new DOMException(abortMsg, "AbortError"));
        handlers.signal?.addEventListener("abort", onAbort, { once: true });

        const parseLine = (line: string) => {
            const trimmed = line.trim();
            if (!trimmed || settled) return;
            let evt: T;
            try {
                evt = JSON.parse(trimmed) as T;
            } catch {
                if (xhr.status >= 200 && xhr.status < 300) {
                    finishReject(new Error(`Malformed telemetry event from server: ${trimmed.slice(0, 120)}`));
                }
                return;
            }
            if (evt.error) { finishReject(new Error(evt.error)); return; }
            if (xhr.status >= 400) return;
            try {
                handlers.onEvent(evt);
            } catch (err) {
                finishReject(err instanceof Error ? err : new Error(String(err)));
            }
        };
        const parseChunk = (flushFinal = false) => {
            const text = xhr.responseText || "";
            const remaining = text.slice(parsedOffset);
            if (!remaining) return;
            const lines = remaining.split("\n");
            if (lines.length > 1) {
                parsedOffset = text.lastIndexOf("\n") + 1;
                lines.pop();
                for (const line of lines) parseLine(line);
            }
            if (flushFinal) {
                const tail = text.slice(parsedOffset);
                parsedOffset = text.length;
                if (tail.trim()) parseLine(tail);
            }
        };

        xhr.open("POST", url);
        xhr.setRequestHeader("Accept", "application/x-ndjson");
        xhr.upload.onprogress = (e) => {
            if (e.lengthComputable && e.total > 0) handlers.onUploadProgress?.(e.loaded, e.total);
        };
        xhr.onprogress = () => parseChunk(false);
        xhr.onload = () => {
            parseChunk(true);
            if (settled) return;
            settled = true;
            detach();
            if (xhr.status >= 200 && xhr.status < 300) { resolve(); return; }
            let errMsg = `Request failed (${xhr.status})`;
            try {
                const parsed = JSON.parse(xhr.responseText) as { error?: string };
                if (parsed.error) errMsg = parsed.error;
            } catch { /* non-JSON body */ }
            reject(new Error(errMsg));
        };
        xhr.onerror = () => finishReject(new Error(handlers.networkErrorMessage ?? "Network error"));
        xhr.onabort = () => finishReject(new DOMException(abortMsg, "AbortError"));
        xhr.send(formData);
    });
