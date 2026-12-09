// const old = "gpt-4-turbo";
/* "gpt-4-turbo" is gone */
const model = "gpt-4-turbo";
const single = 'gpt-4';
const tpl = `gpt-4-turbo`;
const url = `https://example.test/v1/chat?model=gpt-4-turbo`;
const pair = ["gpt-4-turbo", "claude-3-opus-20240229"];
const re = /gpt-4-turbo/;
const anchored = new RegExp("gpt-4-turbo");
if (model.startsWith('gpt-4')) console.log("old family");
if (model === "gpt-4-turbo") console.log("exact");
const limits: Record<string, number> = { "gpt-4-turbo": 128000 };
const picked = fast ? "gpt-4" : "gpt-4o";
const longer = "gpt-4-turbo-preview-custom";
export const config = { model: "gpt-4-turbo", fallback: "gpt-4o" }; // "gpt-4-turbo" until we migrate
if (["gpt-4-turbo", "gpt-4"].includes(model)) console.log("old");
