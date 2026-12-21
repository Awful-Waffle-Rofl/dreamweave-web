# services/ws-tcp-bridge/ rules

Loaded when you Read a file under this folder.

- **The relay (dreamweave-web#4) fails closed when SPP is on:** it refuses to start if any of `BRIDGE_MCP`, `BRIDGE_MCP_DEV_TOKENS`, `BRIDGE_MCP_ACCOUNTS`, `BRIDGE_AUTOMATION_ACCOUNTS`, `BRIDGE_PREVIEW_ACCOUNTS`, `BRIDGE_HANDOVER_SECRET`, `BRIDGE_MCP_SECRET` or `BRIDGE_EGRESS_SERVERS` is non-empty, if `BRIDGE_ROUTINES_DIR` is not exactly `none`, or if the trusted-proxy pair is missing. With SPP off it does not check; keep the DreamWeave env template's (`dreamweave.env.template`) `BRIDGE_SPP=1`. A new secret or automation env var must join the fail-closed list.
