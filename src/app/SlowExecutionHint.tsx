// One-shot note when the worker measured the guest running far below what this host should
// deliver (execution-health.ts). Shown in the host UI, never in the guest picture; the worker
// fires it at most once per session, and it retires itself if left alone.

import React from "react";
import { Button } from "../ui";
import { HostHint } from "./HostHint";
import { perfHintText, type PerfHint } from "./perf-hint-text";

export type { PerfHint };

const AUTO_DISMISS_MS = 30_000;

export interface SlowExecutionHintProps {
    hint: PerfHint;
    statsOverlayOn: boolean;
    onShowStats: () => void;
    onDismiss: () => void;
}

export const SlowExecutionHint: React.FC<SlowExecutionHintProps> = ({ hint, statsOverlayOn, onShowStats, onDismiss }) => {
    const { title, body } = perfHintText(hint);
    return (
        <HostHint tone="warning" title={title} body={body} autoDismissMs={AUTO_DISMISS_MS} onDismiss={onDismiss}>
            {!statsOverlayOn && (
                <Button onClick={() => { onShowStats(); onDismiss(); }}>Show stats overlay</Button>
            )}
            <Button variant="ghost" onClick={onDismiss}>Dismiss</Button>
        </HostHint>
    );
};
