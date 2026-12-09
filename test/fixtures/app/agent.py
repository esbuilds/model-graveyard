import anthropic
import google.generativeai as genai

client = anthropic.Anthropic()
message = client.messages.create(model="claude-3-5-sonnet-latest", max_tokens=100, messages=[])

gemini = genai.GenerativeModel("models/gemini-1.5-flash")
bedrock_id = "us.anthropic.claude-3-haiku-20240307-v1:0"
current = "claude-opus-5-5"
engine = "davinci"
