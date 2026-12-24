"use client";

import React, { useEffect, useId, useRef, useState } from "react";
import type { PostMode } from "@/types/news";
import { CarouselIcon, VideoIcon } from "@/components/icons/TPEIcons";
import { TPEVectorLogo, type LogoMotionConfig } from "@/components/templates/TPEVectorLogo";
import { hidePopover } from "./EditorialTools";

export interface CommandHistoryItem {
    id: string;
    label: string;
    timestamp: number;
    index: number;
    isCurrent: boolean;
    isFuture: boolean;
    canRevertIndividual: boolean;
}

export interface CommandHistoryController {
    items: readonly CommandHistoryItem[];
    canUndo: boolean;
    canRedo: boolean;
    onUndo: () => void;
    onRedo: () => void;
    onJumpTo: (index: number) => void;
    onRevertItem: (index: number) => void;
    onOpenHistory?: () => void;
}

export interface CommandProjectController {
    onSave: () => void;
    onLoadFile: (file: File) => Promise<{ ok: boolean; error?: string }>;
}

interface CommandRibbonMenuProps {
    mode: PostMode;
    onModeChange: (mode: PostMode) => void;
    onReset?: () => void | Promise<void>;
    disabled?: boolean;
    history?: CommandHistoryController;
    project?: CommandProjectController;
}

const STUDIO_MODES: readonly { id: PostMode; label: string; title: string }[] = [
    { id: "carousel", label: "CAROUSEL MODE", title: "Switch to Carousel Mode" },
    { id: "video", label: "VIDEO MODE", title: "Switch to Video Mode" },
];

const FX_GLOSSARY_ITEMS: readonly [token: string, label: string, fx: string][] = [
    ['==text==', 'Gold Text', 'gold'],
    ['**text**', 'Bold', 'bold'],
    ['*text*', 'Italic', 'italic'],
    ['~~text~~', 'Green Text', 'green'],
    ['^^text^^', 'Black Label Box', 'black'],
    ['&&text&&', 'White Label Box', 'white'],
];

