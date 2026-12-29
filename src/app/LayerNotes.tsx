// What the player should know about the content layers of the game that has just started: a mod or a
// language that was made for other files, and files of the game that were put aside.

import React from "react";
import { Button } from "../ui";
import { HostHint } from "./HostHint";

const AUTO_DISMISS_MS = 30_000;

export const LayerNotes: React.FC<{ notes: string[]; onDismiss: () => void }> = ({ notes, onDismiss }) => (
    <HostHint tone="warning" title="Mods and languages of this game" body={notes.join(" ")} autoDismissMs={AUTO_DISMISS_MS} onDismiss={onDismiss}>
        <Button variant="ghost" onClick={onDismiss}>Dismiss</Button>
    </HostHint>
);
