// Why the network came up, in the player's words. The worker names the call; the page
// must not guess from it more than the call says.
export interface NetworkReason { api?: string; operation?: string; target?: string; need?: string }

/** First sentence of the permission dialog. */
export function networkReasonText({ api, operation, target, need }: NetworkReason): string {
  if (api === "winsock") {
    if (operation === "listen") return "This game waits for other players to connect.";
    if (need === "anyone") return "This game is looking for other players on the local network.";
    return target ? `This game wants to connect to ${target}.` : "This game wants to connect to another computer.";
  }
  if (operation === "EnumSessions" || operation === "EnumHosts") return "This game is looking for network games.";
  if (operation === "Host") return "This game wants to host a network game.";
  if (operation === "Connect") return "This game wants to join a network game.";
  if (operation === "Open") return "This game wants to host or join a network game.";
  return "This game wants to play over the network.";
}