const formatHistoryTime = (timestamp: number): string => {
    if (!timestamp || timestamp <= 0) return "START";
    const d = new Date(timestamp);
    return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}:${String(d.getSeconds()).padStart(2, "0")}`;
};

/** Brand logo trigger and native top-layer popover menu for studio mode switching, project file save/load, formatting glossary, draft reset, and edit History. */
export const CommandRibbonMenu: React.FC<CommandRibbonMenuProps> = React.memo(({ mode, onModeChange, onReset, disabled = false, history, project }) => {
    const menuId = useId();
    const menuRef = useRef<HTMLDivElement>(null);
    const projectFileInputRef = useRef<HTMLInputElement>(null);
    const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
    const [isOpen, setIsOpen] = useState(false);
    const [confirmReset, setConfirmReset] = useState(false);
    const [activeTab, setActiveTab] = useState<"menu" | "history">("menu");
    const [animationNonce, setAnimationNonce] = useState(0);
    const [isLoadingProject, setIsLoadingProject] = useState(false);

    useEffect(() => {
        if (disabled) hidePopover(menuRef.current);
    }, [disabled]);

    const logoMotionConfig: LogoMotionConfig = { previewNonce: animationNonce };

    const handleReset = () => {
        if (!onReset) return;
        if (!confirmReset) { setConfirmReset(true); return; }
        setConfirmReset(false);
        hidePopover(menuRef.current);
        void Promise.resolve(onReset()).catch((err) => console.error("RESET_DRAFT_ERROR:", err));
    };

    const handleTabKeyDown = (e: React.KeyboardEvent, idx: number) => {
        const tabs: readonly ("menu" | "history")[] = ["menu", "history"];
        let nextIdx = idx;
        if (e.key === "ArrowRight") nextIdx = (idx + 1) % tabs.length;
        else if (e.key === "ArrowLeft") nextIdx = (idx - 1 + tabs.length) % tabs.length;
        else if (e.key === "Home") nextIdx = 0;
        else if (e.key === "End") nextIdx = tabs.length - 1;
        else return;
        e.preventDefault();
        const nextTab = tabs[nextIdx];
        if (!nextTab) return;
        if (nextTab === "history") history?.onOpenHistory?.();
        setActiveTab(nextTab);
        tabRefs.current[nextIdx]?.focus();
    };

    const effectiveOpen = isOpen && !disabled;
    const triggerLabel = effectiveOpen ? "Close mode, history, and draft menu" : "Open mode, history, and draft menu";
    const modeLabel = mode === "carousel" ? "CAROUSEL" : "VIDEO";
    const resolvedTab = history ? activeTab : "menu";
    const editCount = history ? Math.max(0, history.items.length - 1) : 0;

    return (
        <div className="tpe-rel tpe-ribbon-menu">
            {project && (
                <input
                    ref={projectFileInputRef}
                    type="file"
                    accept=".json,.tpe.json,application/json"
                    aria-label="Load saved Video Studio project file"
                    style={{ display: "none" }}
                    onChange={(e) => {
                        const file = e.target.files?.[0];
                        e.target.value = "";
                        if (!file || isLoadingProject) return;
                        setIsLoadingProject(true);
                        void project.onLoadFile(file).finally(() => setIsLoadingProject(false));
                    }}
                />
            )}
            <button
                type="button"
                disabled={disabled}
                popoverTarget={menuId}
                aria-label={triggerLabel}
                aria-expanded={effectiveOpen}
                aria-haspopup={history ? "dialog" : "menu"}
                title={triggerLabel}
                className="tpe-logo-wrapper tpe-ribbon-trigger"
                onClick={() => { if (!disabled) setAnimationNonce((n) => n + 1); }}
            >
                <TPEVectorLogo scale={0.9} showWordmark={false} motionConfig={logoMotionConfig} />
            </button>

            <div
                ref={menuRef}
                id={menuId}
                popover="auto"
                role={history ? "dialog" : "menu"}
                aria-label={history ? "Mode, history, and draft options" : "Mode and draft options"}
                data-anchor-pos="bottom-start"
                data-tab={resolvedTab}
                className="tpe-popover-surface tpe-flex-col tpe-ribbon-menu-tray"
                onToggle={(e) => {
                    const open = e.newState === "open";
                    setIsOpen(open);
                    if (open && activeTab === "history") history?.onOpenHistory?.();
                    if (!open) setConfirmReset(false);
                }}
            >
                {isOpen && (
                    <>
                        {history && (
                            <div role="tablist" aria-label="Studio menu sections" className="tpe-mode-cluster tpe-ribbon-tabs">
                                <button
                                    ref={(el) => { tabRefs.current[0] = el; }}
                                    type="button"
                                    role="tab"
                                    aria-selected={resolvedTab === "menu"}
                                    tabIndex={resolvedTab === "menu" ? 0 : -1}
                                    data-active={resolvedTab === "menu"}
                                    className="tpe-mode-btn tpe-ribbon-tab-btn"
                                    onClick={() => setActiveTab("menu")}
                                    onKeyDown={(e) => handleTabKeyDown(e, 0)}
                                >
                                    MENU
                                </button>
                                <button
                                    ref={(el) => { tabRefs.current[1] = el; }}
                                    type="button"
                                    role="tab"
                                    aria-selected={resolvedTab === "history"}
                                    tabIndex={resolvedTab === "history" ? 0 : -1}
                                    data-active={resolvedTab === "history"}
                                    className="tpe-mode-btn tpe-ribbon-tab-btn tpe-tabular-nums"
                                    onClick={() => {
                                        history.onOpenHistory?.();
                                        setActiveTab("history");
                                    }}
                                    onKeyDown={(e) => handleTabKeyDown(e, 1)}
                                >
                                    HISTORY ({editCount})
                                </button>
                            </div>
                        )}

                        {resolvedTab === "history" && history ? (
                            <div role="tabpanel" aria-label="Edit history" className="tpe-flex-col tpe-history-panel">
                                <div className="tpe-row-between tpe-history-toolbar">
                                    <span className="tpe-kicker" data-tone="accent">EDIT HISTORY</span>
                                    <div className="tpe-flex-row tpe-mode-cluster tpe-transport-history" role="group" aria-label="Step undo or redo">
                                        <button
                                            type="button"
                                            disabled={!history.canUndo}
                                            onClick={history.onUndo}
                                            className="tpe-mode-btn tpe-transport-hist-btn"
                                            title="Step Undo (Ctrl+Z)"
                                            aria-label="Step Undo"
                                        >
                                            ↶
                                        </button>
                                        <button
                                            type="button"
                                            disabled={!history.canRedo}
                                            onClick={history.onRedo}
                                            className="tpe-mode-btn tpe-transport-hist-btn"
                                            title="Step Redo (Ctrl+Shift+Z)"
                                            aria-label="Step Redo"
                                        >
                                            ↷
                                        </button>
                                    </div>
                                </div>

                                {history.items.length <= 1 ? (
                                    <div className="tpe-hint tpe-history-empty" data-italic="true">No edits recorded yet in this session.</div>
                                ) : (
                                    <div className="tpe-flex-col tpe-history-list">
                                        {[...history.items].reverse().map((item) => (
                                            <div
                                                key={item.id}
                                                className="tpe-flex-row tpe-history-row"
                                                data-current={item.isCurrent}
                                                data-future={item.isFuture}
                                            >
                                                <button
                                                    type="button"
                                                    disabled={item.isCurrent}
                                                    onClick={() => history.onJumpTo(item.index)}
                                                    className="tpe-history-jump"
                                                    title={item.isCurrent ? "Current state" : `Restore full timeline state to "${item.label}"`}
                                                >
                                                    <span className="tpe-history-label">{item.label}</span>
                                                    <span className="tpe-history-meta tpe-tabular-nums">
                                                        {item.isCurrent ? <span className="tpe-history-now">NOW</span> : formatHistoryTime(item.timestamp)}
                                                    </span>
                                                </button>
                                                {item.canRevertIndividual && (
                                                    <button
                                                        type="button"
                                                        onClick={() => history.onRevertItem(item.index)}
                                                        className="tpe-mode-btn tpe-history-undo-btn"
                                                        title={`Undo only "${item.label}" while keeping later edits`}
                                                    >
                                                        UNDO
                                                    </button>
                                                )}
                                            </div>
                                        ))}
                                    </div>
                                )}
                            </div>
                        ) : (
                            <>
                                {STUDIO_MODES.map((opt) => {
                                    const active = mode === opt.id;
                                    const stroke = active ? "#000" : "currentColor";
                                    return (
                                        <button
                                            key={opt.id}
                                            type="button"
                                            role={history ? "button" : "menuitemradio"}
                                            aria-checked={history ? undefined : active}
                                            aria-pressed={history ? active : undefined}
                                            data-active={active}
                                            className="tpe-mode-btn tpe-ribbon-menu-option"
                                            title={opt.title}
                                            onClick={() => {
                                                hidePopover(menuRef.current);
                                                if (opt.id !== mode) onModeChange(opt.id);
                                            }}
                                        >
                                            {opt.id === "carousel" ? <CarouselIcon width={12} height={12} stroke={stroke} /> : <VideoIcon width={12} height={12} stroke={stroke} />}
                                            <span>{opt.label}</span>
                                        </button>
                                    );
                                })}

                                <div role="separator" className="tpe-ribbon-sep" />
                                {project && (
                                    <>
                                        <div className="tpe-kicker tpe-glossary-header" data-tone="accent">PROJECT FILE</div>
                                        <button
                                            type="button"
                                            role={history ? "button" : "menuitem"}
                                            className="tpe-mode-btn tpe-ribbon-menu-option"
                                            title="Save lightweight .tpe.json Video project (scenes, keyframes, subtitles, Outro) — Ctrl+S"
                                            onClick={() => {
                                                hidePopover(menuRef.current);
                                                project.onSave();
                                            }}
                                        >
                                            <span>💾 SAVE PROJECT (.TPE.JSON)</span>
                                        </button>
                                        <button
                                            type="button"
                                            role={history ? "button" : "menuitem"}
                                            disabled={isLoadingProject}
                                            className="tpe-mode-btn tpe-ribbon-menu-option"
                                            title="Load a saved lightweight .tpe.json Video project"
                                            onClick={() => {
                                                hidePopover(menuRef.current);
                                                projectFileInputRef.current?.click();
                                            }}
                                        >
                                            <span>{isLoadingProject ? "LOADING PROJECT..." : "📂 LOAD PROJECT (.TPE.JSON)"}</span>
                                        </button>
                                        <div role="separator" className="tpe-ribbon-sep" />
                                    </>
                                )}
                                <div className="tpe-kicker tpe-glossary-header" data-tone="accent">TEXT FORMATTING</div>
                                {FX_GLOSSARY_ITEMS.map(([token, label, fx]) => (
                                    <div key={token} className="tpe-flex-row tpe-glossary-row">
                                        <code className="tpe-glossary-code">{token}</code>
                                        <span className="tpe-glossary-val" data-fx={fx}>{label}</span>
                                    </div>
                                ))}

                                {onReset && (
                                    <>
                                        <div role="separator" className="tpe-ribbon-sep" />
                                        <button
                                            type="button"
                                            role={history ? "button" : "menuitem"}
                                            className="tpe-mode-btn tpe-ribbon-menu-reset"
                                            data-confirm={confirmReset}
                                            onClick={handleReset}
                                            title={confirmReset ? `Click again to confirm resetting ${mode} draft` : `Reset ${mode} draft`}
                                        >
                                            {confirmReset ? `CONFIRM RESET ${modeLabel}?` : `RESET ${modeLabel} DRAFT`}
                                        </button>
                                    </>
                                )}
                            </>
                        )}
                    </>
                )}
            </div>
        </div>
    );
});
CommandRibbonMenu.displayName = "CommandRibbonMenu";
