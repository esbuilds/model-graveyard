// The per-provider generators, keyed by the section name used in data/supplement-generated.json.
import anthropic from './anthropic.mjs';
import azure from './azure.mjs';
import bedrock from './bedrock.mjs';
import deepseek from './deepseek.mjs';
import gemini from './gemini.mjs';
import mistral from './mistral.mjs';
import perplexity from './perplexity.mjs';
import together from './together.mjs';
import vertex from './vertex.mjs';
import xai from './xai.mjs';

export const generators = { anthropic, awsbedrock: bedrock, azure, deepseek, google: gemini, googlevertex: vertex, mistral, perplexity, togetherai: together, xai };
