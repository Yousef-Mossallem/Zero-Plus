# Zero Plus — Policy Configuration Reference

> **Audit status:** Complete.
> **Last completed section:** 13. Source Traceability.
> **Remaining sections:** None.
> **Next action:** None. Document is complete and verified against the permitted sources.

---

## 1. Purpose and Scope

This document is the authoritative reference for the Zero Plus **Policy** model: every field it contains, the exact values it accepts, the defaults it uses, the validation rules the Backend enforces, and evidence-based configuration recommendations.

### 1.1 What this document covers

- Every field of the `Policy` model in `backend/prisma/schema.prisma`.
- Every field the Backend policies module actually reads, validates, writes, or serializes.
- The exact validation rules, cross-field rules, error codes, and HTTP behavior implemented by the policies module.
- The exact payload the Backend delivers to the Gateway.
- Recommendations and configuration profiles, clearly separated from implemented defaults.

### 1.2 Source boundaries used

This document was produced from **only** these sources:

| Source                                             | What it provided                                                                                                                                                                                                                                                      |
| -------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `backend/prisma/schema.prisma`                     | `Policy` model, `Organization` model (Policy relation), `Server` model (fields consumed by policy resolution), `Notification` model (audit record written by the policies service), and the enums `ServerMode`, `ServerSetupMode`, `ServerStatus`, `NotificationType` |
| `backend/src/modules/policies/policies.schema.ts`  | Editable field list, application defaults, per-field Zod validation, cross-field rules, route input schemas, Gateway payload types                                                                                                                                    |
| `backend/src/modules/policies/policies.service.ts` | Lazy creation, update/reset logic, diffing, transactions, audit notification, Gateway resolution and `effectiveMaxServerRps` fallback chain                                                                                                                           |
| `backend/src/modules/policies/policies.routes.ts`  | Endpoints, authorization, validation error shape, error mapping, cache headers                                                                                                                                                                                        |

### 1.3 What this document deliberately does NOT establish

**No Gateway, Frontend, AI Service, or Agent file was inspected for this document.**

Therefore:

- The **runtime enforcement effect** of any policy field at request time is **not established by this document**. The policies module establishes _storage, validation, and delivery to the Gateway_. It does not establish what the Gateway does with each value.
- Where a field's practical meaning is implied by its name and validation, this document says so explicitly and labels it as unverified runtime behavior.
- Security behavior such as "this threshold blocks traffic" is documented in `concepts.md`, which is derived from the Gateway implementation.

### 1.4 Confidence labels used throughout

| Label                  | Meaning                                                                              |
| ---------------------- | ------------------------------------------------------------------------------------ |
| **Verified**           | Directly established by the inspected Prisma schema or policies-module source        |
| **Partially Verified** | Some parts established; other parts remain unclear                                   |
| **Conditional**        | Applies only under a verified condition                                              |
| **Recommendation**     | A proposed configuration or explanation — **not** an existing implementation default |
| **Unverified**         | Cannot be established within the permitted inspection scope                          |
| **Not Implemented**    | The inspected source establishes the feature is not implemented in that path         |

---

## 2. Policy Model Overview

### 2.1 Cardinality and ownership

- One `Policy` row exists per `Organization`. **Verified.**
  - `Policy.organizationId` is `String @unique`, and `Organization.policy` is `Policy?` (an optional one-to-one relation). (`schema.prisma`, `model Policy` / `model Organization`)
- The relation is `onDelete: Cascade`: deleting an organization deletes its policy. **Verified.**

### 2.2 Lazy creation

A policy row is **not** required to exist. The service creates it on first access. **Verified.**

`PoliciesService.ensurePolicy()` (`policies.service.ts`):

1. `db.policy.findUnique({ where: { organizationId } })` — returns immediately if a row exists.
2. Otherwise `db.policy.createMany({ data: [{ organizationId }], skipDuplicates: true })`.
3. Then `db.policy.findUniqueOrThrow({ where: { organizationId } })`.

Consequences, all **Verified**:

- The initial values of a newly created policy come **from the Prisma `@default` attributes in the database**, not from the `POLICY_DEFAULTS` constant. The source comment states this explicitly: _"إنشاء Policy جديدة بيعتمد على @default في قاعدة البيانات مباشرة"_.
- `createMany + skipDuplicates` is used instead of `create` + catch so that a race between two concurrent creations does not abort a Postgres transaction.
- If the `organizationId` does not exist, Prisma raises `P2003` and the service converts it to `404 ORGANIZATION_NOT_FOUND`.

### 2.3 Field groups

The Policy model contains **no enum fields and no JSON fields**. Every field is a scalar (`Int`, `Boolean`, `Float`, `String`, `DateTime`), a scalar array (`String[]`), or a relation. **Verified.**

| Group                     | Fields                                                                                                                                                                  | Count  |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| Identity                  | `id`, `organizationId`, `organization`                                                                                                                                  | 3      |
| Risk-score thresholds     | `allowMaxScore`, `rateLimitMaxScore`, `challengeMaxScore`                                                                                                               | 3      |
| JS challenge / pass token | `enableJsChallenge`, `challengeAllVisitors`, `passTokenTtlMinutes`                                                                                                      | 3      |
| Soft rate limit           | `rateLimitRequests`, `rateLimitWindowSec`                                                                                                                               | 2      |
| Hard limit / capacity     | `maxRequestsPerIp`, `maxRequestsWindowSec`, `banOnMaxRequests`, `maxServerRps`, `capacityWarnPercent`                                                                   | 5      |
| Automatic banning         | `autoBanAfterFails`, `temporaryBanMinutes`, `advancedBanMinutes`, `permanentBanScore`                                                                                   | 4      |
| Feature flags             | `enableAiAnomaly`, `enableSurgeDetection`                                                                                                                               | 2      |
| Behavior tracking         | `enableBehaviorTracking`, `behaviorRetentionDays`, `behaviorSampleRate`, `behaviorExcludedPaths`, `behaviorCollectMouse`, `behaviorRequireConsent`, `behaviorUseBeacon` | 7      |
| AI assistant              | `assistantEnabled`, `assistantDailyMessageLimit`                                                                                                                        | 2      |
| Timestamps                | `createdAt`, `updatedAt`                                                                                                                                                | 2      |
| **Total**                 |                                                                                                                                                                         | **33** |

### 2.4 Editable vs non-editable

Only **24** of these fields are editable through the policies module. The editable set is the exported constant `POLICY_EDITABLE_FIELDS` (`policies.schema.ts`). **Verified.**

The following Policy fields are **not** editable through this module and are **not** included in the Gateway payload:

| Field                                            | Why it matters                                                                                                                                                                                                     |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `advancedBanMinutes`                             | Exists in the database with a default, but is absent from `POLICY_EDITABLE_FIELDS`, absent from `POLICY_DEFAULTS`, absent from `toPolicyValues()`, and therefore absent from `GatewayPolicyPayload`. **Verified.** |
| `enableSurgeDetection`                           | Same as above. **Verified.**                                                                                                                                                                                       |
| `assistantEnabled`                               | Same as above. **Verified.**                                                                                                                                                                                       |
| `assistantDailyMessageLimit`                     | Same as above. **Verified.**                                                                                                                                                                                       |
| `id`, `organizationId`, `createdAt`, `updatedAt` | Identity/relation/timestamps; not configuration.                                                                                                                                                                   |

A request that tries to PATCH any of the four configuration fields above is **rejected**, not silently ignored, because `updatePolicySchema` is `.strict()`. See Section 10.

---

## 3. Complete Policy Field Reference

### 3.1 Quick reference table

All ranges below are the exact Zod constraints in `policies.schema.ts`. "DB default" is the Prisma `@default`. **Verified.**

| Field                        | Type         | Nullable | DB default             | Accepted values                                                             | Editable | Sent to Gateway               |
| ---------------------------- | ------------ | -------- | ---------------------- | --------------------------------------------------------------------------- | -------- | ----------------------------- |
| `allowMaxScore`              | `Int`        | No       | `30`                   | integer `0`–`99`                                                            | Yes      | Yes                           |
| `rateLimitMaxScore`          | `Int`        | No       | `60`                   | integer `0`–`99`                                                            | Yes      | Yes                           |
| `challengeMaxScore`          | `Int`        | No       | `80`                   | integer `0`–`99`                                                            | Yes      | Yes                           |
| `enableJsChallenge`          | `Boolean`    | No       | `true`                 | `true` / `false`                                                            | Yes      | Yes                           |
| `challengeAllVisitors`       | `Boolean`    | No       | `true`                 | `true` / `false`                                                            | Yes      | Yes                           |
| `passTokenTtlMinutes`        | `Int`        | No       | `60`                   | integer `1`–`1440`                                                          | Yes      | Yes                           |
| `rateLimitRequests`          | `Int`        | No       | `30`                   | integer `1`–`100000`                                                        | Yes      | Yes                           |
| `rateLimitWindowSec`         | `Int`        | No       | `60`                   | integer `1`–`3600`                                                          | Yes      | Yes                           |
| `maxRequestsPerIp`           | `Int`        | No       | `300`                  | integer `1`–`1000000`                                                       | Yes      | Yes                           |
| `maxRequestsWindowSec`       | `Int`        | No       | `60`                   | integer `1`–`3600`                                                          | Yes      | Yes                           |
| `banOnMaxRequests`           | `Boolean`    | No       | `true`                 | `true` / `false`                                                            | Yes      | Yes                           |
| `maxServerRps`               | `Int?`       | **Yes**  | none (implicit `null`) | integer `1`–`1000000`, or `null`                                            | Yes      | Yes                           |
| `capacityWarnPercent`        | `Int`        | No       | `80`                   | integer `1`–`100`                                                           | Yes      | Yes                           |
| `autoBanAfterFails`          | `Int`        | No       | `2`                    | integer `1`–`20`                                                            | Yes      | Yes                           |
| `temporaryBanMinutes`        | `Int`        | No       | `120`                  | integer `1`–`10080`                                                         | Yes      | Yes                           |
| `permanentBanScore`          | `Int`        | No       | `9`                    | integer `1`–`10`                                                            | Yes      | Yes                           |
| `enableAiAnomaly`            | `Boolean`    | No       | `true`                 | `true` / `false`                                                            | Yes      | Yes                           |
| `enableBehaviorTracking`     | `Boolean`    | No       | `false`                | `true` / `false`                                                            | Yes      | Yes                           |
| `behaviorRetentionDays`      | `Int`        | No       | `30`                   | integer `1`–`365`                                                           | Yes      | Yes                           |
| `behaviorSampleRate`         | `Float` (DB) | No       | `1.0`                  | **integer** `0`–`100` (see 3.9)                                             | Yes      | Yes                           |
| `behaviorExcludedPaths`      | `String[]`   | No       | `[]`                   | array, max 100 items, each 1–200 chars, unique, must match `/^\/[^?#\s]*$/` | Yes      | Yes                           |
| `behaviorCollectMouse`       | `Boolean`    | No       | `false`                | `true` / `false`                                                            | Yes      | Yes                           |
| `behaviorRequireConsent`     | `Boolean`    | No       | `false`                | `true` / `false`                                                            | Yes      | Yes                           |
| `behaviorUseBeacon`          | `Boolean`    | No       | `true`                 | `true` / `false`                                                            | Yes      | Yes                           |
| `advancedBanMinutes`         | `Int`        | No       | `1440`                 | **Not editable through this module**                                        | No       | **No**                        |
| `enableSurgeDetection`       | `Boolean`    | No       | `true`                 | **Not editable through this module**                                        | No       | **No**                        |
| `assistantEnabled`           | `Boolean`    | No       | `false`                | **Not editable through this module**                                        | No       | **No**                        |
| `assistantDailyMessageLimit` | `Int`        | No       | `50`                   | **Not editable through this module**                                        | No       | **No**                        |
| `id`                         | `String`     | No       | `uuid()`               | n/a                                                                         | No       | No                            |
| `organizationId`             | `String`     | No       | none                   | UUID of an existing `Organization`                                          | No       | Yes (as `organizationId`)     |
| `createdAt`                  | `DateTime`   | No       | `now()`                | n/a                                                                         | No       | No                            |
| `updatedAt`                  | `DateTime`   | No       | `@updatedAt`           | n/a                                                                         | No       | Yes, as `policyVersion` (ISO) |

### 3.2 Risk-score thresholds

#### `allowMaxScore`

| Attribute                | Value                                                                                                                                                                                                                                       |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Field name               | `allowMaxScore`                                                                                                                                                                                                                             |
| Human-readable name      | Maximum risk score that is still allowed without further action                                                                                                                                                                             |
| Type                     | `Int`                                                                                                                                                                                                                                       |
| Location                 | `Policy` model, top level                                                                                                                                                                                                                   |
| Default                  | Database `@default(30)`; application `POLICY_DEFAULTS.allowMaxScore = 30`                                                                                                                                                                   |
| Nullable                 | No                                                                                                                                                                                                                                          |
| Allowed values           | Integer, `min(0)`, `max(99)`. Error messages: _"allowMaxScore يجب أن يكون رقمًا صحيحًا"_, _"allowMaxScore لا يقل عن 0"_, _"allowMaxScore لا يزيد عن 99"_                                                                                    |
| Meaning                  | The upper boundary of the lowest risk band. A source comment in the schema file labels this group _"حدود الـ Risk Score (0-100)"_.                                                                                                          |
| Purpose                  | To define where normal traffic ends and the next, more restrictive band begins.                                                                                                                                                             |
| Runtime effect           | **Unverified in this scope.** The policies module stores, validates, and delivers the value to the Gateway. It does not evaluate risk.                                                                                                      |
| Dependencies             | Must be `<= rateLimitMaxScore` and `<= challengeMaxScore` (Section 7).                                                                                                                                                                      |
| Recommended value        | **Recommendation:** keep the default `30` until you have observed your own traffic distribution.                                                                                                                                            |
| Recommendation rationale | The default is the shipped product default and the validation ceiling of `99` exists precisely so the highest band never disappears; the default `30` sits well inside the allowed range and leaves room for both tightening and loosening. |
| Trade-offs               | Lowering it moves more traffic out of the lowest band; raising it moves more traffic into it. The practical consequence depends on Gateway logic, which is **not established by this document**.                                            |
| Verification             | **Verified** (type, default, range, cross-field rules, delivery). **Unverified** (request-time effect).                                                                                                                                     |

