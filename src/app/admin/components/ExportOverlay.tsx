"use client";

import React, { useEffect, useRef } from "react";
import { TPEVectorLogo } from "@/components/templates/TPEVectorLogo";

interface ExportOverlayProps {
    status: string;
    percent?: number | null;
    detail?: string | null;
    onClose?: () => void;
    onCancel?: () => void;
}

/** Full-viewport native top-layer `<dialog>` displaying live export progress bar, cancel, and dismissible error feedback. */
export const ExportOverlay: React.FC<ExportOverlayProps> = ({ status, percent, detail, onClose, onCancel }) => {
    const dialogRef = useRef<HTMLDialogElement>(null);
    const programmaticCloseRef = useRef(false);
    const isError = /\b(error|failed|fault|timeout)\b/i.test(status);
    const isComplete = !isError && /\b(complete|success|exported)\b/i.test(status);
    const state = isError ? "error" : isComplete ? "complete" : "active";
    const clampedPct = typeof percent === "number" && Number.isFinite(percent)
        ? Math.max(0, Math.min(100, Math.round(percent)))
        : null;
    const showProgress = !isError && clampedPct !== null;
    const action = isError && onClose
        ? { label: "CLOSE ENGINE", onClick: onClose }
        : !isError && !isComplete && onCancel
            ? { label: "CANCEL EXPORT", onClick: onCancel }
            : null;

    useEffect(() => {
        const dialog = dialogRef.current;
        if (!dialog) return;
        if (!dialog.open) dialog.showModal();
        return () => {
            if (dialog.open) {
                programmaticCloseRef.current = true;
                dialog.close();
                programmaticCloseRef.current = false;
            }
        };
    }, []);

    return (
        <dialog
            ref={dialogRef}
            aria-label="Export progress"
            className="tpe-export-overlay"
            data-state={state}
            closedby={isError ? "any" : "none"}
            onCancel={(e) => {
                e.preventDefault();
                if (isError && onClose) onClose();
            }}
            onClose={() => {
                if (programmaticCloseRef.current) return;
                if (isError && onClose) onClose();
            }}
        >
            <div className="tpe-export-overlay-inner" tabIndex={-1} autoFocus>
                <TPEVectorLogo scale={1.8} showWordmark={false} decorative={true} />
                <div
                    role={isError ? "alert" : "status"}
                    aria-live={isError ? "assertive" : "polite"}
                    className={isError ? "tpe-export-status" : "tpe-export-status tpe-glow-text"}
                    data-state={state}
                >
                    {status}
                </div>
                {showProgress && (
                    <div className="tpe-export-progress-wrap">
                        <div
                            role="progressbar"
                            aria-label="Export completion"
                            aria-valuemin={0}
                            aria-valuemax={100}
                            aria-valuenow={clampedPct}
                            className="tpe-export-progress-track"
                        >
                            <div
                                className="tpe-export-progress-fill"
                                data-state={state}
                                style={{ transform: `scaleX(${clampedPct / 100})` }}
                            />
                        </div>
                        <div className="tpe-flex-row tpe-tabular-nums tpe-export-progress-meta">
                            <span>{clampedPct}%</span>
                            {detail && <span className="tpe-export-progress-detail">{detail}</span>}
                        </div>
                    </div>
                )}
                {action && (
                    <button type="button" onClick={action.onClick} className="tpe-nav-btn tpe-btn-danger tpe-export-action">
                        {action.label}
                    </button>
                )}
            </div>
        </dialog>
    );
};
