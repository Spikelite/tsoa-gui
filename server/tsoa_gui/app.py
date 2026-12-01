"""The web application: the API and the built client it serves."""
import asyncio
import hashlib
import logging
import sqlite3
import time
from collections.abc import AsyncIterator, Awaitable, Callable, Sequence
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Annotated

from fastapi import Depends, FastAPI, HTTPException, Request
from fastapi.sse import EventSourceResponse, ServerSentEvent
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles

from . import controls, signin, weather as weather_alerts
from .accounts import Accounts
from .controls import CONTROLS, Control
from .events import StreamLimit, busy_event, model_events
from .feed import Feed
from .headers import SecurityHeaders
from .model import System
from .venus import Device
from .weather import WeatherAlerts

log = logging.getLogger(__name__)

Job = Callable[[Feed], Awaitable[None]]

# A job that stops is started again after RESTART_AFTER_S, and after twice as
# long each time it stops again within RAN_WELL_S, up to RAN_WELL_S.
RESTART_AFTER_S = 5.0
RAN_WELL_S = 300.0

# Kept clear of the device console's top-level names; see docs/design.md.
CLIENT_PAGES = ("/login", "/account")


def create_app(client_dir: Path | None = None, feed: Feed | None = None, jobs: Sequence[Job] = (),
               stopping: Callable[[], bool] = lambda: False, streams: StreamLimit | None = None,
               version: str | None = None, accounts: Accounts | None = None, device: Device | None = None,
               controls_offered: Sequence[Control] = CONTROLS, weather: WeatherAlerts | None = None) -> FastAPI:
    """The app, serving the model from feed, which the jobs keep current while it runs.

    Its event streams end once stopping() is true, which the server running it
    sets as it starts to shut down, and no more are open at once than streams allows.
    version is the release's, and None on a development run. Without
    accounts, they are kept in memory and gone when the app stops. Changes are
    written to device, which a job keeps connected; without one, nothing can be changed.
    With weather, an admin can have weather alerts raise the charge ceiling,
    which one of the jobs watches for.
    """
    feed = feed if feed is not None else Feed()
    accounts = accounts if accounts is not None else Accounts()
    device = device if device is not None else Device()
    streams = streams if streams is not None else StreamLimit()
    # A page reloads when either changes. A development run has no version,
    # but a rebuilt client changes its fingerprint.
    release = {"version": version, "client": _fingerprint(client_dir)}

    @asynccontextmanager
    async def lifespan(_: FastAPI) -> AsyncIterator[None]:
        tasks = [asyncio.create_task(_keep_running(job, feed)) for job in jobs]
        _announce_setup(accounts)
        try:
            yield
        finally:
            for task in tasks:
                task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
            accounts.close()

    # The interactive API docs load their scripts from a CDN, which a device
    # on a LAN should not depend on, so they are off.
    app = FastAPI(title="tsoa-gui", docs_url=None, redoc_url=None, openapi_url=None, lifespan=lifespan)
    app.add_middleware(SecurityHeaders)

    # Async, so the count is only ever touched from the event loop. A place
    # taken is given back once the response has ended, whether or not the
    # stream ever started.
    async def stream_place(request: Request) -> AsyncIterator[bool]:
        address = request.client.host if request.client is not None else ""
        placed = streams.take(address)
        try:
            yield placed
        finally:
            if placed:
                streams.give_back(address)

    # Everything the server answers itself lives under /api. Behind a proxy
    # the device's own console can share this origin, and its paths are at
    # the top level, so they stay clear.
    @app.get("/api/health")
    def health() -> dict[str, str]:
        return {"status": "ok"}

    @app.get("/api/system", response_model=System)
    def system() -> System:
        if feed.latest is None:
            raise HTTPException(status_code=503, detail="No readings yet")
        return feed.latest

    @app.get("/api/system/events", response_class=EventSourceResponse)
    async def system_events(placed: Annotated[bool, Depends(stream_place)]) -> AsyncIterator[ServerSentEvent]:
        if not placed:
            # A browser's EventSource cannot read a refusal's status, and
            # gives up for good on one, so a refused stream is a short one
            # that says so and has it try again later by itself.
            yield busy_event()
            return
        async for event in model_events(feed, stopping, release):
            yield event

    app.include_router(signin.router(accounts))
    app.include_router(controls.router(accounts, device, controls_offered, weather))
    if weather is not None:
        app.include_router(weather_alerts.router(accounts, weather))

    # Mounted last: a mount at the root would otherwise answer for /api too.
    if client_dir is not None and (client_dir / "index.html").is_file():
        index = client_dir / "index.html"
        # Pages the client draws at addresses of their own, outside the readings.
        for page in CLIENT_PAGES:
            app.add_api_route(page, lambda: FileResponse(index), methods=["GET", "HEAD"], include_in_schema=False)
        app.mount("/", StaticFiles(directory=client_dir, html=True), name="client")

    return app


def _announce_setup(accounts: Accounts) -> None:
    """Says where to find the code that makes the first account, while there is none."""
    try:
        code = accounts.setup_code()
    except (OSError, sqlite3.Error):
        # Viewing needs no account, so the readings are served all the same.
        log.exception("the accounts cannot be opened, so nobody can sign in")
        return
    if code is None:
        return
    if accounts.setup_file is not None:
        log.warning("there is no account yet: the code to make the first one is in %s", accounts.setup_file)
    else:
        log.warning("there is no account yet: the code to make the first one is %s", code)


def _fingerprint(client_dir: Path | None) -> str | None:
    """A hash of the client's index.html, which names every asset by a hash of its content."""
    index = client_dir / "index.html" if client_dir is not None else None
    if index is None or not index.is_file():
        return None
    return hashlib.sha256(index.read_bytes()).hexdigest()[:16]


async def _keep_running(job: Job, feed: Feed) -> None:
    """Runs the job, starting it again whenever it stops, with the model shown as stale until it does."""
    wait = RESTART_AFTER_S
    while True:
        started = time.monotonic()
        try:
            await job(feed)
            error: BaseException | None = None
        except Exception as failure:
            error = failure
        if time.monotonic() - started >= RAN_WELL_S:
            wait = RESTART_AFTER_S
        log.error("a background job stopped, starting it again in %g s", wait, exc_info=error)
        feed.go_stale()
        await asyncio.sleep(wait)
        wait = min(wait * 2, RAN_WELL_S)