#### `rateLimitMaxScore`

| Attribute                | Value                                                                                                                                                      |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Field name               | `rateLimitMaxScore`                                                                                                                                        |
| Human-readable name      | Maximum risk score before the next, more restrictive band begins                                                                                           |
| Type                     | `Int`                                                                                                                                                      |
| Location                 | `Policy` model, top level                                                                                                                                  |
| Default                  | Database `@default(60)`; application `POLICY_DEFAULTS.rateLimitMaxScore = 60`                                                                              |
| Nullable                 | No                                                                                                                                                         |
| Allowed values           | Integer, `min(0)`, `max(99)`                                                                                                                               |
| Meaning                  | The upper boundary of the second risk band.                                                                                                                |
| Purpose                  | To define where the soft rate-limit band ends.                                                                                                             |
| Runtime effect           | **Unverified in this scope.**                                                                                                                              |
| Dependencies             | Must be `>= allowMaxScore` and `<= challengeMaxScore`.                                                                                                     |
| Recommended value        | **Recommendation:** keep the default `60`.                                                                                                                 |
| Recommendation rationale | It is the shipped default and is consistent with the enforced ordering rule; no evidence in this scope supports a different number for a general audience. |
| Trade-offs               | Same directional trade-off as `allowMaxScore`, shifted one band up.                                                                                        |
| Verification             | **Verified** (storage/validation/delivery). **Unverified** (request-time effect).                                                                          |

#### `challengeMaxScore`

| Attribute                | Value                                                                                                                                                           |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Field name               | `challengeMaxScore`                                                                                                                                             |
| Human-readable name      | Maximum risk score before the most restrictive band begins                                                                                                      |
| Type                     | `Int`                                                                                                                                                           |
| Location                 | `Policy` model, top level                                                                                                                                       |
| Default                  | Database `@default(80)`; application `POLICY_DEFAULTS.challengeMaxScore = 80`                                                                                   |
| Nullable                 | No                                                                                                                                                              |
| Allowed values           | Integer, `min(0)`, `max(99)`. The max error message is explicit: _"challengeMaxScore لا يزيد عن 99 (فوقه BLOCK)"_ — above it is BLOCK.                          |
| Meaning                  | The upper boundary of the challenge band. The `max(99)` ceiling exists so the highest band can never be configured out of existence.                            |
| Purpose                  | To guarantee that some risk band above the challenge band always remains reachable.                                                                             |
| Runtime effect           | **Unverified in this scope.** The comment _"(فوقه BLOCK)"_ is a source-code annotation inside the policies module, not an inspected enforcement implementation. |
| Dependencies             | Must be `>= allowMaxScore` and `>= rateLimitMaxScore`.                                                                                                          |
| Recommended value        | **Recommendation:** keep the default `80`. Do not set it to `99` unless you deliberately want the narrowest possible top band.                                  |
| Recommendation rationale | `99` is a legal value but leaves only the single score `100` above the challenge band. No evidence in this scope supports that as a safer configuration.        |
| Trade-offs               | Lowering it widens the most restrictive band; raising it narrows it.                                                                                            |
| Verification             | **Verified** (type, default, range, ordering, the `99` ceiling rationale). **Unverified** (which decision the band above produces at request time).             |

### 3.3 JS challenge and pass token

#### `enableJsChallenge`

| Attribute                | Value                                                                                                                                       |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------- |
| Field name               | `enableJsChallenge`                                                                                                                         |
| Human-readable name      | Enable the basic JavaScript challenge                                                                                                       |
| Type                     | `Boolean`                                                                                                                                   |
| Location                 | `Policy` model, top level                                                                                                                   |
| Default                  | Database `@default(true)`; application `POLICY_DEFAULTS.enableJsChallenge = true`                                                           |
| Nullable                 | No                                                                                                                                          |
| Allowed values           | `true` / `false`                                                                                                                            |
| Meaning                  | A feature flag for the basic JS challenge. The schema file groups it under _"الاختبار الأساسي (JS Challenge)"_.                             |
| Purpose                  | To allow the basic challenge capability to be turned off entirely.                                                                          |
| Runtime effect           | **Unverified in this scope.**                                                                                                               |
| Dependencies             | Interacts by name with `challengeAllVisitors` and `passTokenTtlMinutes`. The policies module enforces **no** cross-field rule between them. |
| Recommended value        | **Recommendation:** leave enabled (`true`) unless you have a verified reason to disable it.                                                 |
| Recommendation rationale | It is the shipped default. Disabling a security capability should follow observation, not precede it.                                       |
| Trade-offs               | Disabling removes a verification capability; the concrete consequence is not established by this document.                                  |
| Verification             | **Verified** (flag, default, delivery). **Unverified** (effect).                                                                            |

#### `challengeAllVisitors`

| Attribute                | Value                                                                                                                                                                               |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Field name               | `challengeAllVisitors`                                                                                                                                                              |
| Human-readable name      | Apply the basic challenge to all visitors                                                                                                                                           |
| Type                     | `Boolean`                                                                                                                                                                           |
| Location                 | `Policy` model, top level                                                                                                                                                           |
| Default                  | Database `@default(true)`; application `POLICY_DEFAULTS.challengeAllVisitors = true`                                                                                                |
| Nullable                 | No                                                                                                                                                                                  |
| Allowed values           | `true` / `false`                                                                                                                                                                    |
| Meaning                  | Whether the basic challenge applies to every visitor rather than only to selected ones.                                                                                             |
| Purpose                  | To choose between unconditional and conditional basic challenging.                                                                                                                  |
| Runtime effect           | **Unverified in this scope.**                                                                                                                                                       |
| Dependencies             | No cross-field rule is enforced with `enableJsChallenge`. The policies module does not establish whether `challengeAllVisitors` has any effect when `enableJsChallenge` is `false`. |
| Recommended value        | **Recommendation:** keep the default `true` unless you have measured that it affects legitimate visitors.                                                                           |
| Recommendation rationale | It is the shipped default. No inspected evidence supports changing it preemptively.                                                                                                 |
| Trade-offs               | Applying a challenge to all visitors increases verification coverage and may also increase friction for legitimate visitors. The magnitude is **unverified in this scope**.         |
| Verification             | **Verified** (flag, default, delivery). **Unverified** (effect, and interaction with `enableJsChallenge`).                                                                          |

#### `passTokenTtlMinutes`

| Attribute                | Value                                                                                                                                                                                                                                                  |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Field name               | `passTokenTtlMinutes`                                                                                                                                                                                                                                  |
| Human-readable name      | Pass-token lifetime in minutes                                                                                                                                                                                                                         |
| Type                     | `Int`                                                                                                                                                                                                                                                  |
| Location                 | `Policy` model, top level                                                                                                                                                                                                                              |
| Default                  | Database `@default(60)`; application `POLICY_DEFAULTS.passTokenTtlMinutes = 60`                                                                                                                                                                        |
| Nullable                 | No                                                                                                                                                                                                                                                     |
| Allowed values           | Integer, `min(1)`, `max(1440)`. Error messages: _"passTokenTtlMinutes لا يقل عن دقيقة"_, _"passTokenTtlMinutes لا يزيد عن 1440 (يوم)"_                                                                                                                 |
| Meaning                  | How long a pass token remains valid, in minutes.                                                                                                                                                                                                       |
| Purpose                  | To bound how long a previously verified visitor stays verified.                                                                                                                                                                                        |
| Runtime effect           | **Unverified in this scope.** The policies module does not issue or validate pass tokens.                                                                                                                                                              |
| Dependencies             | None enforced.                                                                                                                                                                                                                                         |
| Recommended value        | **Recommendation:** keep the default `60`.                                                                                                                                                                                                             |
| Recommendation rationale | It is the shipped default and sits comfortably inside the `1`–`1440` range. A shorter value means more frequent re-verification; a longer value means a verified token stays trusted longer. Neither direction is validated by evidence in this scope. |
| Trade-offs               | Short TTL → more re-verification events; long TTL → a longer window in which a token remains accepted.                                                                                                                                                 |
| Verification             | **Verified** (type, default, range). **Unverified** (token semantics and effect).                                                                                                                                                                      |

### 3.4 Soft rate limit

#### `rateLimitRequests`

| Attribute                | Value                                                                                                                                                                                            |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Field name               | `rateLimitRequests`                                                                                                                                                                              |
| Human-readable name      | Soft rate-limit request count                                                                                                                                                                    |
| Type                     | `Int`                                                                                                                                                                                            |
| Location                 | `Policy` model, top level                                                                                                                                                                        |
| Default                  | Database `@default(30)`; application `POLICY_DEFAULTS.rateLimitRequests = 30`                                                                                                                    |
| Nullable                 | No                                                                                                                                                                                               |
| Allowed values           | Integer, `min(1)`, `max(100000)`                                                                                                                                                                 |
| Meaning                  | The number of requests allowed in the soft rate-limit window.                                                                                                                                    |
| Purpose                  | To express the soft limit as a count-per-window pair.                                                                                                                                            |
| Runtime effect           | **Unverified in this scope.**                                                                                                                                                                    |
| Dependencies             | Paired with `rateLimitWindowSec`. The derived soft rate `rateLimitRequests / rateLimitWindowSec` must not exceed the derived hard rate `maxRequestsPerIp / maxRequestsWindowSec` (Section 7).    |
| Recommended value        | **Recommendation:** keep the default `30` with the default `60`-second window, then adjust based on observed legitimate traffic.                                                                 |
| Recommendation rationale | It is the shipped default. The correct value depends on your traffic, which this document cannot observe.                                                                                        |
| Trade-offs               | A lower count restricts more aggressively; a higher count restricts less. Because the hard limit must stay at or above the soft rate, raising this value may require raising the hard limit too. |
| Verification             | **Verified** (type, default, range, pairing rule). **Unverified** (enforcement).                                                                                                                 |

#### `rateLimitWindowSec`

| Attribute                | Value                                                                                                                    |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------ |
| Field name               | `rateLimitWindowSec`                                                                                                     |
| Human-readable name      | Soft rate-limit window in seconds                                                                                        |
| Type                     | `Int`                                                                                                                    |
| Location                 | `Policy` model, top level                                                                                                |
| Default                  | Database `@default(60)`; application `POLICY_DEFAULTS.rateLimitWindowSec = 60`                                           |
| Nullable                 | No                                                                                                                       |
| Allowed values           | Integer, `min(1)`, `max(3600)`                                                                                           |
| Meaning                  | The length of the soft rate-limit window in seconds.                                                                     |
| Purpose                  | To define the time denominator of the soft limit.                                                                        |
| Runtime effect           | **Unverified in this scope.**                                                                                            |
| Dependencies             | Paired with `rateLimitRequests`; participates in the hard-vs-soft rate rule.                                             |
| Recommended value        | **Recommendation:** keep the default `60`.                                                                               |
| Recommendation rationale | It is the shipped default; no inspected evidence supports a different window for general use.                            |
| Trade-offs               | A shorter window makes the same count more restrictive per second; a longer window makes it less restrictive per second. |
| Verification             | **Verified** (type, default, range, pairing rule). **Unverified** (enforcement).                                         |

### 3.5 Hard limit and capacity

#### `maxRequestsPerIp`

| Attribute                | Value                                                                                                                                                                         |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Field name               | `maxRequestsPerIp`                                                                                                                                                            |
| Human-readable name      | Hard per-IP request cap                                                                                                                                                       |
| Type                     | `Int`                                                                                                                                                                         |
| Location                 | `Policy` model, top level                                                                                                                                                     |
| Default                  | Database `@default(300)`; application `POLICY_DEFAULTS.maxRequestsPerIp = 300`                                                                                                |
| Nullable                 | No                                                                                                                                                                            |
| Allowed values           | Integer, `min(1)`, `max(1000000)`                                                                                                                                             |
| Meaning                  | The strict per-IP request cap. The schema file labels this group _"الحد الأقصى الصارم (تحدده الشركة)"_ — the strict maximum, set by the company.                              |
| Purpose                  | To give the organization an absolute ceiling that sits above the soft limit.                                                                                                  |
| Runtime effect           | **Unverified in this scope.**                                                                                                                                                 |
| Dependencies             | Paired with `maxRequestsWindowSec`; must satisfy `maxRequestsPerIp / maxRequestsWindowSec >= rateLimitRequests / rateLimitWindowSec`. Interacts with `banOnMaxRequests`.      |
| Recommended value        | **Recommendation:** keep the default `300` with the default `60`-second window.                                                                                               |
| Recommendation rationale | It is the shipped default and satisfies the enforced ordering rule (hard rate `5/s` vs soft rate `0.5/s`).                                                                    |
| Trade-offs               | A lower cap makes the hard limit bite sooner. Note the enforced rule: the hard rate may never be below the soft rate, so lowering this value below the soft rate is rejected. |
| Verification             | **Verified** (type, default, range, cross-field rule, delivery). **Unverified** (enforcement and what happens on breach).                                                     |

#### `maxRequestsWindowSec`

| Attribute                | Value                                                                            |
| ------------------------ | -------------------------------------------------------------------------------- |
| Field name               | `maxRequestsWindowSec`                                                           |
| Human-readable name      | Hard per-IP cap window in seconds                                                |
| Type                     | `Int`                                                                            |
| Location                 | `Policy` model, top level                                                        |
| Default                  | Database `@default(60)`; application `POLICY_DEFAULTS.maxRequestsWindowSec = 60` |
| Nullable                 | No                                                                               |
| Allowed values           | Integer, `min(1)`, `max(3600)`                                                   |
| Meaning                  | The length of the hard-cap window in seconds.                                    |
| Purpose                  | To define the time denominator of the hard cap.                                  |
| Runtime effect           | **Unverified in this scope.**                                                    |
| Dependencies             | Paired with `maxRequestsPerIp`; participates in the hard-vs-soft rule.           |
| Recommended value        | **Recommendation:** keep the default `60`.                                       |
| Recommendation rationale | Shipped default; no inspected evidence supports another value.                   |
| Trade-offs               | Same direction as `maxRequestsPerIp`.                                            |
| Verification             | **Verified** (type, default, range, rule). **Unverified** (enforcement).         |

