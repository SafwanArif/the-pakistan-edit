"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { clearExportStatusTimer, isAbortError, setExportStatus, type ExportProgressState, type ExportStatusCallback } from "../utils/exportStatus";

interface RunExportOptions {
    replaceActive?: boolean;
}

/** Shared abortable export lifecycle controller used by both Carousel and Video studios without bundling export engines. */
export const useExportController = () => {
    const [exportStatus, setExportStatusState] = useState<ExportProgressState | null>(null);
    const [isExporting, setIsExporting] = useState(false);
    const exportAbortRef = useRef<AbortController | null>(null);

    useEffect(() => () => {
        exportAbortRef.current?.abort();
        exportAbortRef.current = null;
        clearExportStatusTimer();
    }, []);

    const closeExport = useCallback(() => {
        setExportStatus(setExportStatusState, null);
    }, []);

    const cancelExport = useCallback(() => {
        exportAbortRef.current?.abort();
        exportAbortRef.current = null;
        setIsExporting(false);
        setExportStatus(setExportStatusState, null);
    }, []);

    const showStatus = useCallback((msg: string | ExportProgressState | null, autoClearMs?: number) => {
        setExportStatus(setExportStatusState, msg, autoClearMs);
    }, []);

    const runExport = useCallback(async (
        task: (onStatus: ExportStatusCallback, signal: AbortSignal) => Promise<void>,
        errorTag: string,
        options?: RunExportOptions
    ) => {
        if (options?.replaceActive) exportAbortRef.current?.abort();
        else if (exportAbortRef.current) return;

        const controller = new AbortController();
        exportAbortRef.current = controller;
        setIsExporting(true);
        const onStatus: ExportStatusCallback = (msg) => {
            if (!controller.signal.aborted) setExportStatusState(msg);
        };
        try {
            await task(onStatus, controller.signal);
        } catch (err) {
            if (!controller.signal.aborted && !isAbortError(err)) {
                console.error(errorTag, err);
                setExportStatus(onStatus, { status: `Export Error: ${err instanceof Error ? err.message : "Export failed"}`, percent: null });
            }
        } finally {
            if (exportAbortRef.current === controller) {
                exportAbortRef.current = null;
                setIsExporting(false);
            }
        }
    }, []);

    return { exportStatus, isExporting, closeExport, cancelExport, showStatus, runExport };
};
