# model-live-sync

[Telegram channel](https://t.me/ArchTeamAI) · [X (Twitter)](https://x.com/askid_mobile)

OpenClaw plugin that syncs model catalogs from live provider APIs and enriches them with metadata from [models.dev](https://models.dev).

## Why this exists

OpenClaw model catalogs can drift for two reasons:

- providers add/remove/rename models faster than local config gets updated;
- technical metadata like context window, max output, modalities, and reasoning support is often incomplete or stale.

This plugin fixes that by combining:

1. **live provider discovery** for model IDs where practical;
2. **models.dev** for technical metadata;
3. **existing local config/catalog values** as a safe fallback.

## Current MVP status

Works today for:

- `openai`
- `openrouter`
- `github-copilot`
- `openai-codex` (fallback/enrichment mode; no direct live list yet)

### Merge strategy

Priority for model IDs:

1. live provider results
2. model refs already present in OpenClaw config
3. model IDs already present in local agent catalogs

Priority for fields:

1. live provider metadata when available
2. `models.dev`
3. existing local values

## What it updates

- `~/.openclaw/openclaw.json` → `models.providers`
- `~/.openclaw/agents/<agentId>/agent/models.json`

Provider auth/baseUrl/api fields are preserved.

## Commands

```bash
openclaw model-sync sync
openclaw model-sync sync --dry-run
openclaw model-sync sync --provider openai,openrouter
```

## Plugin config

Example:

```json5
{
  plugins: {
    allow: ["model-live-sync"],
    entries: {
      "model-live-sync": {
        enabled: true,
        config: {
          syncOnStart: true,
          intervalMinutes: 360,
          providers: [
            "openai",
            "openrouter",
            "github-copilot",
            "openai-codex"
          ]
        }
      }
    }
  }
}
```

## Install for development

From a local checkout:

```bash
openclaw plugins install -l ./plugins/model-live-sync
openclaw gateway restart
```

Or copy/install the folder normally:

```bash
openclaw plugins install ./plugins/model-live-sync
openclaw gateway restart
```

## Repository structure

```text
plugins/model-live-sync/
├── index.ts
├── openclaw.plugin.json
├── package.json
└── README.md
```

## Known limitations

- `openai-codex` does not yet have a practical direct live model discovery path in this plugin.
- Some providers expose only IDs, not full technical metadata.
- OpenClaw schema is stricter than some upstream metadata sources, so unsupported fields/modalities are intentionally filtered.
- If a provider credential is invalid, the plugin falls back to local refs instead of hard-failing the whole sync.

## Security note

This plugin reads provider credentials from the active OpenClaw configuration/auth stores in order to call provider model list endpoints. That is expected behavior, but it can trigger static warnings like “env access + network send”.

The plugin only uses those credentials for the provider’s own `/models`-style discovery endpoints.

## Suggested next improvements

- better provider-specific credential resolution (especially OpenAI env vs config precedence)
- tests for normalization/merge behavior
- optional export command for generated catalog snapshots
- upstream PR once the surface is polished

## License

MIT
