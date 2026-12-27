"use client";

import React, { useEffect, useRef, useState } from "react";
import type { PostMode } from "@/types/carousel";
import { CarouselIcon, VideoIcon } from "@/components/icons/TPEIcons";
import { TPEVectorLogo, type LogoMotionConfig } from "@/components/templates/TPEVectorLogo";
import { useNativePopover } from "./EditorialTools";

export interface CommandProjectController {
    onSave: () => void;
    onLoadFile: (file: File) => Promise<{ ok: boolean; error?: string }>;
}

interface CommandRibbonMenuProps {
    mode: PostMode;
    onModeChange: (mode: PostMode) => void;
    onReset?: () => void | Promise<void>;
    disabled?: boolean;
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

/** Brand logo trigger and native top-layer popover menu for studio mode switching, project file save/load, formatting glossary, and draft reset. */
export const CommandRibbonMenu: React.FC<CommandRibbonMenuProps> = ({ mode, onModeChange, onReset, disabled = false, project }) => {
    const projectFileInputRef = useRef<HTMLInputElement>(null);
    const [confirmReset, setConfirmReset] = useState(false);
    const [animationNonce, setAnimationNonce] = useState(0);
    const [isLoadingProject, setIsLoadingProject] = useState(false);
    const pop = useNativePopover((open) => {
        if (!open) setConfirmReset(false);
    });
    const isOpen = pop.open;

    const { hide: hidePop } = pop;
    useEffect(() => {
        if (disabled) hidePop();
    }, [disabled, hidePop]);

    const logoMotionConfig: LogoMotionConfig = { previewNonce: animationNonce };

    const handleReset = () => {
        if (!onReset) return;
        if (!confirmReset) { setConfirmReset(true); return; }
        setConfirmReset(false);
        pop.hide();
        void Promise.resolve(onReset()).catch((err) => console.error("RESET_DRAFT_ERROR:", err));
    };

    const effectiveOpen = isOpen && !disabled;
    const triggerLabel = effectiveOpen ? "Close mode and draft menu" : "Open mode and draft menu";
    const modeLabel = mode === "carousel" ? "CAROUSEL" : "VIDEO";

    return (
        <div className="tpe-rel tpe-ribbon-menu">
            {project && (
                <input
                    ref={projectFileInputRef}
                    type="file"
                    accept=".json,.tpe.json,application/json"
                    aria-label="Load saved Video Studio project file"
                    hidden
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
                popoverTarget={pop.popoverId}
                aria-label={triggerLabel}
                aria-expanded={effectiveOpen}
                aria-haspopup="menu"
                title={triggerLabel}
                style={pop.triggerStyle}
                className="tpe-logo-wrapper"
                onClick={() => { if (!disabled) setAnimationNonce((n) => n + 1); }}
            >
                <TPEVectorLogo scale={0.9} showWordmark={false} motionConfig={logoMotionConfig} />
            </button>

            <div
                id={pop.popoverId}
                popover="auto"
                role="dialog"
                aria-label="Mode and draft options"
                data-anchor-pos="bottom-start"
                style={pop.popoverStyle}
                className="tpe-popover-surface tpe-flex-col tpe-ribbon-menu-tray"
                onToggle={pop.onToggle}
            >
                {isOpen && (
                    <>
                        {STUDIO_MODES.map((opt) => {
                            const active = mode === opt.id;
                            const stroke = active ? "#000" : "currentColor";
                            return (
                                <button
                                    key={opt.id}
                                    type="button"
                                    aria-pressed={active}
                                    data-active={active}
                                    className="tpe-mode-btn tpe-ribbon-menu-option"
                                    title={opt.title}
                                    onClick={() => {
                                        pop.hide();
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
                                    className="tpe-mode-btn tpe-ribbon-menu-option"
                                    title="Save lightweight .tpe.json Video project (scenes, keyframes, subtitles, Outro) — Ctrl+S"
                                    onClick={() => {
                                        pop.hide();
                                        project.onSave();
                                    }}
                                >
                                    <span>💾 SAVE PROJECT (.TPE.JSON)</span>
                                </button>
                                <button
                                    type="button"
                                    disabled={isLoadingProject}
                                    className="tpe-mode-btn tpe-ribbon-menu-option"
                                    title="Load a saved lightweight .tpe.json Video project"
                                    onClick={() => {
                                        pop.hide();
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
            </div>
        </div>
    );
};
