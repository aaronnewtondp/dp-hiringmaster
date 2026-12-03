import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_ANTHROPIC_MODEL, acceptsTemperature, resolveModel, temperatureParams } from './anthropicModel.js';

const KEYS = ['ANTHROPIC_MODEL', 'PORTFOLIO_ANALYSIS_MODEL', 'SOURCING_ADVICE_MODEL'] as const;
const saved: Record<string, string | undefined> = {};
beforeEach(() => { for (const k of KEYS) { saved[k] = process.env[k]; delete process.env[k]; } });
afterEach(() => { for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } });

describe('DEFAULT_ANTHROPIC_MODEL', () => {
  it('is claude-sonnet-4-6 (claude-sonnet-4-5 was retired on 2026-11-30)', () => {
    expect(DEFAULT_ANTHROPIC_MODEL).toBe('claude-sonnet-4-6');
  });
});

describe('resolveModel', () => {
  it('is the default with nothing set', () => {
    expect(resolveModel()).toBe(DEFAULT_ANTHROPIC_MODEL);
    expect(resolveModel('PORTFOLIO_ANALYSIS_MODEL')).toBe(DEFAULT_ANTHROPIC_MODEL);
  });

  it('ANTHROPIC_MODEL applies to every call site, with or without a feature variable name', () => {
    process.env.ANTHROPIC_MODEL = 'claude-sonnet-5-5';
    expect(resolveModel()).toBe('claude-sonnet-5-5');
    expect(resolveModel('PORTFOLIO_ANALYSIS_MODEL')).toBe('claude-sonnet-5-5');
    expect(resolveModel('SOURCING_ADVICE_MODEL')).toBe('claude-sonnet-5-5');
  });

  it('the feature variable wins over ANTHROPIC_MODEL, and only for its own feature', () => {
    process.env.ANTHROPIC_MODEL = 'claude-sonnet-5-5';
    process.env.PORTFOLIO_ANALYSIS_MODEL = 'claude-haiku-4-5';
    expect(resolveModel('PORTFOLIO_ANALYSIS_MODEL')).toBe('claude-haiku-4-5');
    expect(resolveModel('SOURCING_ADVICE_MODEL')).toBe('claude-sonnet-5-5');
    expect(resolveModel()).toBe('claude-sonnet-5-5');
  });

  it('a feature variable alone does not leak into other features', () => {
    process.env.SOURCING_ADVICE_MODEL = 'claude-haiku-4-5';
    expect(resolveModel()).toBe(DEFAULT_ANTHROPIC_MODEL);
    expect(resolveModel('PORTFOLIO_ANALYSIS_MODEL')).toBe(DEFAULT_ANTHROPIC_MODEL);
  });

  it.each(['', ' ', '   ', '\t', '\n', ' \t\n '])('a blank value (%j) counts as unset, for the feature and the global variable', blank => {
    process.env.PORTFOLIO_ANALYSIS_MODEL = blank;
    expect(resolveModel('PORTFOLIO_ANALYSIS_MODEL')).toBe(DEFAULT_ANTHROPIC_MODEL);
    process.env.ANTHROPIC_MODEL = 'claude-sonnet-5-5';
    expect(resolveModel('PORTFOLIO_ANALYSIS_MODEL')).toBe('claude-sonnet-5-5');   // blank feature value falls through to the global one
    process.env.ANTHROPIC_MODEL = blank;
    expect(resolveModel('PORTFOLIO_ANALYSIS_MODEL')).toBe(DEFAULT_ANTHROPIC_MODEL);
    expect(resolveModel()).toBe(DEFAULT_ANTHROPIC_MODEL);
  });

  it('trims a value that has stray whitespace around a real id', () => {
    process.env.ANTHROPIC_MODEL = '  claude-sonnet-5-5\n';
    expect(resolveModel()).toBe('claude-sonnet-5-5');
  });

  it('reads the environment at call time', () => {
    expect(resolveModel()).toBe(DEFAULT_ANTHROPIC_MODEL);
    process.env.ANTHROPIC_MODEL = 'claude-sonnet-5-5';
    expect(resolveModel()).toBe('claude-sonnet-5-5');
  });
});

describe('temperatureParams (claude-sonnet-5-5 answers 400 to any request that carries temperature)', () => {
  it('sends it to claude-sonnet-4-6, the default', () => {
    expect(temperatureParams('claude-sonnet-4-6', 0)).toEqual({ temperature: 0 });
    expect(temperatureParams(DEFAULT_ANTHROPIC_MODEL, 0.3)).toEqual({ temperature: 0.3 });
    expect(Object.keys(temperatureParams('claude-sonnet-4-6', 0))).toEqual(['temperature']);   // 0 is a value to send, not "absent"
  });

  it('sends it to the other known 4-series models, dated ids included', () => {
    for (const m of ['claude-sonnet-4-5', 'claude-sonnet-4-5-20250929', 'claude-sonnet-4-0', 'claude-haiku-4-5', 'claude-haiku-4-5-20251001']) {
      expect(temperatureParams(m, 0.3)).toEqual({ temperature: 0.3 });
    }
  });

  it('sends nothing to claude-sonnet-5-5', () => {
    expect(temperatureParams('claude-sonnet-5-5', 0)).toEqual({});
    expect(temperatureParams('claude-sonnet-5-5', 0.3)).toEqual({});
  });

  it('sends nothing to a model id nobody has seen yet, or to a look-alike', () => {
    for (const m of ['claude-sonnet-6', 'claude-sonnet-6-0', 'claude-opus-5', 'claude-fable-1', 'claude-sonnet-40', 'claude-haiku-45', 'some-other-model', '']) {
      expect(temperatureParams(m, 0)).toEqual({});
      expect(acceptsTemperature(m)).toBe(false);
    }
  });

  it('spreads cleanly into a request body', () => {
    expect({ model: 'claude-sonnet-5-5', max_tokens: 1, ...temperatureParams('claude-sonnet-5-5', 0) }).toEqual({ model: 'claude-sonnet-5-5', max_tokens: 1 });
    expect({ model: 'claude-sonnet-4-6', max_tokens: 1, ...temperatureParams('claude-sonnet-4-6', 0) }).toEqual({ model: 'claude-sonnet-4-6', max_tokens: 1, temperature: 0 });
  });
});
