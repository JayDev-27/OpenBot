# Security

## Reporting a vulnerability

Please **don't** open a public issue. Use GitHub's private vulnerability reporting
(Security → Report a vulnerability) on this repository. We aim to reply within a few days.

## How OpenBot protects you

- The server listens on `127.0.0.1` only by default. Sharing on a network (`OPENBOT_HOST=0.0.0.0`) turns sign-in on automatically, and the first admin can only be created from the machine itself.
- Every agent tool has an Allow / Ask / Block rule. Shell commands, API calls, deletions, browser clicks and typing default to **Ask**.
- Passwords, `sudo`, the keychain and destructive disk commands are always blocked; bots refuse to type into password fields.
- On macOS, `run_command` runs inside a Seatbelt sandbox that can only write to the bot's own workspace.
- Passwords are hashed with scrypt; sessions are HttpOnly, SameSite=Strict cookies; failed logins are rate-limited.

OpenBot doesn't terminate TLS. Put HTTPS in front of it before exposing it beyond your network.
