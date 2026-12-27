"""Helpers for fire-and-forget background work."""

import asyncio
from typing import Coroutine

# asyncio only keeps weak references to tasks, so an unreferenced task can be
# garbage collected before it finishes. Hold on to them until they are done.
_background_tasks: set[asyncio.Task] = set()


def spawn(coro: Coroutine) -> asyncio.Task:
    """Run a coroutine in the background and keep it alive until it completes."""
    task = asyncio.create_task(coro)
    _background_tasks.add(task)
    task.add_done_callback(_background_tasks.discard)
    return task
