import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from '@/config/env.ts';

const validEnv = {
  NODE_ENV: 'test',
  DATABASE_URL: 'postgresql://u:p@127.0.0.1:5432/db',
  SESSION_SECRET: 'x'.repeat(32),
};

describe('loadConfig', () => {
  it('applies documented defaults', () => {
    const config = loadConfig(validEnv);
    expect(config.PORT).toBe(8080);
    expect(config.HOST).toBe('127.0.0.1');
    expect(config.ROLE).toBe('all');
    expect(config.SESSION_ABSOLUTE_MINUTES).toBe(1440);
    expect(config.PASSWORD_MIN_LENGTH).toBe(8);
    expect(config.ALLOWED_ORIGINS).toEqual([]);
    expect(config.SHUTDOWN_DRAIN_SECONDS).toBe(120);
    expect(config.MIGRATION_DATABASE_URL).toBeUndefined();
    expect(config.JOB_POLL_INTERVAL_MS).toBe(1000);
    expect(config.JOB_POLL_INTERVAL_IDLE_MS).toBe(5000);
  });

  it('applies the scaling defaults without changing checkpoint behaviour', () => {
    const config = loadConfig(validEnv);
    expect(config.CHECKPOINT_INTERVAL_MS).toBe(1000);
    expect(config.CHECKPOINT_MIN_BYTES).toBe(0);
    expect(config.CHECKPOINT_MAX_BUFFER_BYTES).toBe(2048);
    expect(config.MAX_REQUEST_BODY_BYTES).toBe(40 * 1024 * 1024);
    expect(config.DB_REPORTING_POOL_MAX).toBe(5);
    expect(config.DB_STATEMENT_TIMEOUT_MS).toBe(0);
    expect(config.ASYNC_EXTRACTION).toBe(false);
    expect(loadConfig({ ...validEnv, ASYNC_EXTRACTION: 'true' }).ASYNC_EXTRACTION).toBe(true);
  });

  it('refuses async extraction without a worker to consume the job', () => {
    expect(() =>
      loadConfig({ ...validEnv, ASYNC_EXTRACTION: 'true', ROLE: 'api' }),
    ).toThrowError(ConfigError);
    expect(
      loadConfig({ ...validEnv, ASYNC_EXTRACTION: 'true', ROLE: 'worker' }).ASYNC_EXTRACTION,
    ).toBe(true);
  });

  it('treats an empty optional value as unset, not as an invalid string', () => {
    const config = loadConfig({
      ...validEnv,
      MIGRATION_DATABASE_URL: '',
      TEST_DATABASE_URL: '',
    });
    expect(config.MIGRATION_DATABASE_URL).toBeUndefined();
    expect(config.TEST_DATABASE_URL).toBeUndefined();
  });

  it('parses comma-separated origins', () => {
    const config = loadConfig({
      ...validEnv,
      ALLOWED_ORIGINS: 'https://a.example, https://b.example',
    });
    expect(config.ALLOWED_ORIGINS).toEqual(['https://a.example', 'https://b.example']);
  });

  it('throws with an actionable message when DATABASE_URL is missing', () => {
    let error: unknown;
    try {
      loadConfig({ NODE_ENV: 'test', SESSION_SECRET: 'x'.repeat(32) });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(ConfigError);
    expect((error as ConfigError).issues.join('\n')).toContain('DATABASE_URL');
  });

  it('requires SESSION_SECRET (no default)', () => {
    expect(() =>
      loadConfig({ NODE_ENV: 'production', DATABASE_URL: validEnv.DATABASE_URL }),
    ).toThrowError(ConfigError);
  });

  it('rejects a SESSION_SECRET shorter than 32 chars', () => {
    expect(() => loadConfig({ ...validEnv, SESSION_SECRET: 'too-short' })).toThrowError(
      ConfigError,
    );
  });

  it('bounds the shutdown drain window', () => {
    expect(loadConfig({ ...validEnv, SHUTDOWN_DRAIN_SECONDS: '0' }).SHUTDOWN_DRAIN_SECONDS).toBe(0);
    expect(() => loadConfig({ ...validEnv, SHUTDOWN_DRAIN_SECONDS: '601' })).toThrowError(
      ConfigError,
    );
  });

  it('applies the generation defaults and bounds the detach timeout', () => {
    const config = loadConfig(validEnv);
    expect(config.MAX_ACTIVE_GENERATIONS).toBe(200);
    expect(config.GENERATION_DETACH_TIMEOUT_SECONDS).toBe(60);
    // Bounded 10–900 so an operator cannot disable the guard or set an absurd grace.
    expect(
      loadConfig({ ...validEnv, GENERATION_DETACH_TIMEOUT_SECONDS: '10' })
        .GENERATION_DETACH_TIMEOUT_SECONDS,
    ).toBe(10);
    expect(() =>
      loadConfig({ ...validEnv, GENERATION_DETACH_TIMEOUT_SECONDS: '9' }),
    ).toThrowError(ConfigError);
    expect(() =>
      loadConfig({ ...validEnv, GENERATION_DETACH_TIMEOUT_SECONDS: '901' }),
    ).toThrowError(ConfigError);
    expect(() => loadConfig({ ...validEnv, MAX_ACTIVE_GENERATIONS: '0' })).toThrowError(ConfigError);
  });
});
