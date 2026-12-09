import re
from openai import OpenAI

# gpt-4-turbo was the default until 2026. This comment must stay as it is.
MODEL = "gpt-4-turbo"
FALLBACK = 'claude-3-opus-20240229'
ALIAS = "claude-3-5-sonnet-latest"
LITELLM = "openai/gpt-4-turbo"
GEMINI = "models/gemini-2.0-flash"
BEDROCK = "us.anthropic.claude-3-opus-20240229-v1:0"
AZURE = "azure/gpt-4-turbo"
TUNED = "ft:gpt-3.5-turbo-0613:acme::abc123"
PRO = "o1-pro"
IMAGE = "gpt-image-1"
OLD_GEMINI = "gemini-1.5-flash"
SOON = "gpt-5"
CHAINED = "gpt-3.5-turbo-0613"
DATED = "gpt-4-turbo-2024-04-09"
CUSTOM = "gpt-4-turbo-2099-01-01-custom"
PRICES = {"gpt-4-turbo": 0.01, "gpt-4": 0.03}


def pick(model: str) -> str:
    if model.startswith("gpt-4-turbo"):
        return "legacy"
    if "gpt-4-turbo" in model:
        return "legacy"
    if re.match(r"gpt-4-turbo(-\d+)?", model):
        return "legacy"
    if re.compile("gpt-4-turbo").search(model):
        return "legacy"
    if model == "gpt-4-turbo":
        return "legacy"
    limit = PRICES["gpt-4-turbo"]
    return MODEL  # was "gpt-4-turbo"


client = OpenAI()
client.chat.completions.create(model="gpt-4-turbo", messages=[])  # model-graveyard-ignore
print("We moved off gpt-4-turbo last year")
client.chat.completions.create(model="gpt-4-turbo", messages=[{"role": "user", "content": "gpt-4-turbo or gpt-4?"}])
REASONING_MODEL = "o1"
if any(k in model_name for k in ("gpt", "o1", "davinci")):
    pass
if model in ["gpt-4-turbo", "gpt-4"]:
    pass
for candidate in ["gpt-4-turbo", "claude-3-opus-20240229"]:
    run(candidate)
def ask(model="gpt-4-turbo"):
    """Ask the model. Use `gpt-4-turbo` or "gpt-4" here.
    The default is "gpt-4-turbo".
    """
    return model
