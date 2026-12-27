"use client";

import { useEffect, useRef, useState } from "react";
import { isAbortError, setExportStatus, type ExportProgressState, type ExportStatusCallback } from "../utils/exportStatus";

const executeExportTask = async (
    task: (onStatus: ExportStatusCallback, signal: AbortSignal) => Promise<void>,
    onStatus: ExportStatusCallback,
    signal: AbortSignal,
    errorTag: string
): Promise<void> => {
    try {
        await task(onStatus, signal);
    } catch (err) {
        if (!signal.aborted && !isAbortError(err)) {
            console.error(errorTag, err);
            setExportStatus(onStatus, { status: `Export Error: ${err instanceof Error ? err.message : "Export failed"}`, percent: null });
        }
    }
};

interface RunExportOptions {
    replaceActive?: boolean;
}

/** Shared abortable export lifecycle controller used by both Carousel and Video studios without bundling export engines. */
export const useExportController = () => {
    const [exportStatus, setExportStatusState] = useState<ExportProgressState | null>(null);
    const [isExporting, setIsExporting] = useState(false);
    const exportAbortRef = useRef<AbortController | null>(null);
    const clearTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

    const clearAutoTimer = () => {
        if (clearTimerRef.current !== null) {
            clearTimeout(clearTimerRef.current);
            clearTimerRef.current = null;
        }
    };

    const applyStatus: ExportStatusCallback = (next, autoClearMs) => {
        clearAutoTimer();
        setExportStatusState(next);
        if (autoClearMs && next !== null) {
            clearTimerRef.current = setTimeout(() => {
                clearTimerRef.current = null;
                setExportStatusState(null);
            }, autoClearMs);
        }
    };

    useEffect(() => () => {
        exportAbortRef.current?.abort();
        exportAbortRef.current = null;
        clearAutoTimer();
    }, []);

    const closeExport = () => {
        setExportStatus(applyStatus, null);
    };

    const cancelExport = () => {
        exportAbortRef.current?.abort();
        exportAbortRef.current = null;
        setIsExporting(false);
        setExportStatus(applyStatus, null);
    };

    const showStatus = (msg: string | ExportProgressState | null, autoClearMs?: number) => {
        setExportStatus(applyStatus, msg, autoClearMs);
    };

    const runExport = async (
        task: (onStatus: ExportStatusCallback, signal: AbortSignal) => Promise<void>,
        errorTag: string,
        options?: RunExportOptions
    ) => {
        if (options?.replaceActive) exportAbortRef.current?.abort();
        else if (exportAbortRef.current) return;

        clearAutoTimer();
        const controller = new AbortController();
        exportAbortRef.current = controller;
        setIsExporting(true);
        const onStatus: ExportStatusCallback = (msg, autoClearMs) => {
            if (!controller.signal.aborted) applyStatus(msg, autoClearMs);
        };
        await executeExportTask(task, onStatus, controller.signal, errorTag);
        if (exportAbortRef.current === controller) {
            exportAbortRef.current = null;
            setIsExporting(false);
        }
    };

    return { exportStatus, isExporting, closeExport, cancelExport, showStatus, runExport };
};
