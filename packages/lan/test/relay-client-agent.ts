import { Agent } from "node:http";

/**
 * Keep-alive agent for a test's relay client, so polling reuses connections as a browser does.
 * Without one, Node's XHR shim opens a fresh loopback connection per polling request, and on a
 * loaded host one refused connect fails that request and engine.io drops the relay session.
 * Idle pooled sockets hold neither the process nor a server's close(), so a file may share one.
 */
export function relayClientAgent(): Agent {
    return new Agent({ keepAlive: true });
}
