export interface ExportProgressState {
    status: string;
    percent?: number | null;
    detail?: string | null;
}

export type ExportStatusCallback = (state: ExportProgressState | null, autoClearMs?: number) => void;

/** Returns true when `err` represents a deliberate user/component AbortError. */
export const isAbortError = (err: unknown): boolean =>
    (err instanceof DOMException && err.name === "AbortError")
    || (err instanceof Error && err.name === "AbortError");

/** Throws a standard `AbortError` DOMException if `signal` has been aborted. */
export const assertNotAborted = (signal?: AbortSignal) => {
    if (signal?.aborted) throw new DOMException("Export cancelled", "AbortError");
};

/** Dispatches a normalized export status banner/progress update. */
export const setExportStatus = (
    onStatus: ExportStatusCallback,
    msg: string | ExportProgressState | null,
    autoClearMs?: number
) => {
    onStatus(typeof msg === "string" ? { status: msg } : msg, autoClearMs);
};
