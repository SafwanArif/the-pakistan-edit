export interface ExportProgressState {
    status: string;
    percent?: number | null;
    detail?: string | null;
}

export type ExportStatusCallback = (state: ExportProgressState | null) => void;

let statusClearTimer: ReturnType<typeof setTimeout> | null = null;

/** Clears any pending export status auto-clear timeout. */
export const clearExportStatusTimer = () => {
    if (statusClearTimer !== null) {
        clearTimeout(statusClearTimer);
        statusClearTimer = null;
    }
};

/** Returns true when `err` represents a deliberate user/component AbortError. */
export const isAbortError = (err: unknown): boolean =>
    (err instanceof DOMException && err.name === "AbortError")
    || (err instanceof Error && err.name === "AbortError");

/** Throws a standard `AbortError` DOMException if `signal` has been aborted. */
export const assertNotAborted = (signal?: AbortSignal) => {
    if (signal?.aborted) throw new DOMException("Export cancelled", "AbortError");
};

/** Updates an export status banner/progress bar and cancels any previously scheduled auto-clear timer. */
export const setExportStatus = (
    onStatus: ExportStatusCallback,
    msg: string | ExportProgressState | null,
    autoClearMs?: number
) => {
    clearExportStatusTimer();
    const next = typeof msg === "string" ? { status: msg } : msg;
    onStatus(next);
    if (autoClearMs && next !== null) {
        statusClearTimer = setTimeout(() => {
            statusClearTimer = null;
            onStatus(null);
        }, autoClearMs);
    }
};
