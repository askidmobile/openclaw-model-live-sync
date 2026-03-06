# Draft message for OpenClaw developers

## Title

Model Live Sync plugin: hybrid provider API + models.dev catalog sync for OpenClaw

## Short version

Hi! I built a small OpenClaw plugin that syncs model catalogs from live provider endpoints and enriches them with metadata from `models.dev`.

Repo:
- https://github.com/askidmobile/openclaw-model-live-sync

The main goal is to reduce model catalog drift without waiting for manual core updates every time providers add/remove/rename models.

## Problem

In practice, model metadata drifts in two ways:

1. provider-side model IDs change faster than local OpenClaw config/catalogs;
2. technical metadata like context window, max output, modalities, and reasoning/tool support gets stale or incomplete.

This can lead to confusing UX, for example:
- model missing from picker while actually available;
- wrong or stale context window in UI;
- model refs existing in config but not in the resolved local catalog.

## What the plugin does

It combines three sources:

1. **live provider discovery** where practical;
2. **models.dev** for technical metadata;
3. **existing local config/catalog values** as fallback.

Current MVP support:
- `openai`
- `openrouter`
- `github-copilot`
- `openai-codex` (fallback/enrichment mode only for now)

Write targets:
- `~/.openclaw/openclaw.json` → `models.providers`
- `~/.openclaw/agents/<agentId>/agent/models.json`

## Why this might be useful upstream

Even if this exact plugin is not merged as-is, the approach seems useful for core OpenClaw:

- live IDs from provider API
- metadata from `models.dev`
- strict normalization into OpenClaw schema
- preserve local provider/auth config
- safe fallback when live discovery is unavailable

That gives a much better result than either:
- static catalogs only, or
- provider API only.

## Lessons from building it

A few practical issues showed up immediately:

- upstream metadata often contains fields OpenClaw config should not persist directly;
- modalities sometimes include values OpenClaw currently does not accept (`file`, etc.);
- cost objects may contain fields that need filtering to match current schema;
- different providers expose very different amounts of metadata.

So the important bit is not just fetching data, but **schema-aware normalization**.

## What still needs work

Before this would be upstream-ready in a serious way, I think it still needs:

- tests for normalization/merge behavior;
- better credential precedence handling (especially OpenAI env/config);
- more providers;
- cleaner install/publish story;
- possibly a first-class core hook/command for “refresh model catalog”.

## Suggestion

If this direction is interesting, I think there are 3 possible next steps:

1. keep it as an external plugin;
2. expose a better official plugin surface for catalog refresh;
3. bring the hybrid sync idea into OpenClaw core.

If useful, I can also help extract a smaller upstreamable subset of the logic.
