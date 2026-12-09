import OpenAI from 'openai';
import whisper from './whisper';

const client = new OpenAI();

export async function ask(prompt: string) {
  return client.chat.completions.create({
    model: 'gpt-4-turbo',
    messages: [{ role: 'user', content: prompt }],
  });
}

export const FAST_MODEL = "gpt-5";
export const NEXT_MODEL = 'gpt-6.2-sol';
const legacy = 'text-davinci-003'; // model-graveyard-ignore
const command = 'run the whisper command';
export const TRANSCRIBE = { model: 'whisper-1' };
export const tuned = 'ft:gpt-3.5-turbo-0125:acme::abc123';
void whisper;
void legacy;
void command;