#### `banOnMaxRequests`

| Attribute                | Value                                                                                                                                                                                                                                                 |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Field name               | `banOnMaxRequests`                                                                                                                                                                                                                                    |
| Human-readable name      | Ban when the hard per-IP cap is exceeded                                                                                                                                                                                                              |
| Type                     | `Boolean`                                                                                                                                                                                                                                             |
| Location                 | `Policy` model, top level                                                                                                                                                                                                                             |
| Default                  | Database `@default(true)`; application `POLICY_DEFAULTS.banOnMaxRequests = true`                                                                                                                                                                      |
| Nullable                 | No                                                                                                                                                                                                                                                    |
| Allowed values           | `true` / `false`                                                                                                                                                                                                                                      |
| Meaning                  | Whether exceeding the hard per-IP cap results in a ban.                                                                                                                                                                                               |
| Purpose                  | To let an organization observe hard-cap breaches without an automatic ban.                                                                                                                                                                            |
| Runtime effect           | **Unverified in this scope.** The policies module does not implement banning.                                                                                                                                                                         |
| Dependencies             | Conceptually tied to `maxRequestsPerIp` / `maxRequestsWindowSec`, and to the ban-duration fields `temporaryBanMinutes` and `advancedBanMinutes`. No cross-field rule is enforced.                                                                     |
| Recommended value        | **Recommendation:** if you are still learning your traffic, consider setting this to `false` temporarily while keeping the hard cap in place, then re-enable it. This is a **recommendation**, not a product default — the product default is `true`. |
| Recommendation rationale | The field exists specifically to make banning optional, so a non-enforcing observation period is consistent with the implemented capability. The actual effect of `false` at request time is **unverified in this scope**.                            |
| Trade-offs               | `false` removes an automatic escalation path; `true` keeps it.                                                                                                                                                                                        |
| Verification             | **Verified** (flag, default, delivery). **Unverified** (effect).                                                                                                                                                                                      |

#### `maxServerRps`

| Attribute                | Value                                                                                                                                                                                                                           |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Field name               | `maxServerRps`                                                                                                                                                                                                                  |
| Human-readable name      | Organization-imposed server requests-per-second ceiling                                                                                                                                                                         |
| Type                     | `Int?`                                                                                                                                                                                                                          |
| Location                 | `Policy` model, top level                                                                                                                                                                                                       |
| Default                  | **No database default.** The column is nullable, so a newly created policy has `null`. Application `POLICY_DEFAULTS.maxServerRps = null`.                                                                                       |
| Nullable                 | **Yes**                                                                                                                                                                                                                         |
| Allowed values           | Integer `min(1)`, `max(1000000)`, **or `null`**. Source comment: _"null = ما فيش سقف من الشركة، والـ Gateway ياخد Server.maxRequestsPerSecond"_ — null means no company ceiling, and the Gateway uses the server value.         |
| Meaning                  | An optional organization-level ceiling on total requests per second for a server.                                                                                                                                               |
| Purpose                  | To let the organization override the server-derived capacity ceiling.                                                                                                                                                           |
| Runtime effect           | **Partially Verified.** The policies module itself computes and returns a derived value, `effectiveMaxServerRps`, in the Gateway resolve response (Section 6.3). What the Gateway does with it is **unverified in this scope**. |
| Dependencies             | Participates in the `effectiveMaxServerRps` fallback chain with `Server.maxRequestsPerSecond`, `Server.safeRequestsPerSecond`, and `Server.estimatedMaxRps`.                                                                    |
| Recommended value        | **Recommendation:** leave it `null` unless you have a deliberate reason to cap below measured capacity.                                                                                                                         |
| Recommendation rationale | `null` is the shipped default and preserves the server-derived fallback chain, which is the more evidence-based source of a ceiling.                                                                                            |
| Trade-offs               | Setting a value overrides every server-derived estimate. A value below real capacity can throttle legitimate traffic; a value above it provides no protection.                                                                  |
| Verification             | **Verified** (type, nullability, range, default, fallback chain, delivery). **Unverified** (Gateway enforcement).                                                                                                               |

#### `capacityWarnPercent`

| Attribute                | Value                                                                                                                       |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------- |
| Field name               | `capacityWarnPercent`                                                                                                       |
| Human-readable name      | Capacity warning threshold as a percentage                                                                                  |
| Type                     | `Int`                                                                                                                       |
| Location                 | `Policy` model, top level                                                                                                   |
| Default                  | Database `@default(80)`; application `POLICY_DEFAULTS.capacityWarnPercent = 80`                                             |
| Nullable                 | No                                                                                                                          |
| Allowed values           | Integer, `min(1)`, `max(100)`                                                                                               |
| Meaning                  | A percentage threshold associated with capacity warnings.                                                                   |
| Purpose                  | To define when a capacity warning should be raised.                                                                         |
| Runtime effect           | **Unverified in this scope.** The policies module stores and delivers the value; it does not evaluate capacity.             |
| Dependencies             | None enforced.                                                                                                              |
| Recommended value        | **Recommendation:** keep the default `80`.                                                                                  |
| Recommendation rationale | It is the shipped default and sits inside the validated `1`–`100` range. No inspected evidence supports a different number. |
| Trade-offs               | A lower percentage warns earlier (more warnings); a higher percentage warns later (risk of missing pressure).               |
| Verification             | **Verified** (type, default, range, delivery). **Unverified** (who consumes it and what it triggers).                       |

### 3.6 Automatic banning

#### `autoBanAfterFails`

| Attribute                | Value                                                                                                                                                                                                                                                                   |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Field name               | `autoBanAfterFails`                                                                                                                                                                                                                                                     |
| Human-readable name      | Failed checks before an automatic ban                                                                                                                                                                                                                                   |
| Type                     | `Int`                                                                                                                                                                                                                                                                   |
| Location                 | `Policy` model, top level                                                                                                                                                                                                                                               |
| Default                  | Database `@default(2)`; application `POLICY_DEFAULTS.autoBanAfterFails = 2`                                                                                                                                                                                             |
| Nullable                 | No                                                                                                                                                                                                                                                                      |
| Allowed values           | Integer, `min(1)`, `max(20)`                                                                                                                                                                                                                                            |
| Meaning                  | How many failed checks are required before an automatic ban is applied.                                                                                                                                                                                                 |
| Purpose                  | To control how quickly repeated failures escalate to a ban.                                                                                                                                                                                                             |
| Runtime effect           | **Unverified in this scope.**                                                                                                                                                                                                                                           |
| Dependencies             | Conceptually related to `temporaryBanMinutes` and `permanentBanScore`. No cross-field rule is enforced. Note that the counter fields it would plausibly relate to (`failedChecksCount`, `jsFailCount`, `advancedFailCount`) live on `ReputationEntry`, not on `Policy`. |
| Recommended value        | **Recommendation:** keep the default `2`; if you observe legitimate visitors being banned, consider raising it toward `3`–`5` rather than disabling automatic banning entirely.                                                                                         |
| Recommendation rationale | `2` is the shipped default and is inside the validated `1`–`20` range. Raising it reduces escalation speed; the recommendation is conditional on observing false escalations, which this document cannot measure.                                                       |
| Trade-offs               | Lower → faster escalation, higher chance of affecting legitimate visitors; higher → slower escalation, longer exposure to repeated failures.                                                                                                                            |
| Verification             | **Verified** (type, default, range, delivery). **Unverified** (which failures count, and the ban action).                                                                                                                                                               |

#### `temporaryBanMinutes`

| Attribute                | Value                                                                                                                                                             |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Field name               | `temporaryBanMinutes`                                                                                                                                             |
| Human-readable name      | Temporary ban duration in minutes                                                                                                                                 |
| Type                     | `Int`                                                                                                                                                             |
| Location                 | `Policy` model, top level                                                                                                                                         |
| Default                  | Database `@default(120)`; application `POLICY_DEFAULTS.temporaryBanMinutes = 120`                                                                                 |
| Nullable                 | No                                                                                                                                                                |
| Allowed values           | Integer, `min(1)`, `max(10080)`. Error message: _"temporaryBanMinutes لا يزيد عن 10080 (أسبوع)"_                                                                  |
| Meaning                  | How long a temporary ban lasts, in minutes.                                                                                                                       |
| Purpose                  | To bound the duration of a non-permanent ban.                                                                                                                     |
| Runtime effect           | **Unverified in this scope.**                                                                                                                                     |
| Dependencies             | Related by name to `advancedBanMinutes`, which is **not editable and not delivered to the Gateway** by this module. No cross-field rule is enforced between them. |
| Recommended value        | **Recommendation:** keep the default `120`.                                                                                                                       |
| Recommendation rationale | It is the shipped default and is well inside the `1`–`10080` range.                                                                                               |
| Trade-offs               | Shorter → faster recovery for misclassified visitors, less deterrence; longer → more deterrence, longer lockout for misclassified visitors.                       |
| Verification             | **Verified** (type, default, range, delivery). **Unverified** (which bans use this duration).                                                                     |

#### `advancedBanMinutes` — not editable

| Attribute                | Value                                                                                                                                                                                                                 |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Field name               | `advancedBanMinutes`                                                                                                                                                                                                  |
| Human-readable name      | Advanced ban duration in minutes                                                                                                                                                                                      |
| Type                     | `Int`                                                                                                                                                                                                                 |
| Location                 | `Policy` model, top level                                                                                                                                                                                             |
| Default                  | Database `@default(1440)`                                                                                                                                                                                             |
| Nullable                 | No                                                                                                                                                                                                                    |
| Allowed values           | **No validation exists in the policies module.** The field is absent from `POLICY_EDITABLE_FIELDS`, `POLICY_DEFAULTS`, `policyFieldsShape`, and `toPolicyValues()`.                                                   |
| Meaning                  | A ban-duration value stored in the database. The name suggests a longer ban for more advanced failures, but **the policies module does not establish that meaning**.                                                  |
| Purpose                  | **Unverified in this scope.**                                                                                                                                                                                         |
| Runtime effect           | **Not established.** Because `toPolicyValues()` omits it, this value is **never included in `GatewayPolicyPayload`** and therefore is **not delivered to the Gateway by any policies-module endpoint**. **Verified.** |
| Dependencies             | None enforced.                                                                                                                                                                                                        |
| Recommended value        | **No recommendation can be made.** The field cannot be changed through this module.                                                                                                                                   |
| Recommendation rationale | A recommendation would be meaningless for a field with no exposed write path and no inspected consumer.                                                                                                               |
| Trade-offs               | Not applicable — the field is not configurable here.                                                                                                                                                                  |
| Verification             | **Verified** (existence, type, default, and its absence from every policies-module path). **Unverified** (any consumer elsewhere in the product).                                                                     |

#### `permanentBanScore`

| Attribute                | Value                                                                                                                                                                                                                                                                   |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Field name               | `permanentBanScore`                                                                                                                                                                                                                                                     |
| Human-readable name      | Reputation score at which a ban becomes permanent                                                                                                                                                                                                                       |
| Type                     | `Int`                                                                                                                                                                                                                                                                   |
| Location                 | `Policy` model, top level                                                                                                                                                                                                                                               |
| Default                  | Database `@default(9)`; application `POLICY_DEFAULTS.permanentBanScore = 9`                                                                                                                                                                                             |
| Nullable                 | No                                                                                                                                                                                                                                                                      |
| Allowed values           | Integer, `min(1)`, `max(10)`. Source comment: _"السمعة من 1 إلى 10 (ReputationEntry.score)"_ — reputation runs from 1 to 10 and corresponds to `ReputationEntry.score`.                                                                                                 |
| Meaning                  | The reputation-score threshold associated with a permanent ban.                                                                                                                                                                                                         |
| Purpose                  | To define the reputation level at which temporary banning escalates to permanent.                                                                                                                                                                                       |
| Runtime effect           | **Unverified in this scope.** The policies module does not read or write `ReputationEntry`.                                                                                                                                                                             |
| Dependencies             | The comment ties the `1`–`10` range to `ReputationEntry.score`. Whether the comparison is `>=` or `>` is **not established** by the policies module.                                                                                                                    |
| Recommended value        | **Recommendation:** keep the default `9`.                                                                                                                                                                                                                               |
| Recommendation rationale | It is the shipped default and is near the top of the documented `1`–`10` reputation range, which is consistent with "permanent only for the worst reputation". Lowering it makes permanent bans easier to reach; no inspected evidence supports a specific alternative. |
| Trade-offs               | Lower → more permanent bans; higher (`10`) → permanent bans become harder or impossible to reach, depending on the unverified comparison operator.                                                                                                                      |
| Verification             | **Verified** (type, default, range, the documented `1`–`10` reputation linkage). **Unverified** (comparison operator and enforcement).                                                                                                                                  |

### 3.7 Feature flags

#### `enableAiAnomaly`

