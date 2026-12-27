"use client";

import React from "react";

export interface SegmentedOption<T extends string | number> {
    value: T;
    label: React.ReactNode;
    title?: string;
    disabled?: boolean;
    ariaLabel?: string;
}

interface SegmentedControlProps<T extends string | number> {
    ariaLabel: string;
    value: T;
    options: readonly SegmentedOption<T>[];
    onChange: (value: T) => void;
    className?: string;
    buttonClassName?: string;
    disabled?: boolean;
    disabledTitle?: string;
    dataLocked?: boolean;
    title?: string;
    style?: React.CSSProperties;
}

/** Accessible segmented toggle cluster using native `aria-pressed` & `data-active` tokens (zero `@/types/news` imports). */
export function SegmentedControl<T extends string | number>({
    ariaLabel,
    value,
    options,
    onChange,
    className = "tpe-mode-cluster",
    buttonClassName = "tpe-mode-btn",
    disabled = false,
    disabledTitle,
    dataLocked,
    title,
    style,
}: SegmentedControlProps<T>) {
    return (
        <div
            className={className}
            role="group"
            aria-label={ariaLabel}
            data-disabled={disabled || undefined}
            data-locked={dataLocked || undefined}
            title={title}
            style={style}
        >
            {options.map((opt) => {
                const active = opt.value === value;
                const btnDisabled = disabled || Boolean(opt.disabled);
                return (
                    <button
                        key={String(opt.value)}
                        type="button"
                        disabled={btnDisabled}
                        aria-pressed={active}
                        aria-label={opt.ariaLabel}
                        onClick={() => { if (!btnDisabled && !active) onChange(opt.value); }}
                        className={buttonClassName}
                        data-active={active}
                        title={btnDisabled && disabledTitle ? disabledTitle : opt.title}
                    >
                        {opt.label}
                    </button>
                );
            })}
        </div>
    );
}

interface HistoryStepButtonsProps {
    canUndo?: boolean;
    canRedo?: boolean;
    onUndo?: () => void;
    onRedo?: () => void;
    ariaLabel?: string;
    className?: string;
    buttonClassName?: string;
}

/** Shared compact Undo / Redo (`↶` / `↷`) cluster reused in CommandRibbonMenu & StudioVideoMonitor. */
export const HistoryStepButtons: React.FC<HistoryStepButtonsProps> = ({
    canUndo = false,
    canRedo = false,
    onUndo,
    onRedo,
    ariaLabel = "Undo and redo",
    className = "tpe-flex-row tpe-mode-cluster tpe-transport-history",
    buttonClassName = "tpe-mode-btn tpe-transport-hist-btn",
}) => (
    <div className={className} role="group" aria-label={ariaLabel}>
        <button
            type="button"
            aria-label="Undo edit"
            aria-keyshortcuts="Control+Z"
            disabled={!canUndo}
            onClick={onUndo}
            className={buttonClassName}
            title="Undo (Ctrl+Z)"
        >
            ↶
        </button>
        <button
            type="button"
            aria-label="Redo edit"
            aria-keyshortcuts="Control+Shift+Z"
            disabled={!canRedo}
            onClick={onRedo}
            className={buttonClassName}
            title="Redo (Ctrl+Shift+Z)"
        >
            ↷
        </button>
    </div>
);
