"""Weather alerts that raise the battery's charge ceiling to full while they could cut the supply.

Where a service on the device keeps a charge ceiling in Venus's settings, an
admin can have tsoa-gui watch the National Weather Service's alerts for the
installation's location. While an alert of a kind the admin chose is in
force, tsoa-gui raises the ceiling to the highest the service accepts, so the
battery is full if the supply fails. Once none has been in force for as long
as the admin set, it puts the ceiling back to what it was, and the battery
drains down to it in use rather than being discharged.

The raise is a change to the setting a person changes with the charge limit
control, and the service on the device still does the charging. A person who
changes the ceiling during a raise is asked first, and if they go ahead, their
change ends the raise for the alerts in force. A change made on the device
itself ends it the same way. An alert issued after that raises it again.

The weather service covers the United States only and is reached over the
internet. While it cannot be reached, a raise stays as it is.
"""
import asyncio
import json
import logging
import math
import ssl
import time
import urllib.error
import urllib.parse
import urllib.request
from collections.abc import Callable, Iterable
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Annotated, Any

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field

from .accounts import Account, Accounts, Change, Outcome, Role, Session
from .model import ChargeRaise, System
from .signin import requires
from .venus import CHARGE_CEILING, Device, NotConnected, Readings, gps_position

log = logging.getLogger(__name__)

ALERTS_URL = "https://api.weather.gov/alerts/active"
# The weather service asks each client to name itself, with somewhere to
# reach whoever makes it. Nothing about the installation goes in the name.
PROJECT_URL = "https://github.com/Spikelite/tsoa-gui"
CHECK_EVERY_S = 300.0
FETCH_TIMEOUT_S = 20.0
# A location is sent to three decimal places, about 100 m: enough to place it
# inside or outside an alert's area, and no closer than that.
PLACES = 3
DEFAULT_WAIT_MINUTES = 60
# As long as the controls wait for the device to report a change.
CONFIRM_WITHIN_S = 10.0
MOST_WAIT_MINUTES = 2 * 24 * 60
# Where Venus keeps the certificates its own Python does not find by itself.
CA_BUNDLE = Path("/etc/ssl/certs/ca-certificates.crt")

# What the changes record names as having made a change tsoa-gui made by itself.
MADE_BY = "Weather alerts"
CONTROL = "charge-ceiling"
KEPT_SETTINGS = "weather"
KEPT_STATE = "weather-raise"

# Every kind of alert the weather service issues, by the names it gives them,
# from its list at /alerts/types.
ALERT_TYPES: tuple[str, ...] = (
    "911 Telephone Outage", "Administrative Message", "Air Quality Alert", "Air Stagnation Advisory",
    "Ashfall Advisory", "Ashfall Warning", "Avalanche Advisory", "Avalanche Warning", "Avalanche Watch",
    "Beach Hazards Statement", "Blizzard Warning", "Blowing Dust Advisory", "Blowing Dust Warning", "Blue Alert",
    "Brisk Wind Advisory", "Child Abduction Emergency", "Civil Danger Warning", "Civil Emergency Message",
    "Coastal Flood Advisory", "Coastal Flood Statement", "Coastal Flood Warning", "Coastal Flood Watch",
    "Cold Weather Advisory", "Dense Fog Advisory", "Dense Smoke Advisory", "Dust Advisory", "Dust Storm Warning",
    "Earthquake Warning", "Evacuation Immediate", "Extreme Cold Warning", "Extreme Cold Watch",
    "Extreme Fire Danger", "Extreme Heat Warning", "Extreme Heat Watch", "Extreme Wind Warning", "Fire Warning",
    "Fire Weather Watch", "Flash Flood Statement", "Flash Flood Warning", "Flash Flood Watch", "Flood Advisory",
    "Flood Statement", "Flood Warning", "Flood Watch", "Freeze Warning", "Freeze Watch", "Freezing Fog Advisory",
    "Freezing Spray Advisory", "Frost Advisory", "Gale Warning", "Gale Watch", "Hazardous Materials Warning",
    "Hazardous Seas Warning", "Hazardous Seas Watch", "Hazardous Weather Outlook", "Heat Advisory",
    "Heavy Freezing Spray Warning", "Heavy Freezing Spray Watch", "High Surf Advisory", "High Surf Warning",
    "High Wind Warning", "High Wind Watch", "Hurricane Force Wind Warning", "Hurricane Force Wind Watch",
    "Hurricane Warning", "Hurricane Watch", "Hydrologic Outlook", "Ice Storm Warning", "Lake Effect Snow Warning",
    "Lake Wind Advisory", "Lakeshore Flood Advisory", "Lakeshore Flood Statement", "Lakeshore Flood Warning",
    "Lakeshore Flood Watch", "Law Enforcement Warning", "Local Area Emergency", "Low Water Advisory",
    "Marine Weather Statement", "Nuclear Power Plant Warning", "Radiological Hazard Warning", "Red Flag Warning",
    "Rip Current Statement", "Severe Thunderstorm Warning", "Severe Thunderstorm Watch", "Severe Weather Statement",
    "Shelter In Place Warning", "Short Term Forecast", "Small Craft Advisory", "Snow Squall Warning",
    "Special Marine Warning", "Special Weather Statement", "Storm Surge Warning", "Storm Surge Watch",
    "Storm Warning", "Storm Watch", "Tornado Warning", "Tornado Watch", "Tropical Cyclone Local Statement",
    "Tropical Storm Warning", "Tropical Storm Watch", "Tsunami Advisory", "Tsunami Warning", "Tsunami Watch",
    "Typhoon Warning", "Typhoon Watch", "Volcano Warning", "Wind Advisory", "Winter Storm Warning",
    "Winter Storm Watch", "Winter Weather Advisory",
)

