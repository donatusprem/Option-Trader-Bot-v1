# Codebase Analysis & Fix Plan

**Goal**: Identify broken or incomplete elements in the Option‑Trader‑Bot codebase and outline concrete steps to resolve them, improve reliability, and prepare for future development.

---

## Identified Issues & Gaps

1. **Macro Feature Bundle Compute Missing in Live Path**
   - `src/index.js` uses `this.featureBundle.getBundle()` for broadcasting macro updates, but the comment in `MacroFeatureBundle` indicates a `compute()` method is needed for live recomputation.
   - The optional chaining `this.featureBundle?.compute?.()` was previously `undefined`, silently breaking Phase 2 macro injection.

2. **TODO Marker in Documentation**
   - `docs/CHANGELOG.md` contains a TODO about `smcDistPct` requiring per‑trade spot tracking.
   - No implementation exists for tracking spot price per trade to compute `smcDistPct`.

3. **Deprecated Kelly Configuration**
   - `config/risk.json` includes `"kelly": { "mode": "deprecated-use-1pct-risk" }` which is no longer referenced in the code. Potential confusion for future maintainers.

4. **Missing Test Directory**
   - `src/tests` directory does not exist, yet the project defines a test script (`npm test`). This leads to a failure when running `npm test`.

5. **Potential Unhandled Errors**
   - Several async calls (e.g., `this.giftNifty.seedPrevClose()`, `this.regimeDetectorV2.fiiTracker?.fetchLatestData()`) swallow errors with empty catch blocks. Important failures may be hidden.

6. **Inconsistent Export Naming**
   - `src/analytics/backtest-feature-bundle.js` defines `export class BacktestFeatureBundle` and also `export default BacktestFeatureBundle;` – fine, but other modules may import using named vs default inconsistently.

7. **Hard‑coded Holiday List**
   - `src/utils/date-utils.js` contains a static 2026 holiday set. This will become outdated and cause inaccurate trading‑day calculations.

8. **Logging Silence Flag**
   - `src/utils/logger.js` mentions `LOG_SILENT=1` but there is no documented way to toggle it via CLI or configuration.

---

## Proposed Changes

### Component: Macro Feature Integration
- Replace all `this.featureBundle.getBundle()` calls with `this.featureBundle.compute()` where a fresh recomputation is required (e.g., inside the evaluation loop).
- Ensure `MacroFeatureBundle.compute()` is exported and documented.
- Add unit tests confirming that `compute()` returns the same shape as `getBundle()`.

### Component: SMC Distance Percentage (`smcDistPct`)
- Implement per‑trade spot tracking within the `TradeLifecycleManager` to store the entry spot price.
- Add a method `getSmcDistPct()` that calculates the distance of the current spot from the nearest SMC zone.
- Update `src/analytics/volume-profile.js` or relevant module to expose this metric.
- Remove the TODO from `CHANGELOG.md` once implemented.

### Component: Risk Configuration Cleanup
- Remove the `kelly` section from `config/risk.json` or rename it to `fixed-percent` only.
- Update any documentation referencing Kelly risk to reflect the current fixed‑percent model.

### Component: Tests Infrastructure
- Create `src/tests/` directory with a placeholder test file (`example.test.js`) that verifies the logger creation and a basic utility function.
- Ensure the npm test script runs with `node --test "tests/**/*.test.js"` as defined.
- Add CI‑style linting for missing test directories.

### Component: Error Handling
- Replace empty catches with explicit logging (`log.warn` with error details) and, where appropriate, rethrow to surface critical failures.
- Example: `catch (e) { log.warn('Failed to seed GIFT prevClose', { error: e.message }); }

### Component: Holiday Management
- Refactor holiday list into a separate JSON file (`config/holidays.json`) that can be updated without code changes.
- Add a utility to load holidays at runtime and fallback to the static set for backward compatibility.

### Component: Logger Silence Toggle
- Add a CLI flag (`--silent`) or environment variable (`LOG_SILENT=1`) handling in the entry point (`src/index.js`) to call `setLogSilent(true)`.
- Document this flag in `README.md`.

### Component: Documentation Update
- Remove the TODO entry from `CHANGELOG.md` after implementing `smcDistPct`.
- Add a section in `README.md` describing the new `compute()` usage and the updated risk config.

---

## Verification Plan

1. **Unit Tests**
   - Add tests for `MacroFeatureBundle.compute()` returning expected keys.
   - Test `FiiCompositeScore.compute()` with mocked dependencies.
   - Verify that `TradeLifecycleManager` correctly records entry spot and `smcDistPct`.
2. **Integration Test**
   - Run the system in paper mode for a short period and assert that macro updates are broadcast via `compute()`.
3. **Static Analysis**
   - Execute `npm run lint` (if available) to ensure no unused variables or missing imports.
4. **Manual Validation**
   - Start the dashboard (`npm run dev`) and verify macro data appears correctly and that `smcDistPct` is displayed.
5. **CI Build**
   - Ensure `npm test` passes with the new test directory.

---

## Open Questions

> [!IMPORTANT]
> - Do we want the holiday list to support future years automatically (e.g., via an external API) or manual JSON updates?
> - Should the `smcDistPct` metric be visualised on the dashboard now, or added in a later UI sprint?

---

*Please review the plan and provide any feedback or approval to proceed with implementation.*
