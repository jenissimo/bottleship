// Shown once when a game looks for others on the LAN or waits for them (network-consent.ts):
// the game goes on without them, so nothing asks; the player may want a room, though.

import React from "react";
import { Button } from "../ui";
import { HostHint } from "./HostHint";

const AUTO_DISMISS_MS = 20_000;

export interface NetworkHintProps {
    /** "Don't show again" is per game; without a game key there is nothing to keep it for. */
    canSilence: boolean;
    onChooseRoom: () => void;
    onSilence: () => void;
    onDismiss: () => void;
}

export const NetworkHint: React.FC<NetworkHintProps> = ({ canSilence, onChooseRoom, onSilence, onDismiss }) => (
    <HostHint tone="info" autoDismissMs={AUTO_DISMISS_MS} onDismiss={onDismiss}
        title="Play this game with friends?"
        body="It can find other players on a local network. Create or join a room to meet them; the network button in the top bar does that at any time.">
        <Button variant="ghost" onClick={canSilence ? onSilence : onDismiss}>{canSilence ? "Don't show again" : "Dismiss"}</Button>
        <Button onClick={onChooseRoom}>Choose a room</Button>
    </HostHint>
);