# The kinds that most often bring lines down or have a utility cut the
# supply: wind, thunderstorms and tornadoes, tropical storms, winter storms
# and ice, fire weather and extreme heat. Watches are among them, since for
# a thunderstorm or a tornado the warning comes only minutes ahead.
STARTING_ALERTS: tuple[str, ...] = (
    "Wind Advisory", "High Wind Watch", "High Wind Warning", "Extreme Wind Warning",
    "Severe Thunderstorm Watch", "Severe Thunderstorm Warning", "Tornado Watch", "Tornado Warning",
    "Hurricane Watch", "Hurricane Warning", "Tropical Storm Watch", "Tropical Storm Warning",
    "Typhoon Watch", "Typhoon Warning", "Winter Storm Watch", "Winter Storm Warning", "Blizzard Warning",
    "Ice Storm Warning", "Red Flag Warning", "Extreme Heat Watch", "Extreme Heat Warning",
)


class Unreachable(Exception):
    """The weather service could not be asked, or did not answer as expected, with a reason an admin can read."""


@dataclass(frozen=True)
class Alert:
    id: str
    event: str
    headline: str | None
    # The earlier issues of the same alert that this one updates.
    updates: tuple[str, ...] = ()


def user_agent(version: str | None) -> str:
    return f"tsoa-gui/{version or 'development'} (+{PROJECT_URL})"


def parse_alerts(body: Any) -> list[Alert]:
    """The alerts in force in an answer from /alerts/active, leaving out tests and cancellations."""
    alerts = []
    for feature in body.get("features", []) if isinstance(body, dict) else []:
        properties = feature.get("properties") if isinstance(feature, dict) else None
        if not isinstance(properties, dict):
            continue
        event, identifier = properties.get("event"), properties.get("id")
        if not isinstance(event, str) or not isinstance(identifier, str):
            continue
        if properties.get("status") != "Actual" or properties.get("messageType") not in ("Alert", "Update"):
            continue
        updates = tuple(reference["identifier"] for reference in properties.get("references") or []
                        if isinstance(reference, dict) and isinstance(reference.get("identifier"), str))
        headline = properties.get("headline")
        alerts.append(Alert(id=identifier, event=event, headline=headline if isinstance(headline, str) else None,
                            updates=updates))
    return alerts


_context: ssl.SSLContext | None = None


