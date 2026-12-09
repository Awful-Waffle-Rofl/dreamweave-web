/**
 * DreamWeave web telemetry, task 1: the world-only send switch (`worldTelemetryAllowed`, driven by config.json `telemetry`) and the
 * reporter mode (full / light / none). `telemetryAllowed()` must not change: it also gates the error and web-origin reports.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveRuntimeConfig } from '../packages/renderer/src/config/RuntimeConfig.js';
import { resetEdition, setEdition, telemetryAllowed, worldTelemetryAllowed } from '../packages/renderer/src/dreamweave/edition.js';
import { reporterMode, reporterModeFor, resetDiagnosticsParam } from '../packages/renderer/src/dreamweave/diagnostics.js';

afterEach(() => { resetEdition(); vi.unstubAllEnvs(); });

describe('world telemetry switch', () => {
  it('worldTelemetryAllowed: upstream true; DreamWeave only for config telemetry === true; telemetryAllowed unchanged', () => {
    setEdition({ edition: 'webac', features: { automation: true } });
    expect(worldTelemetryAllowed()).toBe(true); expect(telemetryAllowed()).toBe(true);
    setEdition(resolveRuntimeConfig({ edition: 'dreamweave' }, '', false)); expect(worldTelemetryAllowed()).toBe(false);
    setEdition(resolveRuntimeConfig({ edition: 'dreamweave', telemetry: true }, '', false));
    expect(worldTelemetryAllowed()).toBe(true); expect(telemetryAllowed()).toBe(false);
    for (const bad of ['true', 1, 'yes', null, {}, [], false]) {
      const c = resolveRuntimeConfig({ edition: 'dreamweave', telemetry: bad }, '', false);
      expect(c).not.toHaveProperty('telemetry'); setEdition(c); expect(worldTelemetryAllowed()).toBe(false);
    }
    expect(resolveRuntimeConfig({ edition: 'webac', telemetry: true }, '', false)).not.toHaveProperty('telemetry');
    expect(resolveRuntimeConfig({ edition: 'dreamweave' }, '?telemetry=1', true)).not.toHaveProperty('telemetry');
    resetEdition(); vi.stubEnv('VITE_ACJS_EDITION', 'dreamweave'); expect(worldTelemetryAllowed()).toBe(false);
  });
  it('resetEdition clears the telemetry flag', () => {
    setEdition(resolveRuntimeConfig({ edition: 'dreamweave', telemetry: true }, '', false));
    expect(worldTelemetryAllowed()).toBe(true);
    resetEdition(); vi.stubEnv('VITE_ACJS_EDITION', 'dreamweave'); expect(worldTelemetryAllowed()).toBe(false);
  });
  it('reporterModeFor', () => {
    expect(reporterModeFor(false, false, '')).toBe('full'); expect(reporterModeFor(false, true, '?diag=0')).toBe('full');
    expect(reporterModeFor(true, false, '')).toBe('none'); expect(reporterModeFor(true, true, '')).toBe('light');
    expect(reporterModeFor(true, true, '?diag=0')).toBe('light');
    expect(reporterModeFor(true, true, '?diag=1')).toBe('full'); expect(reporterModeFor(true, false, '?diag=1')).toBe('full');
  });
  it('reporterMode() follows the edition, the config switch and the page diag param', () => {
    try {
      resetDiagnosticsParam('');
      setEdition(resolveRuntimeConfig({ edition: 'dreamweave', telemetry: true }, '', false)); expect(reporterMode()).toBe('light');
      setEdition(resolveRuntimeConfig({ edition: 'dreamweave' }, '', false)); expect(reporterMode()).toBe('none');
      setEdition(resolveRuntimeConfig({ edition: 'dreamweave', telemetry: true }, '', false));
      resetDiagnosticsParam('?diag=1'); expect(reporterMode()).toBe('full');
      resetDiagnosticsParam('');
      setEdition({ edition: 'webac', features: { automation: true } }); expect(reporterMode()).toBe('full');
    } finally { resetDiagnosticsParam(''); }
  });
});
