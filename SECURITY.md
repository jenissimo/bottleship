# Security Policy

## Reporting a vulnerability

Please report security issues **privately** — do not open a public issue for anything
exploitable. Use GitHub's [private vulnerability reporting](https://docs.github.com/code-security/security-advisories/guidance-on-reporting-and-writing-information-about-vulnerabilities/privately-reporting-a-security-vulnerability)
("Report a vulnerability" under the repository's **Security** tab), or email
**jenissimo+bottleship@gmail.com**.

Please include a description, affected version/commit, and a minimal reproduction if you have
one. We'll acknowledge and work with you on a fix and coordinated disclosure.

## Threat model

BottleShip executes **untrusted x86 guest code** (the games you load) entirely inside the
browser. The relevant boundaries:

- **The browser sandbox is the outer boundary.** Guest code is translated to WebAssembly and
  runs in a Web Worker; it has no direct access to the host machine, filesystem, or network beyond what
  the page itself is granted.
- **WebAssembly limits what guest code can touch.** Translated code reaches only the emulator's
  own WebAssembly memory. The default Fast mode does not enforce page permissions inside that
  memory, so a faulty game can corrupt its own emulated process. Protected mode enforces them.
- **Persistence** is scoped per game to an OPFS container; a game cannot read another game's
  save data or escape its overlay.

Security-relevant bugs we care about include: a guest escaping the emulator's
WebAssembly memory or reaching browser APIs that the emulator does not offer it, one game reading or writing another's container, or the
COOP/COEP isolation being weakened such that SharedArrayBuffer-backed state leaks
cross-origin.

Because games are inherently untrusted binaries, **only load software you trust or own.**
BottleShip does not, and cannot, vet the behavior of arbitrary executables you supply.

## Supported versions

BottleShip is pre-1.0 and moves fast; security fixes land on the default branch. There are no
long-term support branches yet.