def _tls() -> ssl.SSLContext:
    global _context
    if _context is None:
        context = ssl.create_default_context()
        if CA_BUNDLE.is_file():
            context.load_verify_locations(cafile=CA_BUNDLE)
        _context = context
    return _context


def fetch(latitude: float, longitude: float, version: str | None) -> list[Alert]:
    """The alerts in force at a location, asked of the weather service. Blocks, so it runs on a thread."""
    point = f"{latitude:.{PLACES}f},{longitude:.{PLACES}f}"
    address = f"{ALERTS_URL}?{urllib.parse.urlencode({'point': point, 'status': 'actual'})}"
    request = urllib.request.Request(address, headers={
        "User-Agent": user_agent(version), "Accept": "application/geo+json"})
    try:
        with urllib.request.urlopen(request, timeout=FETCH_TIMEOUT_S, context=_tls()) as response:
            return parse_alerts(json.load(response))
    except urllib.error.HTTPError as error:
        raise Unreachable(_answer(error)) from error
    except (urllib.error.URLError, OSError) as error:
        raise Unreachable("The weather service could not be reached.") from error
    except ValueError as error:
        raise Unreachable("The weather service's answer could not be read.") from error


def _answer(error: urllib.error.HTTPError) -> str:
    try:
        detail = json.load(error).get("detail", "")
    except (ValueError, AttributeError, OSError):
        detail = ""
    if error.code == 400 and "out of bounds" in str(detail):
        return "The weather service covers the United States only, and the location is outside it."
    return f"The weather service answered {error.code}."


@dataclass(frozen=True)
class Settings:
    on: bool = False
    latitude: float | None = None
    longitude: float | None = None
    alerts: tuple[str, ...] = STARTING_ALERTS
    wait_minutes: int = DEFAULT_WAIT_MINUTES

    @classmethod
    def from_kept(cls, kept: Any) -> "Settings":
        if not isinstance(kept, dict):
            return cls()
        return cls(on=kept.get("on", False), latitude=kept.get("latitude"), longitude=kept.get("longitude"),
                   alerts=tuple(kept.get("alerts", STARTING_ALERTS)),
                   wait_minutes=kept.get("wait_minutes", DEFAULT_WAIT_MINUTES))

    def kept(self) -> dict[str, Any]:
        return asdict(self) | {"alerts": list(self.alerts)}


@dataclass
class Raised:
    """A raise tsoa-gui holds: the ceiling it put back to after, what it raised it to, and why."""
    returns_to: float
    to: float
    alerts: list[str]
    # Whether the device has reported the raised value, after which a different one is someone's change.
    confirmed: bool = False
    # Every alert it has been held for, kept so that a change made before the
    # weather service next answers, after a restart, still passes them over.
    ids: list[str] = field(default_factory=list)
    # Why it is going back, while the device has yet to report the value it went back to.
    returning: str | None = None


@dataclass
class State:
    raised: Raised | None = None
    # The alerts a person's change has ended a raise for, which raise it no more.
    passed: set[str] = field(default_factory=set)

    @classmethod
    def from_kept(cls, kept: Any) -> "State":
        if not isinstance(kept, dict):
            return cls()
        raised = kept.get("raised")
        return cls(raised=Raised(**raised) if isinstance(raised, dict) else None, passed=set(kept.get("passed", [])))

    def kept(self) -> dict[str, Any]:
        return {"raised": None if self.raised is None else asdict(self.raised), "passed": sorted(self.passed)}


def _names(alerts: Iterable[Alert]) -> list[str]:
    return list(dict.fromkeys(alert.event for alert in alerts))


def alert_words(names: list[str]) -> str:
    """Alerts named in a sentence: a Wind Advisory, or a Wind Advisory and an Ice Storm Warning."""
    if not names:
        return "weather alerts that have cleared"
    words = [f"{'an' if name[:1] in 'AEIOU' else 'a'} {name}" for name in names]
    return words[0] if len(words) == 1 else f"{', '.join(words[:-1])} and {words[-1]}"


