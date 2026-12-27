"""
AI service.
Uses Gemini for autoplay recommendations and AI DJ transitions.
"""

import asyncio
import json
import re
from io import BytesIO

from google import genai
from google.genai import types
from gtts import gTTS

from app.utils.config import GEMINI_API_KEY, GEMINI_MODEL
from app.utils.logger import get_logger

logger = get_logger(__name__)

client: genai.Client | None = None
if GEMINI_API_KEY and GEMINI_API_KEY != "your_gemini_api_key_here":
    try:
        client = genai.Client(
            api_key=GEMINI_API_KEY, http_options=types.HttpOptions(timeout=30_000)
        )
    except Exception as exc:
        logger.error("Failed to initialize Gemini client: %s", exc)


def is_ai_enabled() -> bool:
    return client is not None


async def _ask_gemini(prompt: str) -> str:
    # The SDK call blocks, so keep it off the event loop.
    response = await asyncio.to_thread(
        client.models.generate_content, model=GEMINI_MODEL, contents=prompt
    )
    return (response.text or "").strip()


def _describe(song: dict) -> str:
    title = str(song.get("title") or "Unknown")[:200]
    channel = str(song.get("channel") or "Unknown")[:100]
    return f"{title} by {channel}"


def parse_recommendations(text: str) -> list[str]:
    """Pull the JSON array of "Artist - Title" strings out of Gemini's reply."""
    match = re.search(r"\[.*\]", text, re.DOTALL)
    if not match:
        raise ValueError("Gemini did not return a list")
    return [item.strip() for item in json.loads(match.group()) if isinstance(item, str) and item.strip()]


async def generate_autoplay_recommendations(recent_songs: list[dict], count: int = 5) -> list[str]:
    """Recommend songs that follow on from the given ones, as "Artist - Title"."""
    if not is_ai_enabled():
        return []

    history = "\n".join(f"- {_describe(song)}" for song in recent_songs)
    prompt = f"""You are an expert music curator. The user recently listened to these songs:
{history}

Recommend {count} other songs that would follow well in a queue, matching their vibe, genre, language and tempo.
Do not recommend songs from the list above, and use each artist at most twice.

Return only a raw JSON array of strings, each formatted as "Artist - Title"."""

    try:
        recommendations = parse_recommendations(await _ask_gemini(prompt))
        logger.info("Gemini recommended %d songs.", len(recommendations))
        return recommendations[:count]
    except Exception as exc:
        logger.error("Failed to generate recommendations: %s", exc)
        return []


async def generate_dj_transition_audio(previous_song: dict | None, next_song: dict) -> BytesIO:
    """Write a short radio-style link into the next song and speak it as MP3."""
    script = f"Up next, {next_song.get('title') or 'a great track'}."

    if is_ai_enabled():
        prompt = "Act as a smooth, charismatic late-night radio DJ."
        if previous_song:
            prompt += f"\nWe just listened to: {_describe(previous_song)}."
        prompt += f"\nComing up next: {_describe(next_song)}."
        prompt += (
            "\nWrite exactly 2 short sentences connecting the two, ending by introducing the next song."
            " Leave out video-title clutter such as 'Official Video'."
            " Return only the spoken words, with no stage directions."
        )
        try:
            script = await _ask_gemini(prompt) or script
        except Exception as exc:
            logger.error("Failed to generate DJ script, using fallback: %s", exc)

    def speak() -> BytesIO:
        audio = BytesIO()
        gTTS(text=script, lang="en", tld="us").write_to_fp(audio)
        audio.seek(0)
        return audio

    return await asyncio.to_thread(speak)