| Attribute                | Value                                                                                                                                                                                                                                                    |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Field name               | `enableAiAnomaly`                                                                                                                                                                                                                                        |
| Human-readable name      | Enable AI anomaly detection                                                                                                                                                                                                                              |
| Type                     | `Boolean`                                                                                                                                                                                                                                                |
| Location                 | `Policy` model, top level                                                                                                                                                                                                                                |
| Default                  | Database `@default(true)`; application `POLICY_DEFAULTS.enableAiAnomaly = true`                                                                                                                                                                          |
| Nullable                 | No                                                                                                                                                                                                                                                       |
| Allowed values           | `true` / `false`                                                                                                                                                                                                                                         |
| Meaning                  | A feature flag for AI-based anomaly detection.                                                                                                                                                                                                           |
| Purpose                  | To allow the AI anomaly capability to be switched off.                                                                                                                                                                                                   |
| Runtime effect           | **Unverified in this scope.**                                                                                                                                                                                                                            |
| Dependencies             | No cross-field rule is enforced. The organization-level AI model lifecycle (`Organization.aiModelStatus`) exists in the schema but is **not read by the policies module**; any relationship between the flag and model readiness is **unverified here**. |
| Recommended value        | **Recommendation:** keep the default `true`; if you disable it, do so deliberately and monitor the effect.                                                                                                                                               |
| Recommendation rationale | It is the shipped default. The policies module provides no evidence about behavior when the AI service is unavailable, so this document makes no claim about that.                                                                                       |
| Trade-offs               | Disabling removes an anomaly signal source; enabling keeps it. The scoring impact is documented in `concepts.md` only where the Gateway implementation establishes it.                                                                                   |
| Verification             | **Verified** (flag, default, delivery). **Unverified** (effect, and behavior when AI is unavailable).                                                                                                                                                    |

#### `enableSurgeDetection` — not editable

| Attribute                | Value                                                                                                                                                                           |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Field name               | `enableSurgeDetection`                                                                                                                                                          |
| Human-readable name      | Enable surge detection                                                                                                                                                          |
| Type                     | `Boolean`                                                                                                                                                                       |
| Location                 | `Policy` model, top level                                                                                                                                                       |
| Default                  | Database `@default(true)`                                                                                                                                                       |
| Nullable                 | No                                                                                                                                                                              |
| Allowed values           | **No validation exists in the policies module.** The field is absent from `POLICY_EDITABLE_FIELDS`, `POLICY_DEFAULTS`, `policyFieldsShape`, and `toPolicyValues()`.             |
| Meaning                  | A feature flag for surge detection, stored in the database.                                                                                                                     |
| Purpose                  | **Unverified in this scope.**                                                                                                                                                   |
| Runtime effect           | **Not established.** The field is **never included in `GatewayPolicyPayload`** and is therefore **not delivered to the Gateway by any policies-module endpoint**. **Verified.** |
| Dependencies             | None enforced.                                                                                                                                                                  |
| Recommended value        | **No recommendation can be made** — the field cannot be changed through this module.                                                                                            |
| Recommendation rationale | No exposed write path and no inspected consumer.                                                                                                                                |
| Trade-offs               | Not applicable.                                                                                                                                                                 |
| Verification             | **Verified** (existence, type, default, absence from all policies-module paths). **Unverified** (any consumer elsewhere).                                                       |

### 3.8 Behavior tracking

All seven behavior fields are editable and are delivered to the Gateway. The schema file groups them under _"Behavior Tracking"_. The `Organization` model also carries a separate behavior-model lifecycle (`behaviorModelStatus`, `behaviorModelRequestedAt`, `behaviorModelReadyAt`, `behaviorModelLastError`, `behaviorModelAttempts`), which the policies module **does not read**. **Verified.**

#### `enableBehaviorTracking`

| Attribute                | Value                                                                                                                                                                                     |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Field name               | `enableBehaviorTracking`                                                                                                                                                                  |
| Human-readable name      | Enable behavior tracking                                                                                                                                                                  |
| Type                     | `Boolean`                                                                                                                                                                                 |
| Location                 | `Policy` model, top level                                                                                                                                                                 |
| Default                  | Database `@default(false)`; application `POLICY_DEFAULTS.enableBehaviorTracking = false`                                                                                                  |
| Nullable                 | No                                                                                                                                                                                        |
| Allowed values           | `true` / `false`                                                                                                                                                                          |
| Meaning                  | Master switch for behavior tracking.                                                                                                                                                      |
| Purpose                  | To keep behavior tracking opt-in. It is the only behavior field that defaults to `false` besides `behaviorCollectMouse` and `behaviorRequireConsent`.                                     |
| Runtime effect           | **Unverified in this scope.**                                                                                                                                                             |
| Dependencies             | The other six behavior fields are stored and delivered regardless of this flag; the policies module enforces **no** rule that they are ignored when it is `false`.                        |
| Recommended value        | **Recommendation:** keep `false` unless you have decided to enable behavior tracking, and if you enable it, review `behaviorRequireConsent` and `behaviorExcludedPaths` at the same time. |
| Recommendation rationale | It is the shipped default, and the schema's opt-in default indicates deliberate conservatism.                                                                                             |
| Trade-offs               | `false` means no behavior data is expected; `true` enables it. What "tracking" concretely collects at request time is **unverified in this scope**.                                       |
| Verification             | **Verified** (flag, default, delivery). **Unverified** (effect).                                                                                                                          |

#### `behaviorRetentionDays`

| Attribute                | Value                                                                                                                                           |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| Field name               | `behaviorRetentionDays`                                                                                                                         |
| Human-readable name      | Behavior data retention in days                                                                                                                 |
| Type                     | `Int`                                                                                                                                           |
| Location                 | `Policy` model, top level                                                                                                                       |
| Default                  | Database `@default(30)`; application `POLICY_DEFAULTS.behaviorRetentionDays = 30`                                                               |
| Nullable                 | No                                                                                                                                              |
| Allowed values           | Integer, `min(1)`, `max(365)`. Error message: _"behaviorRetentionDays لا يزيد عن 365 (سنة)"_                                                    |
| Meaning                  | How many days behavior data is retained.                                                                                                        |
| Purpose                  | To bound storage of behavior data.                                                                                                              |
| Runtime effect           | **Unverified in this scope.** The policies module does not delete or schedule deletion of behavior data.                                        |
| Dependencies             | None enforced.                                                                                                                                  |
| Recommended value        | **Recommendation:** keep the default `30`, or lower it if your data-retention requirements are stricter.                                        |
| Recommendation rationale | It is the shipped default and is well inside the validated range. Retention requirements are organization-specific and cannot be inferred here. |
| Trade-offs               | Longer retention gives more historical data and more storage/privacy exposure; shorter retention reduces both.                                  |
| Verification             | **Verified** (type, default, range, delivery). **Unverified** (whether any process enforces it).                                                |

#### `behaviorSampleRate`

