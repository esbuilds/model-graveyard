// Perplexity (Sonar API): retired model names from the API changelog.
// Usage: node scripts/data/perplexity.mjs
//
// Hand-curated: the changelog announces removals in prose. Each row below names the sentence it
// relies on, and the generator fails if that sentence is gone. Left out on purpose:
// - llama-3.1-sonar-*-128k-chat: no removal date on the page.
// - pplx-*, codellama-70b-instruct, mixtral-8x22b-instruct: "as of May 14" under an "April 2024"
//   heading; the year is implied, not written.
// - llama-3-8b-instruct, llama-3-70b-instruct, mistral-7b-instruct, mixtral-8x7b-instruct: generic
//   names other hosts also use.
// - anthropic/claude-*-4-5 (sunset 2027-01-22) and other vendor/model IDs: the same strings are
//   OpenRouter IDs, so a Perplexity date would be applied to OpenRouter code.
import { expect, row, runIfMain, section } from './lib.mjs';

const PAGE = 'https://docs.perplexity.ai/docs/resources/changelog.md';
const CITE = 'https://docs.perplexity.ai/docs/resources/changelog';

export default async function generate(fetchText) {
  const provider = 'Perplexity';
  const md = await fetchText(PAGE);
  const entries = [];

  // "As of December 15, 2025, the `sonar-reasoning` model has been deprecated and removed from the API.
  // If you were using this model, we recommend migrating to `sonar-reasoning-pro`"
  expect(md, 'As of December 15, 2025, the `sonar-reasoning` model has been deprecated and removed from the API', 'sonar-reasoning removal');
  expect(md, 'we recommend migrating to `sonar-reasoning-pro`', 'sonar-reasoning replacement');
  entries.push(row({ provider, model_id: 'sonar-reasoning', shutdown_date: '2025-12-15', replacement_models: ['sonar-reasoning-pro'], url: CITE }));

  // "Please note that as of August 1, 2025, R1-1776 will be removed from the available models."
  // The API name is r1-1776.
  expect(md, 'as of August 1, 2025, R1-1776 will be removed from the available models', 'R1-1776 removal');
  entries.push(row({ provider, model_id: 'r1-1776', shutdown_date: '2025-08-01', url: CITE }));

  // "as of February 22, 2025, several models and model name aliases will no longer be accessible ...
  // `llama-3.1-sonar-small-128k-online` `llama-3.1-sonar-large-128k-online` `llama-3.1-sonar-huge-128k-online`
  // We recommend updating your applications to use our recently released Sonar or Sonar Pro models"
  const feb = md.indexOf('as of February 22, 2025, several models and model name aliases will no longer be accessible');
  if (feb < 0) throw new Error('page changed: February 22, 2025 removal notice');
  const febText = md.slice(feb, md.indexOf('Thank you', feb));
  for (const id of ['llama-3.1-sonar-small-128k-online', 'llama-3.1-sonar-large-128k-online', 'llama-3.1-sonar-huge-128k-online']) {
    expect(febText, `\`${id}\``, `${id} in the February 22, 2025 notice`);
    entries.push(row({ provider, model_id: id, shutdown_date: '2025-02-22', replacement_models: ['sonar', 'sonar-pro'], url: CITE }));
  }
  expect(febText, 'Sonar or Sonar Pro', 'Sonar replacement wording');

  // "several models will no longer be accessible effective 8/12/2024 ... The following model names
  // will no longer be available via API - `llama-3-sonar-small-32k-online` ..."
  const aug = md.indexOf('several models will no longer be accessible effective 8/12/2024');
  if (aug < 0) throw new Error('page changed: 8/12/2024 removal notice');
  const augText = md.slice(aug, md.indexOf('We recommend switching', aug));
  for (const id of ['llama-3-sonar-small-32k-online', 'llama-3-sonar-large-32k-online', 'llama-3-sonar-small-32k-chat', 'llama-3-sonar-large-32k-chat']) {
    expect(augText, `\`${id}\``, `${id} in the 8/12/2024 notice`);
    // The notice recommended the llama-3.1-sonar family, which has itself been removed since; no replacement is set.
    entries.push(row({ provider, model_id: id, shutdown_date: '2024-08-12', url: CITE }));
  }
  return section(provider, [CITE], { entries });
}

await runIfMain(import.meta.url, generate);
