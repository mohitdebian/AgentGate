import asyncio
import os
import time

from fastapi import FastAPI, HTTPException
from pydantic import BaseModel, Field

from src.model_loader import load_model
from src.questions import QUESTIONS

app = FastAPI(title="AgentGate Decision Server")
model = load_model()

# Concurrency guard: cap simultaneous model inference requests to avoid OOM / stalls.
# Override with AG_DECIDE_CONCURRENCY env var (default: 4).
_concurrency_limit = int(os.environ.get("AG_DECIDE_CONCURRENCY", "4"))
_semaphore = asyncio.Semaphore(_concurrency_limit)

class DecideRequest(BaseModel):
    text: str = Field(..., max_length=65536, description="Input state prompt, capped at 64KB")
    questions: list[str] = Field(..., max_length=20, description="List of question heads")

@app.post("/decide")
async def decide(req: DecideRequest):
    for q in req.questions:
        if q not in QUESTIONS:
            raise HTTPException(status_code=400, detail=f"Unknown question: {q}")

    # Non-blocking concurrency check: return 503 immediately if all slots are taken.
    try:
        await asyncio.wait_for(_semaphore.acquire(), timeout=0)
    except asyncio.TimeoutError:
        raise HTTPException(
            status_code=503,
            detail="Decision service overloaded: concurrency limit reached, try again shortly",
        )

    try:
        start_time = time.time()
        answers = await model.predict(req.text, req.questions)
        latency_ms = int((time.time() - start_time) * 1000)
    finally:
        _semaphore.release()

    return {
        "answers": answers,
        "model_version": model.version,
        "latency_ms": latency_ms
    }

@app.get("/health")
async def health():
    return {"status": "ok"}

@app.get("/model")
async def get_model_info():
    return model.get_tokenizer_info()

if __name__ == "__main__":
    import uvicorn
    uvicorn.run("src.app:app", host="0.0.0.0", port=9000, reload=True)