class WeatherAlerts:
    """Watches the weather service for the chosen alerts and holds the charge ceiling at full while one is in force."""

    def __init__(self, accounts: Accounts, device: Device, version: str | None = None,
                 fetch: Callable[[float, float, str | None], list[Alert]] = fetch,
                 clock: Callable[[], float] = time.monotonic, wall: Callable[[], float] = time.time) -> None:
        self.accounts = accounts
        self.device = device
        self.version = version
        self._fetch = fetch
        self._clock = clock
        self._wall = wall
        self._woken = asyncio.Event()
        # Read from the database on first use, which is once the server runs as its own account.
        self._settings: Settings | None = None
        self._state: State | None = None
        # The state as last kept, so a check that changes nothing writes nothing to the device's storage.
        self._kept: dict[str, Any] | None = None
        # When the last of the alerts holding a raise cleared, on the monotonic clock.
        self._cleared_at: float | None = None
        self.checked_at: float | None = None
        self.problem: str | None = None
        self.in_force: list[Alert] = []

    # What the rest of the server asks

    async def settings(self) -> Settings:
        if self._settings is None:
            self._settings = Settings.from_kept(await asyncio.to_thread(self.accounts.kept, KEPT_SETTINGS))
        return self._settings

    async def change_settings(self, settings: Settings) -> None:
        await asyncio.to_thread(self.accounts.keep, KEPT_SETTINGS, settings.kept())
        self._settings = settings
        self._woken.set()

    def checked_s_ago(self) -> float | None:
        return None if self.checked_at is None else max(0.0, self._clock() - self.checked_at)

    async def raised(self) -> Raised | None:
        return (await self._loaded()).raised

    async def end_raise(self) -> None:
        """A person changed the ceiling during a raise: it ends, and the alerts in force raise it no more."""
        state = await self._loaded()
        if state.raised is None:
            return
        self._pass_over(state)
        state.raised = None
        self._cleared_at = None
        await self._keep(state)

    def apply(self, model: System) -> System:
        """The model with the raise in force on its battery, for every skin and viewer."""
        raised = self._state.raised if self._state is not None else None
        if raised is None or model.battery is None:
            return model
        returns_in = None
        if not raised.alerts and self._cleared_at is not None and self._settings is not None:
            left = self._settings.wait_minutes * 60 - (self._clock() - self._cleared_at)
            returns_in = max(0.0, math.ceil(left / 60) * 60.0)
        held = ChargeRaise(alerts=raised.alerts, returns_to_percent=raised.returns_to, returns_in_s=returns_in)
        return model.model_copy(update={"battery": model.battery.model_copy(update={"charge_raise": held})})

    # The watch

    async def run(self, _: object = None) -> None:
        """Checks every few minutes, and at once when the settings change, until cancelled."""
        while True:
            self._woken.clear()
            try:
                await self.check()
            except Exception:
                # Logged and tried again at the next check, so the watch never stops.
                log.exception("checking the weather alerts failed")
            try:
                await asyncio.wait_for(self._woken.wait(), CHECK_EVERY_S)
            except TimeoutError:
                pass

    async def check(self) -> None:
        settings = await self.settings()
        state = await self._loaded()
        readings = self.device.readings
        if not settings.on:
            self.in_force, self.problem = [], None
            if state.raised is not None:
                await self._put_back(state, "Weather alerts were turned off.")
                await self._keep(state)
            return
        position = gps_position(readings) or (
            (settings.latitude, settings.longitude)
            if settings.latitude is not None and settings.longitude is not None else None)
        if position is None:
            self.problem = "There is no location to ask about: enter one, or connect a GPS to the device."
            return
        try:
            alerts = await asyncio.to_thread(self._fetch, position[0], position[1], self.version)
        except Unreachable as error:
            # Kept as it is, raised or not, until the weather service answers.
            self.problem = str(error)
            return
        self.checked_at, self.problem = self._clock(), None
        chosen = [alert for alert in alerts if alert.event in settings.alerts]
        self.in_force = chosen
        # An update of an alert a person's change has ended a raise for is passed over with it.
        for alert in chosen:
            if alert.id in state.passed or state.passed.intersection(alert.updates):
                state.passed.add(alert.id)
        if not chosen:
            state.passed.clear()
        live = [alert for alert in chosen if alert.id not in state.passed]
        if state.raised is not None:
            await self._hold(state, live, settings)
        elif live:
            await self._raise(state, live, readings)
        await self._keep(state)

    async def _hold(self, state: State, live: list[Alert], settings: Settings) -> None:
        raised = state.raised
        assert raised is not None
        value = self.device.readings.number("settings", 0, CHARGE_CEILING)
        if value is None:
            return
        if raised.returning is not None:
            if value != raised.to:
                # Gone back, or changed by someone since: the raise is over either way.
                state.raised = None
                self._cleared_at = None
                return
            if not live:
                # The return did not take, so it is asked for again.
                await self._put_back(state, raised.returning)
                return
            # An alert came back before the return took, so the raise holds.
            raised.returning = None
        if value == raised.to:
            raised.confirmed = True
        elif raised.confirmed or value != raised.returns_to:
            # Changed on the device itself, which ends the raise as a change made here would.
            self._pass_over(state)
            state.raised = None
            self._cleared_at = None
            return
        elif await self._write(raised.to, value, f"For {alert_words(raised.alerts)}.") is None:
            # The raise never took, and the device cannot be reached to ask again.
            return
        if live:
            raised.alerts = _names(live)
            raised.ids = sorted(set(raised.ids) | {alert.id for alert in live})
            self._cleared_at = None
            return
        raised.alerts = []
        if self._cleared_at is None:
            self._cleared_at = self._clock()
        if self._clock() - self._cleared_at >= settings.wait_minutes * 60:
            await self._put_back(state, "The weather alerts have cleared.")

    async def _raise(self, state: State, live: list[Alert], readings: Readings) -> None:
        value = readings.number("settings", 0, CHARGE_CEILING)
        high = readings.bounds_of("settings", 0, CHARGE_CEILING)[1]
        if value is None or high is None:
            self.problem = "The device has no charge limit to raise."
            return
        if value >= high:
            # Already full by someone's choice, which is theirs to undo: the
            # alerts in force are passed over, so lowering it later stands.
            state.passed |= {alert.id for alert in live}
            return
        names = _names(live)
        if await self._write(high, value, f"For {alert_words(names)}.") is not None:
            state.raised = Raised(returns_to=value, to=high, alerts=names,
                                  confirmed=readings.number("settings", 0, CHARGE_CEILING) == high,
                                  ids=sorted(alert.id for alert in live))
            self._cleared_at = None

    async def _put_back(self, state: State, why: str) -> None:
        raised = state.raised
        assert raised is not None
        value = self.device.readings.number("settings", 0, CHARGE_CEILING)
        if value is None:
            return
        # A ceiling someone has changed since is left as they set it. One
        # still raised ends its raise only once the device reports the
        # return; until then the return is asked for again at each check.
        if value == raised.to and await self._write(raised.returns_to, value, why) != "confirmed":
            raised.returning = why
            return
        state.raised = None
        self._cleared_at = None

    def _pass_over(self, state: State) -> None:
        """Passes over the alerts a raise is for, kept or in force, so they raise the ceiling no more."""
        state.passed |= {alert.id for alert in self.in_force}
        if state.raised is not None:
            state.passed |= set(state.raised.ids)

    async def _write(self, value: float, old: float | None, why: str) -> Outcome | None:
        """Sets the ceiling as the controls would, and records it; None if the device cannot be reached."""
        key = ("settings", 0, CHARGE_CEILING)
        updates = self.device.readings.updates.get(key, 0)
        try:
            await self.device.write(*key, int(value))
        except NotConnected:
            self.problem = "The device cannot be reached to change the charge limit."
            return None
        reported = await self.device.reports(key, after=updates, within=CONFIRM_WITHIN_S)
        outcome: Outcome = "confirmed" if reported else "unconfirmed"
        await asyncio.to_thread(self.accounts.record_change, Change(
            at=self._wall(), account=MADE_BY, control=CONTROL, instance=0, old=old, new=value,
            outcome=outcome, reason=why, reported=self.device.readings.get(*key), automatic=True))
        return outcome

    async def _loaded(self) -> State:
        if self._state is None:
            self._state = State.from_kept(await asyncio.to_thread(self.accounts.kept, KEPT_STATE))
            self._kept = self._state.kept()
        return self._state

    async def _keep(self, state: State) -> None:
        kept = state.kept()
        if kept != self._kept:
            await asyncio.to_thread(self.accounts.keep, KEPT_STATE, kept)
            self._kept = kept


