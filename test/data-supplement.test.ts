import { describe, expect, it } from 'vitest';
import generated from '../data/supplement-generated.json';
import snapshot from '../data/snapshot.json';
import supplement from '../data/supplement.json';

const ID = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]*$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
// Provider names other code relies on (COORDINATION platform contract), plus the feed's own.
const PROVIDERS = new Set(['OpenAI', 'Anthropic', 'Google', 'Google Vertex', 'Cohere', 'Groq', 'xAI', 'Azure', 'Fireworks AI', 'AWS Bedrock', 'DeepSeek', 'Mistral', 'Together AI', 'Perplexity']);

interface Row {
  provider: string;
  model_id: string;
  shutdown_date?: string | null;
  deprecation_date?: string | null;
  replacement_models?: string[] | null;
  to?: string;
  date?: string | null;
  url: string;
  verified_at?: string;
  reason?: string;
}
interface Section {
  provider: string;
  sources: string[];
  entries: Row[];
  rerouted: Row[];
  overrides: Row[];
  replacement_notes: Array<{ provider: string; model_ids: string[]; note: string; url: string; verified_at?: string }>;
}
const sections = Object.entries((generated as unknown as { sections: Record<string, Section> }).sections);

describe('generated supplement', () => {
  it('has a section per generator, each citing https sources', () => {
    expect(sections.map(([k]) => k).sort()).toEqual(['anthropic', 'awsbedrock', 'azure', 'deepseek', 'google', 'googlevertex', 'mistral', 'perplexity', 'togetherai', 'xai']);
    for (const [name, s] of sections) {
      expect(PROVIDERS.has(s.provider), name).toBe(true);
      expect(s.sources.length, name).toBeGreaterThan(0);
      for (const u of s.sources) expect(u, name).toMatch(/^https:\/\//);
    }
  });

  it('has only well-formed rows: real IDs, ISO dates, a cited page and the day it was read', () => {
    for (const [name, s] of sections) {
      for (const r of [...s.entries, ...s.rerouted, ...s.overrides]) {
        const where = `${name} ${r.model_id}`;
        expect(r.provider, where).toBe(s.provider);
        expect(r.model_id, where).toMatch(ID);
        for (const d of [r.shutdown_date, r.deprecation_date, r.date]) if (d != null) expect(d, where).toMatch(DATE);
        for (const x of r.replacement_models ?? []) expect(x, where).toMatch(ID);
        if (r.to !== undefined) expect(r.to, where).toMatch(ID);
        expect(r.url, where).toMatch(/^https:\/\//);
        expect(r.verified_at, where).toMatch(DATE);
      }
      for (const n of s.replacement_notes) expect(n.verified_at, `${name} note`).toMatch(DATE);
    }
  });

  it('lists each provider and ID once, and adds nothing the bundled feed already has', () => {
    const feedKeys = new Set(snapshot.entries.map((e) => `${e.provider}\u0000${String(e.model_id).toLowerCase()}`));
    const seen = new Set<string>();
    for (const [name, s] of sections) {
      for (const r of s.entries) {
        const k = `${r.provider}\u0000${r.model_id.toLowerCase()}`;
        expect(seen.has(k), `${name} ${r.model_id} twice`).toBe(false);
        seen.add(k);
        // A feed row wins over a supplement row with the same key, so such an entry would be dead data.
        expect(feedKeys.has(k), `${name} ${r.model_id} is already in the feed: use an override`).toBe(false);
      }
    }
  });

  it('only overrides rows the bundled data has (the snapshot, or an entry of the same section)', () => {
    const k = (r: { provider: string; model_id: string }) => `${r.provider}\u0000${String(r.model_id).toLowerCase()}`;
    const feedKeys = new Set(snapshot.entries.map(k));
    for (const [name, s] of sections) {
      const own = new Set(s.entries.map(k));
      for (const o of s.overrides) expect(feedKeys.has(k(o)) || own.has(k(o)), `${name} ${o.model_id}`).toBe(true);
    }
  });

  it('never marks a -latest Mistral alias as retired', () => {
    const mistral = sections.find(([k]) => k === 'mistral')![1];
    const aliases = mistral.entries.filter((e) => e.model_id.endsWith('-latest'));
    expect(aliases.length).toBeGreaterThan(0);
    for (const a of aliases) expect(a.shutdown_date, a.model_id).toBeNull();
  });
});

describe('hand-written overrides', () => {
  it('say why, cite a page and the day they were checked', () => {
    const overrides = (supplement as unknown as { overrides: Row[] }).overrides;
    expect(overrides.length).toBeGreaterThan(0);
    for (const o of overrides) {
      expect(PROVIDERS.has(o.provider), o.model_id).toBe(true);
      expect(o.reason, o.model_id).toBeTruthy();
      expect(o.url, o.model_id).toMatch(/^https:\/\//);
      expect(o.verified_at, o.model_id).toMatch(DATE);
    }
  });
});
