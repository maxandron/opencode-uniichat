# 0074: The Desktop frontend is a Psychoscript plugin

OpenCode 2.6 replaced Desktop's plugin API. The Solid/Vite SDK (`@opencode/plugin/gui`) that [0063](0063-desktop-frontend.md) built on is gone. Desktop now loads a plugin folder described by a `plugin.toml`, written against the "Psychoscript" contract (`@opencode/plugin/gui-experimental/*`). The package's `./gui-experimental` export points at that manifest.

The frontend is rewritten as `gui/init.tsx` (contract 1.23, capability `server-rpc`). Desktop compiles it itself, so nothing is built or shipped prebuilt. It keeps 0063's design: memory and the RPC contract stay on the server, and the panel only presents them. It offers the same features: a panel with the status, stats, update and repair notices, the live view and zooming, plus a header indicator, a palette command (`/unii`) and a session-panel menu entry.

- Each call goes through `Server.RpcAsync("uniichat", ...)` to the session's own server and directory. State is kept per server and session.
- One poller per session runs requests one at a time: every 2 s while its panel shows, every 5 s while only its header indicator shows. It stops 12 s after neither has been drawn.
- `src/gui.test.ts` runs the plugin against a stand-in host. It has not been run in a real Desktop. That host is not available here, and how `RpcAsync` wraps the input and the reply is inferred from the contract and the server's wire format.

This needs OpenCode 2.6. The server plugin needs 2.5 or later in any case, because it sends `native` part metadata.
