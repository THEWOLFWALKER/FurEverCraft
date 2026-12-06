# Workspace Note Implementation Plan

> Use executing-plans; no commit.

**Goal:** Deliver a formal, ephemeral, scope-bound offline note consultation.
**Architecture:** `serve` owns opt-in stdin; formal auth → ControlService → private ToolRouter capability → fresh ProviderSession using a fixed local selector. No durable receipt/event for consultation.
**Stack:** TypeScript, Commander, Fastify, existing SQLite store, ProviderSession, Vitest.
**Spec:** [design](../specs/2026-12-06-workspace-note-design.md).

- [ ] RED: Spawn built CLI with the existing paired simulated loopback fixture. Consult via formal attach and HTTP; require operator text-dependent distinct finite choices, strict intake/scope/auth, no persistence, no activity sinks.
- [ ] GREEN: Implement stdin admission, reserved ephemeral command IDs capped at 128 with no eviction, per-flight cancellation, dual scope/epoch/lifecycle fences, private strict tool schema/handler and deterministic selection. Identical rule lines are idempotent; contradicting rules yield unspecified.
- [ ] Exercise cancellation/retirement after tool and before selection via real router instrumentation, authentication, malformed input, collisions, normal-session isolation and restart. Run Node22 focused and full offline; document and obtain Sol review.
