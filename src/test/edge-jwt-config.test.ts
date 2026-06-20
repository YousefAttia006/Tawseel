import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * FPD-009: webhook/cron/redirect endpoints are called without a Supabase user JWT
 * and enforce their own auth, so they MUST be declared verify_jwt = false in
 * supabase/config.toml. This static check guards against the setting silently
 * regressing (which would make the gateway reject legitimate Paymob/cron calls).
 */
function configBlock(toml: string, fn: string): string | null {
  const lines = toml.split('\n');
  const header = `[functions.${fn}]`;
  const idx = lines.findIndex((l) => l.trim() === header);
  if (idx === -1) return null;
  const rest: string[] = [];
  for (let i = idx + 1; i < lines.length; i++) {
    if (lines[i].trim().startsWith('[')) break;
    rest.push(lines[i]);
  }
  return rest.join('\n');
}

describe('FPD-009 — edge function JWT configuration', () => {
  const toml = readFileSync(resolve(process.cwd(), 'supabase/config.toml'), 'utf8');

  for (const fn of ['drain-notification-jobs', 'paymob-webhook', 'paymob-redirect']) {
    it(`${fn} is declared verify_jwt = false`, () => {
      const block = configBlock(toml, fn);
      expect(block, `[functions.${fn}] block missing`).not.toBeNull();
      expect(block).toMatch(/verify_jwt\s*=\s*false/);
    });
  }

  it('drain-notification-jobs uses a constant-time secret comparison', () => {
    const src = readFileSync(
      resolve(process.cwd(), 'supabase/functions/drain-notification-jobs/index.ts'),
      'utf8',
    );
    expect(src).toMatch(/timingSafeEqualStr/);
    // The naive non-constant-time direct comparison must not be the gate.
    expect(src).not.toMatch(/supplied\s*!==\s*expectedSecret/);
  });

  it('paymob-webhook still enforces HMAC validation', () => {
    const src = readFileSync(
      resolve(process.cwd(), 'supabase/functions/paymob-webhook/index.ts'),
      'utf8',
    );
    expect(src).toMatch(/HMAC/i);
  });
});