class AlertOut(BaseModel):
    event: str
    headline: str | None


class WeatherIn(BaseModel):
    # Strict, so that a string or true is refused rather than read as a number.
    on: Annotated[bool, Field(strict=True)]
    latitude: Annotated[float | None, Field(strict=True, allow_inf_nan=False)] = None
    longitude: Annotated[float | None, Field(strict=True, allow_inf_nan=False)] = None
    alerts: list[str]
    wait_minutes: Annotated[int, Field(strict=True)]

    def refusal(self) -> str | None:
        """Why these settings cannot work, in words an admin can act on, or None."""
        if (self.latitude is None) != (self.longitude is None):
            return "A location takes both a latitude and a longitude."
        if self.latitude is not None and not -90 <= self.latitude <= 90:
            return "A latitude runs from -90 to 90."
        if self.longitude is not None and not -180 <= self.longitude <= 180:
            return "A longitude runs from -180 to 180."
        if not 0 <= self.wait_minutes <= MOST_WAIT_MINUTES:
            return f"The wait runs from 0 to {MOST_WAIT_MINUTES} minutes, which is two days."
        unknown = [alert for alert in self.alerts if alert not in ALERT_TYPES]
        if unknown:
            return f"The weather service issues no alert called {unknown[0]}."
        return None


