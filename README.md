# Cadre — Releases

Public release artifacts and the auto-update feed for
[Cadre](https://cadre.cam), the macOS screen recorder your AI agent can edit.

- **Current Cadre preview:** [check the live version](https://cadre.cam/CADRE.version)
- **Download:** [cadre.cam](https://cadre.cam/#download)
- **Verified release facts:** [release notes](https://cadre.cam/release-notes.html)

Download the latest DMG from the Releases tab. Cadre currently supports
Apple Silicon Macs running macOS 13 or newer.

The application source code is maintained separately in a private repository.
The complete MIT-licensed source for Cadre's local Claude plugin and MCP bridge
is public at
[ArthurBrioche/cadre-video-editor-plugin](https://github.com/ArthurBrioche/cadre-video-editor-plugin).

For the product boundary and current machine-readable contract, see the
[Cadre Agent API documentation](https://cadre.cam/agents.html) and
[current release facts](https://cadre.cam/release-notes.html). For the documented
rc.20 compatibility baseline, see the
[version-pinned rc.20 and standalone plugin v1.0.2 handshake and 57-tool discovery
record](https://cadre.cam/agent-api-rc20-plugin-v1-0-2-evidence.html). It records
initialization, ordered tool discovery, and one benign app-state read; the page
explicitly excludes other tool execution, editing, caption generation, export,
and model-quality claims. Cadre also
publishes a [reproducible Agent API handshake and 54-tool discovery
record](https://cadre.cam/agent-api-evidence.html) with sanitized raw data,
the dated collector, and explicit limitations.
