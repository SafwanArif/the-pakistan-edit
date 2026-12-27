"use client";

import React from "react";

interface ChecklistRowProps {
    label: string;
    detail?: string;
    passed: boolean;
    tone?: "red" | "yellow" | "orange" | "green";
    fixLabel?: string;
    onFix?: () => void;
    onToggle?: () => void;
    compact?: boolean;
}

/** Shared pass/fail row for both Master Video Standards and per-card Retention Checklists. */
export const ChecklistRow: React.FC<ChecklistRowProps> = ({
    label, detail, passed, tone, fixLabel, onFix, onToggle, compact = false,
}) => compact ? (
    <div className="tpe-flex-row tpe-scene-checklist-row" data-ok={passed}>
        {onToggle ? (
            <button
                type="button"
                role="checkbox"
                aria-checked={passed}
                onClick={onToggle}
                className="tpe-scene-checklist-toggle"
                style={{ background: "none", border: 0, color: "inherit", font: "inherit", padding: 0, textAlign: "start", cursor: "pointer" }}
            >
                {passed ? "✓" : "○"} {label}
            </button>
        ) : (
            <span>{passed ? "✓" : "○"} {label}</span>
        )}
        {!passed && onFix && fixLabel && (
            <button type="button" onClick={onFix} className="tpe-asset-btn tpe-scene-checklist-fix">
                {fixLabel}
            </button>
        )}
    </div>
) : (
    <div className="tpe-flex-row tpe-checklist-row" data-tone={tone ?? (passed ? "green" : "orange")}>
        <div className="tpe-flex-col tpe-checklist-copy">
            <span className="tpe-checklist-label">
                {passed ? "✓" : "•"} {label}
            </span>
            {detail && <span className="tpe-checklist-detail">{detail}</span>}
        </div>
        {!passed && onFix && fixLabel && (
            <button type="button" onClick={onFix} className="tpe-mode-btn tpe-checklist-fix">
                {fixLabel}
            </button>
        )}
    </div>
);