class WeatherOut(BaseModel):
    on: bool
    latitude: float | None
    longitude: float | None
    alerts: list[str]
    wait_minutes: int
    # Whether the device reports a position of its own, which is used in place of the one entered.
    gps: bool
    # Whether the device has a charge limit for alerts to raise.
    charge_limit: bool
    checked_s_ago: float | None
    problem: str | None
    # The chosen alerts in force when last checked.
    in_force: list[AlertOut]
    raised: bool
    alert_types: list[str]


def router(accounts: Accounts, weather: WeatherAlerts) -> APIRouter:
    api = APIRouter(prefix="/api")
    Admin = Annotated[tuple[Session, Account], Depends(requires(accounts, Role.ADMIN))]

    async def out() -> WeatherOut:
        settings = await weather.settings()
        readings = weather.device.readings
        return WeatherOut(
            on=settings.on, latitude=settings.latitude, longitude=settings.longitude, alerts=list(settings.alerts),
            wait_minutes=settings.wait_minutes, gps=gps_position(readings) is not None,
            charge_limit=readings.get("settings", 0, CHARGE_CEILING) is not None,
            checked_s_ago=weather.checked_s_ago(),
            problem=weather.problem if settings.on else None,
            in_force=[AlertOut(event=alert.event, headline=alert.headline) for alert in weather.in_force],
            raised=await weather.raised() is not None, alert_types=list(ALERT_TYPES))

    @api.get("/weather")
    async def shown(_: Admin) -> WeatherOut:
        return await out()

    @api.put("/weather")
    async def change(form: WeatherIn, current: Admin) -> WeatherOut:
        if (refusal := form.refusal()) is not None:
            raise HTTPException(status_code=400, detail=refusal)
        if form.on and form.latitude is None and gps_position(weather.device.readings) is None:
            raise HTTPException(status_code=400,
                                detail="Enter a location, since the device reports no position of its own.")
        before = await weather.settings()
        after = Settings(on=form.on, latitude=form.latitude, longitude=form.longitude,
                         alerts=tuple(dict.fromkeys(form.alerts)), wait_minutes=form.wait_minutes)
        await weather.change_settings(after)
        await asyncio.to_thread(accounts.record_change, Change(
            at=time.time(), account=current[1].name, control="weather", instance=None, old=before.kept(),
            new=after.kept(), outcome="confirmed"))
        return await out()

    return api