| Attribute                | Value                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Field name               | `behaviorSampleRate`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Human-readable name      | Behavior sampling rate                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Type                     | **`Float` in the database** (`Float @default(1.0)`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Location                 | `Policy` model, top level                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Default                  | Database `@default(1.0)`; application `POLICY_DEFAULTS.behaviorSampleRate = 1` (numerically identical)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Nullable                 | No                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Allowed values           | **Integer only**, `min(0)`, `max(100)`. The Zod definition is `z.number().int(...).min(0).max(100)`. Error messages: _"behaviorSampleRate يجب أن يكون رقمًا صحيحًا"_, _"behaviorSampleRate لا يقل عن 0"_, _"behaviorSampleRate لا يزيد عن 100"_                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Meaning                  | A sampling rate for behavior data.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Purpose                  | To reduce the volume of behavior data collected.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Runtime effect           | **Unverified in this scope.**                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Dependencies             | None enforced.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Recommended value        | **Recommendation:** keep the default `1`. Do not attempt to set a fractional value such as `0.25` — it will be rejected.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Recommendation rationale | The default is the shipped value. Because the policies module requires an integer in `0`–`100`, any fractional intent cannot be expressed through this API.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Trade-offs               | **Documented inconsistency (Verified):** the database column is `Float` and its default is `1.0`, but the API accepts **only integers** in `0`–`100`. Two consequences follow directly from the source: (1) a fractional value is rejected by validation even though the column could store it; (2) the **unit is not established** by the policies module — a default of `1` is consistent with either "1 = 100%" (fraction semantics) or "1%" (percentage semantics), and the `0`–`100` range suggests percentage while the `1.0` default suggests a fraction. **This document does not resolve the ambiguity.** Treat the unit as **Unverified** and confirm with the consuming implementation before changing it. |
| Verification             | **Verified** (DB type, API validation, default, and the mismatch between them). **Unverified** (unit/semantics and effect).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |

#### `behaviorExcludedPaths`

| Attribute                | Value                                                                                                                                                                                                 |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Field name               | `behaviorExcludedPaths`                                                                                                                                                                               |
| Human-readable name      | Paths excluded from behavior tracking                                                                                                                                                                 |
| Type                     | `String[]` (Postgres scalar array)                                                                                                                                                                    |
| Location                 | `Policy` model, top level                                                                                                                                                                             |
| Default                  | Database `@default([])`; application `POLICY_DEFAULTS.behaviorExcludedPaths = []`                                                                                                                     |
| Nullable                 | No (an empty array is the default, not `null`)                                                                                                                                                        |
| Allowed values           | An array of strings, with **all** of the following enforced: each item `.trim()`, length `1`–`200`, must match `/^\/[^?#\s]*$/`, the array may contain at most `100` items, and items must be unique. |
| Meaning                  | A list of literal paths excluded from behavior tracking.                                                                                                                                              |
| Purpose                  | To keep behavior tracking off specific paths.                                                                                                                                                         |
| Runtime effect           | **Unverified in this scope.**                                                                                                                                                                         |
| Dependencies             | None enforced.                                                                                                                                                                                        |
| Recommended value        | **Recommendation:** add paths that carry sensitive or non-representative traffic, and keep the list literal — no wildcards are accepted.                                                              |
| Recommendation rationale | The validation is explicit that only literal paths are allowed (_"مسارات حرفية فقط (مفيش wildcards)"_).                                                                                               |
| Trade-offs               | A longer exclusion list reduces coverage; an empty list maximizes coverage.                                                                                                                           |
| Verification             | **Verified** (type, default, and every validation rule). **Unverified** (matching semantics at runtime).                                                                                              |

Full validation detail is in Section 4.

#### `behaviorCollectMouse`

| Attribute                | Value                                                                                                             |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------- |
| Field name               | `behaviorCollectMouse`                                                                                            |
| Human-readable name      | Collect mouse behavior data                                                                                       |
| Type                     | `Boolean`                                                                                                         |
| Location                 | `Policy` model, top level                                                                                         |
| Default                  | Database `@default(false)`; application `POLICY_DEFAULTS.behaviorCollectMouse = false`                            |
| Nullable                 | No                                                                                                                |
| Allowed values           | `true` / `false`                                                                                                  |
| Meaning                  | Whether mouse-related behavior data is collected.                                                                 |
| Purpose                  | To keep more intrusive behavior collection opt-in.                                                                |
| Runtime effect           | **Unverified in this scope.**                                                                                     |
| Dependencies             | None enforced. The policies module does **not** require `enableBehaviorTracking` to be `true` for this to be set. |
| Recommended value        | **Recommendation:** keep `false` unless you have a specific need and have reviewed the privacy implications.      |
| Recommendation rationale | It is the shipped default, and mouse collection is a more intrusive data category.                                |
| Trade-offs               | `true` adds a data category; `false` omits it.                                                                    |
| Verification             | **Verified** (flag, default, delivery). **Unverified** (what is collected and where).                             |

#### `behaviorRequireConsent`

| Attribute                | Value                                                                                                                                                       |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Field name               | `behaviorRequireConsent`                                                                                                                                    |
| Human-readable name      | Require visitor consent for behavior tracking                                                                                                               |
| Type                     | `Boolean`                                                                                                                                                   |
| Location                 | `Policy` model, top level                                                                                                                                   |
| Default                  | Database `@default(false)`; application `POLICY_DEFAULTS.behaviorRequireConsent = false`                                                                    |
| Nullable                 | No                                                                                                                                                          |
| Allowed values           | `true` / `false`                                                                                                                                            |
| Meaning                  | Whether visitor consent is required before behavior tracking applies.                                                                                       |
| Purpose                  | To support a consent-gated tracking mode.                                                                                                                   |
| Runtime effect           | **Unverified in this scope.** The policies module does not implement consent handling.                                                                      |
| Dependencies             | Conceptually tied to `enableBehaviorTracking`. No cross-field rule is enforced.                                                                             |
| Recommended value        | **Recommendation:** set this according to the legal and privacy requirements that apply to your visitors. This document cannot determine that for you.      |
| Recommendation rationale | The correct value is a legal/compliance decision, not a technical one. The field exists precisely so the organization can make it.                          |
| Trade-offs               | `true` may reduce collected data if consent is not granted; `false` collects without a consent gate. The concrete behavior is **unverified in this scope**. |
| Verification             | **Verified** (flag, default, delivery). **Unverified** (consent mechanism and effect).                                                                      |

#### `behaviorUseBeacon`

| Attribute                | Value                                                                                         |
| ------------------------ | --------------------------------------------------------------------------------------------- |
| Field name               | `behaviorUseBeacon`                                                                           |
| Human-readable name      | Use the Beacon API for behavior transport                                                     |
| Type                     | `Boolean`                                                                                     |
| Location                 | `Policy` model, top level                                                                     |
| Default                  | Database `@default(true)`; application `POLICY_DEFAULTS.behaviorUseBeacon = true`             |
| Nullable                 | No                                                                                            |
| Allowed values           | `true` / `false`                                                                              |
| Meaning                  | Whether the Beacon transport is used for behavior data.                                       |
| Purpose                  | To choose the transport mechanism for behavior data.                                          |
| Runtime effect           | **Unverified in this scope.**                                                                 |
| Dependencies             | None enforced.                                                                                |
| Recommended value        | **Recommendation:** keep the default `true`.                                                  |
| Recommendation rationale | It is the shipped default; no inspected evidence supports changing it.                        |
| Trade-offs               | The difference between the two transport modes is **not established** by the policies module. |
| Verification             | **Verified** (flag, default, delivery). **Unverified** (effect).                              |

### 3.9 AI assistant fields — not editable

#### `assistantEnabled`

| Attribute                | Value                                                                                                                                                                                                                              |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Field name               | `assistantEnabled`                                                                                                                                                                                                                 |
| Human-readable name      | Enable the AI assistant                                                                                                                                                                                                            |
| Type                     | `Boolean`                                                                                                                                                                                                                          |
| Location                 | `Policy` model, top level                                                                                                                                                                                                          |
| Default                  | Database `@default(false)`. Source comment: _"false افتراضيًا حتى لا يُفعَّل المساعد للمؤسسات الحالية بدون قرار صريح"_ — false by default so the assistant is not enabled for existing organizations without an explicit decision. |
| Nullable                 | No                                                                                                                                                                                                                                 |
| Allowed values           | **No validation exists in the policies module.** Absent from `POLICY_EDITABLE_FIELDS`, `POLICY_DEFAULTS`, `policyFieldsShape`, and `toPolicyValues()`.                                                                             |
| Meaning                  | A flag for the AI assistant capability.                                                                                                                                                                                            |
| Purpose                  | To keep the assistant opt-in.                                                                                                                                                                                                      |
| Runtime effect           | **Not established by this module.** The field is **not delivered to the Gateway** by any policies-module endpoint. **Verified.**                                                                                                   |
| Dependencies             | Conceptually paired with `assistantDailyMessageLimit`; both are outside this module's write path.                                                                                                                                  |
| Recommended value        | **No recommendation can be made through this module** — the field cannot be changed here.                                                                                                                                          |
| Recommendation rationale | No exposed write path in the policies module.                                                                                                                                                                                      |
| Trade-offs               | Not applicable here.                                                                                                                                                                                                               |
| Verification             | **Verified** (existence, type, default, and absence from all policies-module paths). **Unverified** (where it is configured and consumed).                                                                                         |

#### `assistantDailyMessageLimit`

| Attribute                | Value                                                                                                   |
| ------------------------ | ------------------------------------------------------------------------------------------------------- |
| Field name               | `assistantDailyMessageLimit`                                                                            |
| Human-readable name      | Daily AI assistant message limit                                                                        |
| Type                     | `Int`                                                                                                   |
| Location                 | `Policy` model, top level                                                                               |
| Default                  | Database `@default(50)`                                                                                 |
| Nullable                 | No                                                                                                      |
| Allowed values           | **No validation exists in the policies module.**                                                        |
| Meaning                  | A daily message cap for the AI assistant.                                                               |
| Purpose                  | **Unverified in this scope.**                                                                           |
| Runtime effect           | **Not established by this module.** Not delivered to the Gateway. **Verified.**                         |
| Dependencies             | Conceptually paired with `assistantEnabled`.                                                            |
| Recommended value        | **No recommendation can be made through this module.**                                                  |
| Recommendation rationale | No exposed write path.                                                                                  |
| Trade-offs               | Not applicable here.                                                                                    |
| Verification             | **Verified** (existence, type, default, absence from policies-module paths). **Unverified** (consumer). |

### 3.10 Identity, relation, and timestamps

| Field            | Type           | Default            | Notes                                                                                                                                                                                                                               |
| ---------------- | -------------- | ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`             | `String`       | `@default(uuid())` | Primary key. Not exposed in `GatewayPolicyPayload`. **Verified.**                                                                                                                                                                   |
| `organizationId` | `String`       | none               | `@unique`; foreign key to `Organization`. The organization is identified from the JWT for Dashboard routes and from the Host / `serverId` for Gateway routes — **never** from a request body. **Verified.**                         |
| `organization`   | `Organization` | n/a                | Relation, `onDelete: Cascade`. **Verified.**                                                                                                                                                                                        |
| `createdAt`      | `DateTime`     | `@default(now())`  | Set once at creation. **Verified.**                                                                                                                                                                                                 |
| `updatedAt`      | `DateTime`     | `@updatedAt`       | Automatically updated on write. **This value is the policy version**: it is returned as `policyVersion` (ISO string) in the Gateway resolve response and by `GET /internal/gateway/policies/version/:organizationId`. **Verified.** |

The Policy model declares **no additional indexes** beyond the primary key and the `@unique` constraint on `organizationId`. It also declares **no database-level `CHECK` constraints**; all range enforcement is application-level Zod validation. **Verified.**

---

## 4. Nested JSON Configuration Reference

### 4.1 The Policy model contains no JSON fields

**Verified.** No field of `model Policy` is typed `Json`. There is therefore no nested JSON configuration object inside a policy.

This section documents the two structures that are nevertheless "nested" in shape: the scalar array `behaviorExcludedPaths`, and the JSON metadata of the audit record the policies service writes.

### 4.2 `behaviorExcludedPaths` — array structure

| Property             | Value                                                                                                                                                                        |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Container field      | `behaviorExcludedPaths`                                                                                                                                                      |
| Container type       | `String[]`                                                                                                                                                                   |
| Container default    | `[]` (database `@default([])` and `POLICY_DEFAULTS.behaviorExcludedPaths = []`)                                                                                              |
| Container max length | `100` items — error: _"behaviorExcludedPaths لا يزيد عن 100 مسار"_                                                                                                           |
| Uniqueness           | Enforced — error: _"behaviorExcludedPaths: فيه مسارات مكررة"_                                                                                                                |
| Comparison on diff   | Arrays are compared **by content, not by reference** in `diffPolicy()`, so sending the same list in a different request does not create a false change record. **Verified.** |

Per-item rules (each string in the array):

| Attribute           | Value                                                                                                                  |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| Data type           | `String`                                                                                                               |
| Trim                | `.trim()` is applied before the remaining checks                                                                       |
| Minimum length      | `1` — error: _"behaviorExcludedPaths: المسار فاضي"_                                                                    |
| Maximum length      | `200` — error: _"behaviorExcludedPaths: المسار أطول من 200 حرف"_                                                       |
| Format              | Must match `/^\/[^?#\s]*$/` — error: _"behaviorExcludedPaths: لازم مسار يبدأ بـ / من غير مسافات أو query أو fragment"_ |
| Wildcards           | **Not supported.** The source comment states literal paths only: _"مسارات حرفية فقط (مفيش wildcards)"_                 |
| Query strings       | Rejected by the regex (the `?` character is excluded)                                                                  |
| Fragments           | Rejected by the regex (the `#` character is excluded)                                                                  |
| Whitespace          | Rejected by the regex (`\s` is excluded)                                                                               |
| Leading character   | Must be `/`                                                                                                            |
| Trailing character  | The regex allows a trailing `/`; no rule forbids it                                                                    |
| Purpose             | To exclude specific literal paths from behavior tracking                                                               |
| Validation location | `policies.schema.ts`, `policyFieldsShape.behaviorExcludedPaths`                                                        |
| Runtime use         | **Unverified in this scope.** The policies module stores and delivers the array; it does not perform path matching.    |
| Recommendation      | Add only literal paths you can name exactly. If you need pattern matching, this field cannot express it.               |

### 4.3 Audit-record JSON written by the policies service

This is **not** policy configuration. It is the `Notification.metadata` JSON written on every successful policy change, and it is documented here because it is the only JSON structure the policies module produces.

**Verified** (`policies.service.ts`, `applyPatch()`; `model Notification`):

| Nested key        | Type                                    | Value                                                      |
| ----------------- | --------------------------------------- | ---------------------------------------------------------- |
| `action`          | `string`                                | `"update"` or `"reset"`                                    |
| `changedByUserId` | `string \| null`                        | The acting user's id, or `null` when no actor was supplied |
| `changedByEmail`  | `string \| null`                        | The acting user's email, or `null`                         |
| `changes`         | `array`                                 | One entry per actually-changed field                       |
| `changes[].field` | `string`                                | One of `POLICY_EDITABLE_FIELDS`                            |
| `changes[].from`  | `number \| boolean \| string[] \| null` | Previous value                                             |
| `changes[].to`    | `number \| boolean \| string[] \| null` | New value                                                  |

The notification row itself uses:

| Field            | Value                                                                                                                  |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `type`           | `POLICY_CHANGED` (from `enum NotificationType`)                                                                        |
| `severity`       | `2` (hardcoded in the service)                                                                                         |
| `title`          | _"تمت إعادة إعدادات الحماية للافتراضي"_ for a reset, _"تم تعديل إعدادات الحماية"_ for an update                        |
| `message`        | Arabic sentence naming the acting email (when available), the action, and the comma-joined list of changed field names |
| `organizationId` | The organization whose policy changed                                                                                  |

**Important behavior:** the notification is created **inside the same transaction** as the policy update, so a policy change and its audit record commit or roll back together. **Verified.** No notification is created when there is no actual change. **Verified.**

---

## 5. Enums and Allowed Values

### 5.1 The Policy model uses no enums

**Verified.** Every Policy field is a scalar, a scalar array, or a relation. There is no `enum`-typed column on `Policy`.

The enums below are the only ones the policies module touches, and they appear in the **Gateway resolve response**, not in the policy itself.

### 5.2 `ServerMode`

Source: `schema.prisma`, `enum ServerMode`.

| Value          | Established meaning                                                                                                           |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `PROTECT`      | **Not established by the inspected files.** The policies module selects and forwards `Server.mode`; it does not interpret it. |
| `MONITOR_ONLY` | **Not established by the inspected files.** Same as above.                                                                    |

This matters for configuration: **there is no monitoring-mode field on `Policy`.** `ServerMode` is a field of the `Server` model, and the policies module only passes it through in the Gateway resolve response. See Section 9.4.

### 5.3 `ServerSetupMode`

Source: `schema.prisma`, `enum ServerSetupMode`.

| Value    | Established meaning                                                                                                                                           |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ORIGIN` | The schema comment states: _"DNS + CNAME/TXT + Origin Probe"_ — the traditional DNS/origin path. **Verified (schema comment).**                               |
| `GUARD`  | The schema comment states: _"Agent / نفق — من غير مسار الأورجن التقليدي"_ — Agent/tunnel, without the traditional origin path. **Verified (schema comment).** |

The policies module forwards `setupMode` and treats `originIp` as nullable in `GUARD` mode, with the source comment: _"null في وضع GUARD — الـ Gateway لازم يتحمل غياب الأصل"_ — in GUARD mode `originIp` is null and the Gateway must tolerate the absent origin. **Verified.**

### 5.4 `ServerStatus`

Source: `schema.prisma`, `enum ServerStatus`. Values: `PENDING`, `ONLINE`, `DEGRADED`, `OFFLINE`, `MAINTENANCE`.

**The policies module does not interpret these values.** It forwards `Server.status` in the resolve response and performs **no** status-based rejection. **Verified.** The only server-related rejections in `buildResolveResult()` are a missing server (`404 SERVER_NOT_FOUND`) and an inactive organization (`403 ORGANIZATION_INACTIVE`).

### 5.5 `NotificationType.POLICY_CHANGED`

Source: `schema.prisma`, `enum NotificationType`. The policies service writes only this one value. **Verified.**

### 5.6 Numeric ranges

These are the complete set of ranges enforced by the policies module. **Verified.** No range exists that is not listed here.

| Field                                  | Min | Max                 | Integer required                       |
| -------------------------------------- | --- | ------------------- | -------------------------------------- |
| `allowMaxScore`                        | 0   | 99                  | Yes                                    |
| `rateLimitMaxScore`                    | 0   | 99                  | Yes                                    |
| `challengeMaxScore`                    | 0   | 99                  | Yes                                    |
| `passTokenTtlMinutes`                  | 1   | 1440                | Yes                                    |
| `rateLimitRequests`                    | 1   | 100000              | Yes                                    |
| `rateLimitWindowSec`                   | 1   | 3600                | Yes                                    |
| `maxRequestsPerIp`                     | 1   | 1000000             | Yes                                    |
| `maxRequestsWindowSec`                 | 1   | 3600                | Yes                                    |
| `maxServerRps`                         | 1   | 1000000 (or `null`) | Yes                                    |
| `capacityWarnPercent`                  | 1   | 100                 | Yes                                    |
| `autoBanAfterFails`                    | 1   | 20                  | Yes                                    |
| `temporaryBanMinutes`                  | 1   | 10080               | Yes                                    |
| `permanentBanScore`                    | 1   | 10                  | Yes                                    |
| `behaviorRetentionDays`                | 1   | 365                 | Yes                                    |
| `behaviorSampleRate`                   | 0   | 100                 | **Yes** (DB type is `Float` — see 3.8) |
| `behaviorExcludedPaths` (array length) | 0   | 100                 | n/a                                    |
| `behaviorExcludedPaths` (item length)  | 1   | 200                 | n/a                                    |

For the four non-editable configuration fields (`advancedBanMinutes`, `enableSurgeDetection`, `assistantEnabled`, `assistantDailyMessageLimit`), **no explicit range was established by the inspected implementation**.

---

## 6. Defaults and Fallbacks

### 6.1 Three distinct default layers

| Layer                   | Where it lives                                            | When it applies                                                                                                                                                                                               |
| ----------------------- | --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Database default**    | Prisma `@default(...)` on `model Policy`                  | Applied by the database when the policies service creates a new policy row (`ensurePolicy` → `createMany` with only `organizationId`). This is the **effective initial value** of every policy. **Verified.** |
| **Application default** | `POLICY_DEFAULTS` in `policies.schema.ts`                 | Used **only** by `GET /api/policies/defaults` and by `POST /api/policies/me/reset`. It is **not** used when creating a new policy. **Verified.**                                                              |
| **Runtime fallback**    | `resolveEffectiveMaxServerRps()` in `policies.service.ts` | Applied when computing the derived server ceiling returned to the Gateway. Applies to `maxServerRps` only. **Verified.**                                                                                      |

### 6.2 Database defaults vs application defaults — current alignment

All 24 editable fields currently match between `schema.prisma` `@default` and `POLICY_DEFAULTS`. **Verified field by field.** The schema file states the requirement: _"لازم تطابق @default في schema.prisma"_ — it must match the `@default` in `schema.prisma`.

Two alignment notes:

- `maxServerRps`: the database column has **no `@default`** and is nullable, so the initial value is `null`. `POLICY_DEFAULTS.maxServerRps` is explicitly `null`. These agree. **Verified.**
- `behaviorSampleRate`: the database default is `1.0` (`Float`) and the application default is `1`. These are numerically equal. **Verified.**

If these two constants ever diverge, the **database default wins for new policies** and the **application default wins for reset**. That is a consequence of the implementation, not a hypothetical. **Verified.**

### 6.3 The `effectiveMaxServerRps` fallback chain

`resolveEffectiveMaxServerRps(policyMax, server)` returns the first non-null value in this exact order. **Verified** (`policies.service.ts`):

1. `policy.maxServerRps` — the organization's own ceiling, if set.
2. `server.maxRequestsPerSecond` — the Origin Probe capacity value.
3. `server.safeRequestsPerSecond` — the safe RPS value.
4. `server.estimatedMaxRps` — the Agent estimate (relevant for `GUARD` servers).
5. `null` — no ceiling.

The source comment describes the priority as: _"سياسة الشركة أولاً، ثم سعة الـ Probe، ثم تقديرات الـ Agent (GUARD)"_ — company policy first, then Probe capacity, then Agent estimates.

The returned value is placed in `GatewayResolveResult.effectiveMaxServerRps`. The schema file documents it as _"السقف الفعلي للسيرفر كله (طلب/ثانية)"_ — the effective ceiling for the whole server, in requests per second — with `null` meaning no ceiling.

### 6.4 Defaults for the four non-editable configuration fields

| Field                        | Database default | Application default                      | Delivered to Gateway |
| ---------------------------- | ---------------- | ---------------------------------------- | -------------------- |
| `advancedBanMinutes`         | `1440`           | **None** — absent from `POLICY_DEFAULTS` | No                   |
| `enableSurgeDetection`       | `true`           | **None**                                 | No                   |
| `assistantEnabled`           | `false`          | **None**                                 | No                   |
| `assistantDailyMessageLimit` | `50`             | **None**                                 | No                   |

**Verified.** A reset cannot restore these fields, because reset only iterates over `POLICY_EDITABLE_FIELDS`.

### 6.5 Policy version and cache invalidation

`policyVersion` is `Policy.updatedAt` serialized as an ISO string. **Verified.**

Two consequences, both **Verified**:

- A PATCH that produces **no actual change** performs **no database write**, so `updatedAt` does not move and `policyVersion` does not change. The response message is _"لا يوجد تغيير: القيم المبعوتة مطابقة للإعدادات الحالية"_.
- Every Gateway response carries `Cache-Control: no-store`, set by an `onRequest` hook on the internal routes. The schema file states that the Gateway keeps its own cache and compares `policyVersion` to decide when to refresh.

---

## 7. Field Dependencies and Interactions

### 7.1 Enforced cross-field rules

These are the **only** cross-field rules the policies module enforces. They come from `findPolicyViolations()` in `policies.schema.ts` and are applied twice: once by Zod on the submitted patch, and once by the service on the **merged** values. **Verified.**

| #   | Rule                                                                                | Violation path      | Message                                                                                                                                     |
| --- | ----------------------------------------------------------------------------------- | ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | `allowMaxScore <= rateLimitMaxScore`                                                | `allowMaxScore`     | _"allowMaxScore يجب أن يكون أقل من أو يساوي rateLimitMaxScore"_                                                                             |
| 2   | `rateLimitMaxScore <= challengeMaxScore`                                            | `rateLimitMaxScore` | _"rateLimitMaxScore يجب أن يكون أقل من أو يساوي challengeMaxScore"_                                                                         |
| 3   | `allowMaxScore <= challengeMaxScore`                                                | `allowMaxScore`     | _"allowMaxScore يجب أن يكون أقل من أو يساوي challengeMaxScore"_                                                                             |
| 4   | `maxRequestsPerIp / maxRequestsWindowSec >= rateLimitRequests / rateLimitWindowSec` | `maxRequestsPerIp`  | _"الحد الأقصى للطلبات (maxRequestsPerIp / maxRequestsWindowSec) يجب ألا يقل عن حد الـ Rate Limit (rateLimitRequests / rateLimitWindowSec)"_ |

#### Rule 4 in detail

The comparison is between two derived rates:

```
softRps = rateLimitRequests / rateLimitWindowSec
hardRps = maxRequestsPerIp  / maxRequestsWindowSec
```

The rule requires `hardRps >= softRps`. The source comment gives the reason: _"وإلا الـ Rate Limit الناعم عمره ما هيتطبق قبل الحظر"_ — otherwise the soft rate limit would never apply before the ban.

With the shipped defaults: `softRps = 30/60 = 0.5`, `hardRps = 300/60 = 5`. `5 >= 0.5`, so the defaults satisfy the rule. **Verified.**

Note that the check uses **rates**, not raw counts. Setting `rateLimitRequests = 100` with `rateLimitWindowSec = 10` yields `softRps = 10`, which requires `hardRps >= 10` — for example `maxRequestsPerIp = 600` with `maxRequestsWindowSec = 60`. **Verified arithmetic.**

#### Where each rule is evaluated

| Stage                                     | Input                                   | Effect                                                                       |
| ----------------------------------------- | --------------------------------------- | ---------------------------------------------------------------------------- |
| Zod `superRefine` on `updatePolicySchema` | The submitted patch only                | A rule fires only if **both** of its fields are present in the patch         |
| Service `applyPatch()`                    | The **merged** values (current + patch) | Every rule is evaluated, because all fields are always defined after merging |

**Practical consequence, Verified:** a PATCH that changes only `allowMaxScore` to a value above the stored `rateLimitMaxScore` passes Zod and is then rejected by the service with `400 INVALID_POLICY`. The response `message` is the **first** violation's message, and `details` contains the full violation array.

### 7.2 Verified interactions

| Fields                                                                                                  | Interaction                                                                                                  | Status                                                   |
| ------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------- |
| `allowMaxScore`, `rateLimitMaxScore`, `challengeMaxScore`                                               | Must be non-decreasing in that order. The ordering is enforced; the band semantics are not established here. | **Verified** (ordering) / **Unverified** (band behavior) |
| `rateLimitRequests`, `rateLimitWindowSec`, `maxRequestsPerIp`, `maxRequestsWindowSec`                   | Hard rate must be `>=` soft rate.                                                                            | **Verified**                                             |
| `maxServerRps`, `Server.maxRequestsPerSecond`, `Server.safeRequestsPerSecond`, `Server.estimatedMaxRps` | Fallback chain producing `effectiveMaxServerRps`.                                                            | **Verified**                                             |
| `Policy.updatedAt`                                                                                      | Becomes `policyVersion` for Gateway cache invalidation.                                                      | **Verified**                                             |
| `organizationId`                                                                                        | Uniquely identifies the policy; cascades on organization delete.                                             | **Verified**                                             |
| `enableJsChallenge`, `challengeAllVisitors`, `passTokenTtlMinutes`                                      | Stored and delivered together; **no** rule connects them.                                                    | **Verified** (no rule)                                   |

### 7.3 Interactions by name only — not established

The following groupings are suggested by the schema file's own comments and field names, but the policies module enforces **no** rule between them and implements **no** behavior for them. They are **Unverified** in this scope.

| Grouping           | Fields                                                                                                    | What is not established                                                                                                                    |
| ------------------ | --------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| Challenge group    | `enableJsChallenge`, `challengeAllVisitors`, `passTokenTtlMinutes`                                        | Whether `challengeAllVisitors` has any effect when `enableJsChallenge` is `false`; whether a pass token is issued only by the JS challenge |
| Ban group          | `autoBanAfterFails`, `temporaryBanMinutes`, `advancedBanMinutes`, `permanentBanScore`, `banOnMaxRequests` | Which ban duration applies to which trigger; whether `advancedBanMinutes` is used at all                                                   |
| Reputation linkage | `permanentBanScore` ↔ `ReputationEntry.score`                                                             | The comment establishes the `1`–`10` range correspondence only. The comparison operator and the ban action are not established             |
| AI group           | `enableAiAnomaly`, `enableSurgeDetection`                                                                 | Whether the AI anomaly flag is consulted at all; `enableSurgeDetection` is not even delivered to the Gateway by this module                |
| Behavior group     | `enableBehaviorTracking` + the six other behavior fields                                                  | Whether the other six are ignored when the master switch is `false`                                                                        |
| Capacity group     | `capacityWarnPercent`, `maxServerRps`, `effectiveMaxServerRps`                                            | Whether the warning percentage is evaluated against the effective ceiling                                                                  |

### 7.4 No interaction exists where you might expect one

- There is **no** rule tying `passTokenTtlMinutes` to `challengeMaxScore`.
- There is **no** rule tying `autoBanAfterFails` to `permanentBanScore`.
- There is **no** rule requiring `enableBehaviorTracking = true` before the other behavior fields can be set.
- There is **no** rule requiring `enableJsChallenge = true` before `challengeAllVisitors` can be set.
- There is **no** rule relating `capacityWarnPercent` to `maxServerRps`.

**Verified** — `findPolicyViolations()` contains exactly the four rules in Section 7.1.

---

## 8. Recommended Values

### 8.1 How to read this section

Every value in this section is a **Recommendation**, not a product default. Product defaults are listed in Section 3 and Section 6. Where a recommendation equals the default, that is stated explicitly.

**A critical limitation applies to every recommendation here:** this document's scope is the Prisma schema and the Backend policies module only. Those sources establish what a value _is stored as_, _validated against_, and _delivered as_. They do **not** establish what the Gateway does with it. Every trade-off below is therefore framed in terms of the semantics implied by the field names, the validation ranges, and the source comments — not in terms of verified enforcement behavior.

### 8.2 General recommendations

| Field                    | Default | Recommendation                                                               | Rationale                                                                    | Trade-off                                                              |
| ------------------------ | ------- | ---------------------------------------------------------------------------- | ---------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| `allowMaxScore`          | `30`    | Keep `30`                                                                    | Shipped default; no evidence in scope supports another value for general use | Lower → more traffic leaves the lowest band; higher → less             |
| `rateLimitMaxScore`      | `60`    | Keep `60`                                                                    | Shipped default; consistent with the enforced ordering rule                  | Same directional trade-off, one band up                                |
| `challengeMaxScore`      | `80`    | Keep `80`; avoid `99`                                                        | Shipped default; `99` leaves only score `100` above the challenge band       | Lower → wider top band; higher → narrower                              |
| `enableJsChallenge`      | `true`  | Keep `true`                                                                  | Shipped default; disabling a security capability should follow observation   | Disabling removes a verification capability                            |
| `challengeAllVisitors`   | `true`  | Keep `true`                                                                  | Shipped default                                                              | `true` may add friction for legitimate visitors (unverified magnitude) |
| `passTokenTtlMinutes`    | `60`    | Keep `60`                                                                    | Shipped default, comfortably inside `1`–`1440`                               | Short → more re-verification; long → longer trust window               |
| `rateLimitRequests`      | `30`    | Keep `30`, then tune to observed traffic                                     | Shipped default; correct value is traffic-dependent                          | Lower → more restriction; raising may require raising the hard cap     |
| `rateLimitWindowSec`     | `60`    | Keep `60`                                                                    | Shipped default                                                              | Shorter window → higher effective per-second restriction               |
| `maxRequestsPerIp`       | `300`   | Keep `300`                                                                   | Shipped default; satisfies the hard-vs-soft rule (`5 >= 0.5`)                | Cannot go below the soft rate — that is rejected                       |
| `maxRequestsWindowSec`   | `60`    | Keep `60`                                                                    | Shipped default                                                              | Same direction as `maxRequestsPerIp`                                   |
| `banOnMaxRequests`       | `true`  | Keep `true`; temporarily `false` only during a deliberate observation period | The field exists precisely to make banning optional                          | `false` removes an automatic escalation path                           |
| `maxServerRps`           | `null`  | Keep `null` unless you must cap below measured capacity                      | `null` preserves the server-derived fallback chain                           | A value overrides every server-derived estimate                        |
| `capacityWarnPercent`    | `80`    | Keep `80`                                                                    | Shipped default, inside `1`–`100`                                            | Lower → earlier warnings; higher → risk of missing pressure            |
| `autoBanAfterFails`      | `2`     | Keep `2`; consider `3`–`5` only if you observe false escalations             | Shipped default, inside `1`–`20`                                             | Lower → faster escalation; higher → slower                             |
| `temporaryBanMinutes`    | `120`   | Keep `120`                                                                   | Shipped default, well inside `1`–`10080`                                     | Shorter → faster recovery, less deterrence                             |
| `permanentBanScore`      | `9`     | Keep `9`                                                                     | Shipped default, near the top of the documented `1`–`10` reputation range    | Lower → permanent bans easier to reach                                 |
| `enableAiAnomaly`        | `true`  | Keep `true`                                                                  | Shipped default                                                              | Disabling removes an anomaly signal source                             |
| `enableBehaviorTracking` | `false` | Keep `false` unless you have decided to enable it                            | Shipped opt-in default                                                       | `true` enables behavior data collection                                |
| `behaviorRetentionDays`  | `30`    | Keep `30`, or lower for stricter retention requirements                      | Shipped default; retention is organization-specific                          | Longer → more history, more storage/privacy exposure                   |
| `behaviorSampleRate`     | `1`     | Keep `1`; do not attempt a fractional value                                  | Shipped default; fractional values are rejected by validation                | Unit is unverified — confirm before changing                           |
| `behaviorExcludedPaths`  | `[]`    | Add literal paths that carry sensitive or non-representative traffic         | Only literal paths are accepted; no wildcards                                | Longer list → less coverage                                            |
| `behaviorCollectMouse`   | `false` | Keep `false` unless specifically needed and privacy-reviewed                 | Shipped default; more intrusive data category                                | `true` adds a data category                                            |
| `behaviorRequireConsent` | `false` | Set per your legal/privacy requirements                                      | This is a compliance decision, not a technical one                           | `true` may reduce collected data                                       |
| `behaviorUseBeacon`      | `true`  | Keep `true`                                                                  | Shipped default                                                              | Transport difference is not established in scope                       |

### 8.3 Where this document refuses to recommend a number

| Field                                                   | Why no recommendation                                                                                                                  |
| ------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `advancedBanMinutes`                                    | Not editable through this module; no consumer inspected                                                                                |
| `enableSurgeDetection`                                  | Not editable through this module; not delivered to the Gateway by this module                                                          |
| `assistantEnabled`                                      | Not editable through this module                                                                                                       |
| `assistantDailyMessageLimit`                            | Not editable through this module                                                                                                       |
| `behaviorSampleRate` (any value other than the default) | The unit is not established by the inspected implementation; `0`–`100` suggests percentage while the `1.0` default suggests a fraction |

---

## 9. Configuration Profiles

### 9.1 How these profiles are constructed

These profiles use **only** the 24 editable policy fields and **only** values inside the validated ranges. They are **not** built-in presets — the application implements no profile system. **Verified: no preset or profile mechanism exists in the policies module.** They are documented recommendations.

### 9.2 Conservative profile

**Goal:** fewer false positives, minimal disruption.

| Field                    | Value   | Why                                                |
| ------------------------ | ------- | -------------------------------------------------- |
| `allowMaxScore`          | `40`    | Raises the lowest band so more traffic stays in it |
| `rateLimitMaxScore`      | `70`    | Keeps ordering valid (`40 <= 70 <= 90`)            |
| `challengeMaxScore`      | `90`    | Keeps the top band narrow; `90 <= 99` is valid     |
| `enableJsChallenge`      | `true`  | Keeps verification available                       |
| `challengeAllVisitors`   | `false` | Avoids unconditional friction for all visitors     |
| `passTokenTtlMinutes`    | `1440`  | The maximum allowed TTL reduces re-verification    |
| `rateLimitRequests`      | `60`    | Doubles the soft allowance                         |
| `rateLimitWindowSec`     | `60`    | Unchanged                                          |
| `maxRequestsPerIp`       | `600`   | Keeps `hardRps (10) >= softRps (1)`                |
| `maxRequestsWindowSec`   | `60`    | Unchanged                                          |
| `banOnMaxRequests`       | `false` | Removes automatic ban on hard-cap breach           |
| `maxServerRps`           | `null`  | Preserves server-derived ceiling                   |
| `capacityWarnPercent`    | `90`    | Warns later                                        |
| `autoBanAfterFails`      | `5`     | Slower escalation                                  |
| `temporaryBanMinutes`    | `30`    | Shorter lockout for misclassified visitors         |
| `permanentBanScore`      | `10`    | Permanent ban hardest to reach                     |
| `enableAiAnomaly`        | `true`  | Keeps the signal source                            |
| `enableBehaviorTracking` | `false` | Unchanged from default                             |

**Validation check (Verified against the rules):** `40 <= 70 <= 90` ✓. `softRps = 60/60 = 1`, `hardRps = 600/60 = 10`, `10 >= 1` ✓. All values are inside the per-field ranges ✓.

**Trade-offs:** more traffic passes with less scrutiny; slower escalation; longer pass-token trust window.

**Prerequisites:** none beyond the ability to PATCH the policy.

**What to monitor after applying:** whether the top band is reached at all; whether hard-cap breaches occur without a ban (since `banOnMaxRequests` is `false`); whether the longer pass-token TTL is acceptable for your risk posture.

### 9.3 Balanced profile

**Goal:** the shipped defaults. This profile is the recommended starting point for normal usage.

| Field                    | Value   |
| ------------------------ | ------- |
| `allowMaxScore`          | `30`    |
| `rateLimitMaxScore`      | `60`    |
| `challengeMaxScore`      | `80`    |
| `enableJsChallenge`      | `true`  |
| `challengeAllVisitors`   | `true`  |
| `passTokenTtlMinutes`    | `60`    |
| `rateLimitRequests`      | `30`    |
| `rateLimitWindowSec`     | `60`    |
| `maxRequestsPerIp`       | `300`   |
| `maxRequestsWindowSec`   | `60`    |
| `banOnMaxRequests`       | `true`  |
| `maxServerRps`           | `null`  |
| `capacityWarnPercent`    | `80`    |
| `autoBanAfterFails`      | `2`     |
| `temporaryBanMinutes`    | `120`   |
| `permanentBanScore`      | `9`     |
| `enableAiAnomaly`        | `true`  |
| `enableBehaviorTracking` | `false` |
| `behaviorRetentionDays`  | `30`    |
| `behaviorSampleRate`     | `1`     |
| `behaviorExcludedPaths`  | `[]`    |
| `behaviorCollectMouse`   | `false` |
| `behaviorRequireConsent` | `false` |
| `behaviorUseBeacon`      | `true`  |

**Why:** these are the exact database defaults that a newly created policy receives, and they satisfy every enforced cross-field rule. **Verified.**

**Trade-offs:** none relative to a fresh policy — this is the baseline.

**Prerequisites:** none.

**What to monitor:** your actual traffic distribution before changing any threshold.

### 9.4 Monitoring profile — cannot be constructed from policy fields

**Finding (Verified):** there is **no** policy field that expresses a non-enforcing or observation-only mode. The policies module contains no such field, and `POLICY_EDITABLE_FIELDS` contains no such field.

The closest concept in the inspected sources is `ServerMode.MONITOR_ONLY`, which is a field of the **`Server`** model, not of `Policy`. The policies module forwards `Server.mode` in the Gateway resolve response but does not interpret it. **Verified.**

Therefore:

- A "Monitoring" **policy** profile **cannot** be constructed from policy fields. This document does not invent one.
- Whether `ServerMode.MONITOR_ONLY` produces observation-only behavior is **not established by this document's sources**. It is addressed in `concepts.md` only to the extent the Gateway implementation establishes it.
- The nearest policy-level approximation to "observe before enforcing" is `banOnMaxRequests = false` combined with `autoBanAfterFails = 20` (the maximum). This reduces automatic escalation but is **not** a monitoring mode, and this document does not claim it is one.

### 9.5 Strict profile

**Goal:** more aggressive enforcement, accepting a higher possibility of affecting legitimate traffic.

| Field                    | Value      | Why                                                   |
| ------------------------ | ---------- | ----------------------------------------------------- |
| `allowMaxScore`          | `20`       | Narrows the lowest band                               |
| `rateLimitMaxScore`      | `45`       | Keeps ordering valid (`20 <= 45 <= 70`)               |
| `challengeMaxScore`      | `70`       | Widens the top band; `70 <= 99` is valid              |
| `enableJsChallenge`      | `true`     | Unchanged                                             |
| `challengeAllVisitors`   | `true`     | Unchanged                                             |
| `passTokenTtlMinutes`    | `15`       | Shorter trust window; `15 >= 1` is valid              |
| `rateLimitRequests`      | `15`       | Halves the soft allowance                             |
| `rateLimitWindowSec`     | `60`       | Unchanged                                             |
| `maxRequestsPerIp`       | `150`      | Keeps `hardRps (2.5) >= softRps (0.25)`               |
| `maxRequestsWindowSec`   | `60`       | Unchanged                                             |
| `banOnMaxRequests`       | `true`     | Keeps automatic ban                                   |
| `maxServerRps`           | _See note_ | Do not set a value without measured capacity data     |
| `capacityWarnPercent`    | `60`       | Warns earlier                                         |
| `autoBanAfterFails`      | `1`        | Fastest escalation; `1` is the minimum                |
| `temporaryBanMinutes`    | `1440`     | Longer lockout; `1440 <= 10080` is valid              |
| `permanentBanScore`      | `7`        | Permanent ban easier to reach; `7` is inside `1`–`10` |
| `enableAiAnomaly`        | `true`     | Unchanged                                             |
| `enableBehaviorTracking` | `false`    | Unchanged — see the note below                        |

**Validation check (Verified against the rules):** `20 <= 45 <= 70` ✓. `softRps = 15/60 = 0.25`, `hardRps = 150/60 = 2.5`, `2.5 >= 0.25` ✓. All values are inside the per-field ranges ✓.

**Trade-offs:** a higher possibility of affecting legitimate visitors; faster escalation; longer lockouts; more frequent re-verification.

**Prerequisites:** you should already have observed your traffic under the Balanced profile. Applying Strict without baseline observation makes it hard to attribute any change in visitor experience to a specific field.

**What to monitor after applying:** legitimate-visitor impact, escalation frequency, and whether the top band is reached more often than expected.

**Note on `maxServerRps`:** this document deliberately does **not** propose a number. A value overrides every server-derived capacity estimate, and no inspected source establishes your server's real capacity. Setting it without measurement risks throttling legitimate traffic. This is an evidence limitation, not an oversight.

**Note on behavior tracking:** enabling `enableBehaviorTracking` is **not** part of the Strict profile. Behavior tracking is a data-collection decision with privacy implications, not a strictness setting, and its effect on security decisions is not established by this document's sources.

---

## 10. Validation and Error Handling

### 10.1 Endpoints

**Dashboard routes** — prefix `/api/policies`, JWT authentication:

| Method  | Path        | Authorization               | Purpose                                                             |
| ------- | ----------- | --------------------------- | ------------------------------------------------------------------- |
| `GET`   | `/defaults` | Any authenticated user      | Returns `POLICY_DEFAULTS`                                           |
| `GET`   | `/me`       | Any authenticated user      | Returns the organization's `Policy` row (created lazily if missing) |
| `PATCH` | `/me`       | `OWNER`, `ADMIN`, `ANALYST` | Partial update                                                      |
| `POST`  | `/me/reset` | `OWNER`, `ADMIN`, `ANALYST` | Reset all or selected fields to `POLICY_DEFAULTS`                   |

`POLICY_EDIT_ROLES = ['OWNER', 'ADMIN', 'ANALYST']`. `VIEWER` is read-only. **Verified.**

**Gateway routes** — prefix `/internal/gateway`, `X-Gateway-Key` authentication, `Cache-Control: no-store` on every response:

| Method | Path                                | Purpose                                               |
| ------ | ----------------------------------- | ----------------------------------------------------- |
| `GET`  | `/policies/resolve?host=...`        | Host → server + organization + policy in one response |
| `GET`  | `/policies/by-server/:serverId`     | Same result, by server id                             |
| `GET`  | `/policies/by-org/:organizationId`  | Policy only, no server data                           |
| `GET`  | `/policies/version/:organizationId` | Lightweight `{ organizationId, policyVersion }`       |

**Verified.**

### 10.2 Validation layers

| Layer                              | What it checks                                                | Failure response                                                                                                                                               |
| ---------------------------------- | ------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Zod field validation**           | Type, integer-ness, min/max, boolean, array item rules        | `400 VALIDATION_ERROR` with an `errors` array of `{ field, message }`                                                                                          |
| **Zod `.strict()`**                | Unknown fields in the body                                    | `400 VALIDATION_ERROR` — the field is **rejected**, not silently dropped. The source comment: _"حقل غير معروف = 400 (بدل ما يتشال بصمت ويبان إن التعديل نجح)"_ |
| **Zod `.refine()`**                | At least one field in a PATCH body                            | `400 VALIDATION_ERROR` — _"يجب إرسال حقل واحد على الأقل للتعديل"_                                                                                              |
| **Zod `superRefine()`**            | Cross-field rules on the submitted patch                      | `400 VALIDATION_ERROR`                                                                                                                                         |
| **Service cross-field validation** | Cross-field rules on the **merged** values                    | `400 INVALID_POLICY` with `details` = the full violation array                                                                                                 |
| **Service / Prisma**               | Organization existence, server existence, organization active | `404` / `403`                                                                                                                                                  |
| **Service / Prisma**               | Serialization conflict                                        | `409 CONFLICT` after 3 attempts                                                                                                                                |

**Verified.**

### 10.3 Error codes

| Code                     | Status | Cause                                                   | Source                |
| ------------------------ | ------ | ------------------------------------------------------- | --------------------- |
| `VALIDATION_ERROR`       | `400`  | Zod parse failure on body, query, or params             | `policies.routes.ts`  |
| `INVALID_POLICY`         | `400`  | One or more cross-field violations on the merged values | `policies.service.ts` |
| `ORGANIZATION_NOT_FOUND` | `404`  | Prisma `P2003` — the `organizationId` does not exist    | `policies.service.ts` |
| `SERVER_NOT_FOUND`       | `404`  | No server matches the host or `serverId`                | `policies.service.ts` |
| `ORGANIZATION_INACTIVE`  | `403`  | `Server.organization.isActive` is `false`               | `policies.service.ts` |
| `CONFLICT`               | `409`  | Prisma `P2034` after 3 serialization attempts           | `policies.service.ts` |
| `INTERNAL_ERROR`         | `500`  | Any other error; internal details are not exposed       | `policies.routes.ts`  |

**Verified.**

### 10.4 Error response shapes

**Validation error:**

```json
{
  "success": false,
  "code": "VALIDATION_ERROR",
  "message": "بيانات تعديل الـ Policy غير صالحة",
  "errors": [
    { "field": "allowMaxScore", "message": "allowMaxScore لا يزيد عن 99" }
  ]
}
```

`field` is `issue.path` joined with `.`, or `"(body)"` when the path is empty. **Verified.**

**Cross-field violation:**

```json
{
  "success": false,
  "code": "INVALID_POLICY",
  "message": "allowMaxScore يجب أن يكون أقل من أو يساوي rateLimitMaxScore",
  "details": [{ "path": "allowMaxScore", "message": "..." }]
}
```

`message` is `violations[0].message`; `details` contains all violations. **Verified.**

### 10.5 Concurrency

Policy mutations run inside a transaction with `isolationLevel: Serializable`. On Prisma error `P2034`, the service retries up to `MAX_ATTEMPTS = 3`; if all attempts fail it returns `409 CONFLICT` with the message _"حصل تعارض أثناء حفظ الإعدادات، حاول مرة أخرى"_. The stated purpose is to prevent two concurrent edits from each passing validation individually while jointly breaking the ordering rules. **Verified.**

### 10.6 Reset semantics

`POST /api/policies/me/reset` requires `confirm: true` (a literal `true`). An optional `fields` array must contain only values from `POLICY_EDITABLE_FIELDS`, at least one, at most all 24. The body is `.strict()`. **Verified.**

Reset builds a patch from `POLICY_DEFAULTS` for the selected fields (or all 24 when `fields` is omitted) and then runs the **same** `applyPatch()` path as an update — including full cross-field validation on the merged values. **Verified.**

**Important consequence (Verified):** a **partial reset can be rejected**. If the current state is valid but resetting only some fields to their defaults breaks an ordering rule, the service returns `400 INVALID_POLICY`. Example: with `allowMaxScore = 10`, `rateLimitMaxScore = 50`, `challengeMaxScore = 50` (a valid state), resetting only `rateLimitMaxScore` would set it to `60`, which exceeds `challengeMaxScore = 50` and is rejected. Resetting all fields, or resetting the dependent field as well, avoids this.

### 10.7 No-op updates

If the merged values equal the current values, `diffPolicy()` returns an empty array and the service returns early with the **existing** policy: no database write, no notification, and an unchanged `updatedAt` / `policyVersion`. The response message is _"لا يوجد تغيير: القيم المبعوتة مطابقة للإعدادات الحالية"_. **Verified.**

Array fields are compared **by content**, so re-sending an identical `behaviorExcludedPaths` list does not register a change. **Verified.**

---

## 11. Common Questions

**Q: What does `allowMaxScore` control?**
It is the upper boundary of the lowest risk band, stored as an integer from `0` to `99` with a default of `30`. This document establishes that it is stored, validated, ordered against the other two thresholds, and delivered to the Gateway. It does **not** establish what the Gateway does with it at request time.

**Q: What is the difference between `allowMaxScore`, `rateLimitMaxScore`, and `challengeMaxScore`?**
They are three ordered upper boundaries. The policies module enforces `allowMaxScore <= rateLimitMaxScore <= challengeMaxScore`, and caps `challengeMaxScore` at `99` so the band above it can never be configured away. The band _meanings_ are not established by this document's sources.

**Q: Why was my value rejected?**
The response tells you. `VALIDATION_ERROR` with an `errors` array means a field failed type, range, or format validation, or an unknown field was sent. `INVALID_POLICY` with `details` means a cross-field rule failed on the merged values — most often the threshold ordering or the hard-vs-soft rate rule.

**Q: I set `allowMaxScore` to 90 and got `INVALID_POLICY` even though 90 is within 0–99. Why?**
Because `90` exceeds your stored `rateLimitMaxScore`. The service validates the **merged** values, not just the field you sent. Raise `rateLimitMaxScore` and `challengeMaxScore` in the same request, or lower `allowMaxScore`.

**Q: Can I change `enableSurgeDetection`, `advancedBanMinutes`, `assistantEnabled`, or `assistantDailyMessageLimit` through the policy API?**
No. None of them is in `POLICY_EDITABLE_FIELDS`, and `updatePolicySchema` is `.strict()`, so a PATCH containing them returns `400 VALIDATION_ERROR`. They are also **not** included in the payload sent to the Gateway.

**Q: What happens if I disable `enableJsChallenge`?**
This document cannot say. The policies module stores and delivers the flag; it does not implement challenge behavior. Whether `challengeAllVisitors` still has any effect when `enableJsChallenge` is `false` is **not established** — no rule connects them.

**Q: What is the difference between `rateLimitRequests` and `maxRequestsPerIp`?**
Both are request counts, but they belong to different limit tiers: `rateLimitRequests` is the **soft** limit and `maxRequestsPerIp` is the **strict** limit. The module enforces that the strict rate (`maxRequestsPerIp / maxRequestsWindowSec`) is never below the soft rate (`rateLimitRequests / rateLimitWindowSec`) — otherwise the soft limit could never trigger before the strict one.

**Q: Which settings should be configured together?**
Three groups:

1. `allowMaxScore`, `rateLimitMaxScore`, `challengeMaxScore` — must be changed together if the new values would break the ordering.
2. `rateLimitRequests` + `rateLimitWindowSec` and `maxRequestsPerIp` + `maxRequestsWindowSec` — changing any one affects the hard-vs-soft rate rule.
3. `enableBehaviorTracking` with `behaviorRequireConsent`, `behaviorExcludedPaths`, `behaviorCollectMouse`, `behaviorRetentionDays` — review them together, because the module enforces no dependency between them.

**Q: Should I set `maxServerRps`?**
**Recommendation:** leave it `null` unless you have measured capacity and deliberately want to cap below it. `null` preserves the fallback chain `policy → Server.maxRequestsPerSecond → Server.safeRequestsPerSecond → Server.estimatedMaxRps`. Setting a value overrides all of them.

**Q: How do I clear `maxServerRps` back to "no company ceiling"?**
Send `null` explicitly — `PATCH /api/policies/me` with `{"maxServerRps": null}` — or use `POST /api/policies/me/reset` with `fields: ["maxServerRps"]`. Omitting the field entirely leaves the current value untouched.

**Q: Can I set `behaviorSampleRate` to `0.25`?**
No. Although the database column is a `Float`, the API validates it as an **integer** from `0` to `100`, so a fractional value is rejected. The unit of the value is also not established by the policies module.

**Q: Why can't I use a wildcard like `/admin/*` in `behaviorExcludedPaths`?**
The validation accepts only literal paths matching `/^\/[^?#\s]*$/`. Wildcards, query strings, fragments, and whitespace are all rejected. Each item must be `1`–`200` characters, the array may hold at most `100` items, and duplicates are rejected.

**Q: Is there a monitoring-only policy mode?**
No. There is no policy field that expresses observation-only behavior. `ServerMode.MONITOR_ONLY` exists on the **`Server`** model, not on `Policy`, and the policies module forwards it without interpreting it.

**Q: Who can change a policy?**
`OWNER`, `ADMIN`, and `ANALYST`. `VIEWER` can read `GET /me` and `GET /defaults` but cannot modify. The organization is always taken from the JWT for Dashboard routes, never from the request body.

**Q: Is every policy change recorded?**
Yes, when an actual change occurs. Each successful mutation writes a `POLICY_CHANGED` notification with `severity: 2` and JSON metadata containing the action, the acting user id and email, and the full `from`/`to` list. The notification is written in the **same transaction** as the policy update. No-op updates write nothing.

**Q: Does a policy change take effect immediately at the Gateway?**
This document establishes the mechanism, not the timing. `Policy.updatedAt` is exposed as `policyVersion`, and the Gateway resolve response carries it so the Gateway can detect a change. How quickly the Gateway polls or refreshes is **not established by this document's sources**.

**Q: What happens if a policy row does not exist yet?**
It is created on first access by `ensurePolicy()`, using the database `@default` values. The organization must exist, otherwise the request fails with `404 ORGANIZATION_NOT_FOUND`.

**Q: Can a partial reset fail?**
Yes. Reset runs the same cross-field validation as an update, on the merged values. Resetting a subset of fields to their defaults can break the threshold ordering or the hard-vs-soft rate rule, and the request is then rejected with `400 INVALID_POLICY`.

---

## 12. Limitations and Unverified Behavior

### 12.1 Not established by this document's sources

| Question                                                                                        | Status                                                                                                          |
| ----------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| What any policy value does at request time                                                      | **Unverified** — no Gateway file was inspected                                                                  |
| How the risk score is calculated                                                                | **Unverified here** — see `concepts.md`                                                                         |
| Which decision each risk band produces                                                          | **Unverified here** — see `concepts.md`                                                                         |
| The comparison operators applied to `allowMaxScore` / `rateLimitMaxScore` / `challengeMaxScore` | **Unverified here**                                                                                             |
| Whether `challengeAllVisitors` has any effect when `enableJsChallenge` is `false`               | **Unverified**                                                                                                  |
| Whether a pass token is issued only by the JS challenge                                         | **Unverified**                                                                                                  |
| Whether `permanentBanScore` uses `>=` or `>` against `ReputationEntry.score`                    | **Unverified**                                                                                                  |
| Which failures count toward `autoBanAfterFails`                                                 | **Unverified**                                                                                                  |
| Which ban duration applies to which trigger                                                     | **Unverified**                                                                                                  |
| Whether `advancedBanMinutes` is consumed anywhere                                               | **Unverified** — it is not delivered to the Gateway by this module                                              |
| Whether `enableSurgeDetection` is consumed anywhere                                             | **Unverified** — it is not delivered to the Gateway by this module                                              |
| Where `assistantEnabled` and `assistantDailyMessageLimit` are configured and consumed           | **Unverified**                                                                                                  |
| Whether `capacityWarnPercent` is evaluated, and against what                                    | **Unverified**                                                                                                  |
| Whether the six other behavior fields are ignored when `enableBehaviorTracking` is `false`      | **Unverified**                                                                                                  |
| The unit of `behaviorSampleRate`                                                                | **Unverified** — the `0`–`100` integer range and the `1.0` default are both consistent with different semantics |
| What `behaviorUseBeacon` changes                                                                | **Unverified**                                                                                                  |
| What `behaviorRequireConsent` changes in practice                                               | **Unverified**                                                                                                  |
| Whether `behaviorRetentionDays` is enforced by any process                                      | **Unverified**                                                                                                  |
| The meaning of `ServerMode.PROTECT` and `ServerMode.MONITOR_ONLY` at request time               | **Unverified** — the policies module forwards `Server.mode` without interpreting it                             |
| Whether `Server.status` affects Gateway behavior                                                | **Unverified** — the policies module performs no status check                                                   |
| How quickly the Gateway picks up a policy change                                                | **Unverified**                                                                                                  |
| Behavior when the AI service is unavailable                                                     | **Unverified**                                                                                                  |

### 12.2 Verified inconsistencies worth knowing

1. **`behaviorSampleRate` type mismatch.** The database column is `Float` with `@default(1.0)`, but the API validates it as an integer in `0`–`100`. Fractional values are rejected even though the column could store them. The unit is not established. **Verified inconsistency; unverified semantics.** This document does not propose a fix — it is a documentation-only task.

2. **Four configuration fields are unreachable through this module.** `advancedBanMinutes`, `enableSurgeDetection`, `assistantEnabled`, and `assistantDailyMessageLimit` exist in the database with defaults, but are absent from `POLICY_EDITABLE_FIELDS`, `POLICY_DEFAULTS`, `policyFieldsShape`, and `toPolicyValues()`. They can be neither edited nor reset through the policy API, and they are **not** included in the Gateway policy payload. **Verified.**

3. **A partial reset can fail validation.** Reset applies defaults to a subset of fields and then validates the merged result, so a subset that breaks an ordering rule is rejected. **Verified.**

4. **`POLICY_DEFAULTS` and `@default` are duplicated.** The same 24 values are maintained in two places. They currently match. If they diverge, new policies get the database default and resets apply the application default. **Verified.**

### 12.3 Scope confirmation

No Gateway, Frontend, AI Service, Agent, or other Backend module was inspected for this document. No policy-related repository-wide search was performed. The only Backend files read were the three files in `backend/src/modules/policies/` and the permitted sections of `backend/prisma/schema.prisma`.

---

## 13. Source Traceability

### 13.1 Prisma schema sections

| File                           | Section                                          | Why it was needed                                                                                    |
| ------------------------------ | ------------------------------------------------ | ---------------------------------------------------------------------------------------------------- |
| `backend/prisma/schema.prisma` | `enum ServerMode`                                | Values forwarded in the Gateway resolve response                                                     |
| `backend/prisma/schema.prisma` | `enum ServerSetupMode`                           | Values forwarded in the Gateway resolve response; `GUARD` explains nullable `originIp`               |
| `backend/prisma/schema.prisma` | `enum ServerStatus`                              | Values forwarded in the Gateway resolve response                                                     |
| `backend/prisma/schema.prisma` | `enum NotificationType`                          | `POLICY_CHANGED` is the audit type written by the policies service                                   |
| `backend/prisma/schema.prisma` | `model Organization`                             | The `policy Policy?` one-to-one relation and `isActive` (used for the `403` check)                   |
| `backend/prisma/schema.prisma` | `model Server`                                   | The exact columns selected by `SERVER_RESOLVE_SELECT` and consumed by `resolveEffectiveMaxServerRps` |
| `backend/prisma/schema.prisma` | `model Notification`                             | The audit record written on every policy change                                                      |
| `backend/prisma/schema.prisma` | `model Policy`                                   | The subject of this document                                                                         |
| `backend/prisma/schema.prisma` | `model ReputationEntry` (comment reference only) | The `permanentBanScore` validation comment refers to `ReputationEntry.score` as a `1`–`10` scale     |

### 13.2 Backend policies-module files

| File                                               | What it provided                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| -------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `backend/src/modules/policies/policies.schema.ts`  | `POLICY_EDITABLE_FIELDS` (24 fields), `POLICY_DEFAULTS`, `policyFieldsShape` (every range and message), `findPolicyViolations()` (the four cross-field rules), `updatePolicySchema`, `resetPolicySchema`, `normalizeHost()`, `hostSchema`, the Gateway param schemas, `GatewayPolicyPayload`, `GatewayResolveResult`                                                                                                                                |
| `backend/src/modules/policies/policies.service.ts` | `ensurePolicy()` lazy creation, `toPolicyValues()` (which defines exactly what the Gateway receives), `diffPolicy()`, `applyPatch()` (merge → validate → diff → write → notify), `runSerializable()` (Serializable + `P2034` retry), `resetPolicy()`, `resolveByHost()`, `resolveByServerId()`, `getGatewayPolicy()`, `getPolicyVersion()`, `buildResolveResult()`, `resolveEffectiveMaxServerRps()`, `SERVER_RESOLVE_SELECT`, `PolicyServiceError` |
| `backend/src/modules/policies/policies.routes.ts`  | All eight endpoints, `POLICY_EDIT_ROLES`, `formatZodIssues()`, `sendValidationError()`, `handleRouteError()`, the `Cache-Control: no-store` hook                                                                                                                                                                                                                                                                                                    |

### 13.3 Files explicitly **not** inspected

`backend/src/modules/reports/knowledge/pages.md`, `backend/src/modules/reports/knowledge/product.md`, every Gateway file, every Frontend file, every AI Service file, every Agent file, every other Backend module, Prisma migrations, seed files, environment files, and Docker files.

---

_This document describes implemented behavior as established by the Prisma schema and the Backend policies module. Recommendations are labeled as such and are not product defaults. Request-time enforcement is documented in `concepts.md`._
