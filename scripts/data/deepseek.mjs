// DeepSeek API: legacy model names and reroutes, from the change log.
// Usage: node scripts/data/deepseek.mjs
import { expect, reroute, row, runIfMain, section } from './lib.mjs';

const PAGE = 'https://api-docs.deepseek.com/updates.md';
const CITE = 'https://api-docs.deepseek.com/updates';

/** The text between "## Date: <date>" and the next date heading. */
function entryFor(md, date) {
  const start = md.indexOf(`## Date: ${date}`);
  if (start < 0) throw new Error(`page changed: no change log entry for ${date}`);
  const next = md.indexOf('## Date:', start + 10);
  return md.slice(start, next < 0 ? undefined : next);
}

export default async function generate(fetchText) {
  const md = await fetchText(PAGE);
  const provider = 'DeepSeek';

  // 2026-04-24: "The two legacy API model names, `deepseek-chat` and `deepseek-reasoner`, will be
  // discontinued in three months (2026-07-24)." They pointed at deepseek-v4-flash, which the
  // 2026-09-10 entry retired in favour of `deepseek-flash`, so deepseek-flash is the replacement.
  const apr = entryFor(md, '2026-04-24');
  expect(apr, /`deepseek-chat` and `deepseek-reasoner`, will be discontinued in three months \(2026-07-24\)/, 'deepseek-chat discontinuation sentence');
  const legacy = ['deepseek-chat', 'deepseek-reasoner'].map((model_id) =>
    row({ provider, model_id, shutdown_date: '2026-07-24', deprecation_date: '2026-04-24', replacement_models: ['deepseek-flash'], url: `${CITE}#date-2026-04-24` }),
  );

  // 2026-09-10: "The previous-generation models V4 Flash and V4 Flash Vision Exp have been retired; for
  // compatibility, the model names `deepseek-v4-flash` and `deepseek-v4-flash-vision-exp` are
  // temporarily routed to V4.1 Flash." and "Change the model name to `deepseek-flash`".
  const sep = entryFor(md, '2026-09-10');
  expect(sep, /`deepseek-v4-flash` and `deepseek-v4-flash-vision-exp` are temporarily routed to V4\.1 Flash/, 'V4 Flash reroute sentence');
  expect(sep, 'Change the model name to `deepseek-flash`', 'deepseek-flash model name');
  const rerouted = ['deepseek-v4-flash', 'deepseek-v4-flash-vision-exp'].map((model_id) =>
    reroute({ provider, model_id, to: 'deepseek-flash', date: '2026-09-10', url: `${CITE}#date-2026-09-10`, note: 'Temporarily routed to V4.1 Flash; DeepSeek has not given an end date for the routing.' }),
  );

  return section(provider, [CITE], { entries: legacy, rerouted });
}

await runIfMain(import.meta.url, generate);
