"use client";

import React from "react";
import type { TimelineScene, VideoDraft } from "@/types/news";
import { getOutroCheckItems, getSceneCheckItems, type SceneCheckItem } from "../utils/checklistSelectors";
import { ChecklistRow } from "./ChecklistRow";
import { FadePresetControl } from "./FadePresetControl";

export { FadePresetControl, getOutroCheckItems, getSceneCheckItems };

const ChecklistBody: React.FC<{ title: string; checks: SceneCheckItem[] }> = ({ title, checks }) => (
    <>
        <div className="tpe-scene-checklist-title tpe-tabular-nums">
            {title} ({checks.filter((c) => c.ok).length}/{checks.length})
        </div>
        {checks.map((c) => (
            <ChecklistRow key={c.id} compact label={c.label} passed={c.ok} fixLabel={c.fixLabel} onFix={c.fix} onToggle={c.toggle} />
        ))}
    </>
);

/** Editorial payoff & Tag Bar OCR S-SEO checklist popover for the Outro card. */
export const OutroChecklistPopover: React.FC<{
    draft: VideoDraft;
    onUpdateOutro?: (patch: Partial<Pick<VideoDraft, "outroFiledUnder" | "outroCta">>) => void;
}> = ({ draft, onUpdateOutro }) => (
    <ChecklistBody title="OUTRO EDITORIAL & OCR CHECKLIST" checks={getOutroCheckItems(draft, { onUpdateOutro })} />
);

interface SceneChecklistPopoverProps {
    sceneMode: 'hook' | 'rehook' | 'setup';
    scene: TimelineScene;
    draft: VideoDraft;
    sceneBounds?: { start: number; end: number };
    onUpdateScene: (patch: Partial<TimelineScene>) => void;
}

/** Card-specific social retention checklist popover for 01. The Hook, 02. Re-Hook, and 03. The Story. */
export const SceneChecklistPopover: React.FC<SceneChecklistPopoverProps> = ({
    sceneMode, scene, draft, sceneBounds, onUpdateScene,
}) => {
    const checks = getSceneCheckItems(sceneMode, scene, draft, { sceneBounds, onUpdateScene });
    const title = sceneMode === 'hook'
        ? '01. THE HOOK RETENTION CHECKLIST'
        : sceneMode === 'rehook'
            ? '02. RE-HOOK RETENTION CHECKLIST'
            : '03. THE STORY RETENTION CHECKLIST';

    return <ChecklistBody title={title} checks={checks} />;
};
