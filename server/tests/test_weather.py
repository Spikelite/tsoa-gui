import asyncio
import io
import json
import urllib.error
import urllib.request
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from tsoa_gui import weather as weather_module
from tsoa_gui.accounts import Accounts, Role
from tsoa_gui.app import create_app
from tsoa_gui.model import Battery, System
from tsoa_gui.signin import CSRF_HEADER
from tsoa_gui.venus import Device
from tsoa_gui.weather import Alert, Settings, Unreachable, WeatherAlerts, fetch, parse_alerts

PASSWORD = "correct horse"
CEILING = ("settings", 0, "Settings/ChargeCeiling/Soc")
# An invented installation, in the documentation's own example place.
SPOT = (38.889, -77.035)


class FakeDevice(Device):
    """A device with a charge service's ceiling that takes each write and reports it back a little later,
    unless it is deaf, when a write is lost."""

    def __init__(self, ceiling: float | None = 80, highest: float = 100) -> None:
        super().__init__()
        self.written: list[tuple[str, object]] = []
        self.deaf = False
        if ceiling is not None:
            self.readings.update(CEILING, ceiling, (70, highest))

        async def send(where: str, payload: str) -> None:
            service, instance, path = where.split("/", 2)
            key = (service, int(instance), path)
            value = json.loads(payload)["value"]
            self.written.append((path, value))
            if not self.deaf:
                asyncio.get_running_loop().call_later(0.01, self.readings.update, key, value, self.readings.bounds[key])

        self.attach(send)

    @property
    def ceiling(self) -> object:
        return self.readings.get(*CEILING)


class Sky:
    """The weather service as the tests set it: the alerts in force, or a failure."""

    def __init__(self) -> None:
        self.alerts: list[Alert] = []
        self.failure: str | None = None
        self.asked: list[tuple[float, float]] = []

    def __call__(self, latitude: float, longitude: float, version: str | None) -> list[Alert]:
        self.asked.append((latitude, longitude))
        if self.failure is not None:
            raise Unreachable(self.failure)
        return list(self.alerts)


class Clock:
    def __init__(self) -> None:
        self.now = 1000.0

    def __call__(self) -> float:
        return self.now


WIND = Alert(id="urn:example:wind-1", event="Wind Advisory", headline="Wind Advisory until 4:00 AM")
FOG = Alert(id="urn:example:fog-1", event="Dense Fog Advisory", headline=None)
GALE = Alert(id="urn:example:gale-1", event="High Wind Warning", headline=None)


def watching(tmp_path: Path, device: FakeDevice, sky: Sky, clock: Clock, on: bool = True,
             wait_minutes: int = 60, alerts: tuple[str, ...] = ("Wind Advisory", "High Wind Warning")) -> WeatherAlerts:
    accounts = Accounts(tmp_path / "accounts.db")
    watch = WeatherAlerts(accounts, device, version="1.2.3", fetch=sky, clock=clock)
    asyncio.run(watch.change_settings(Settings(on=on, latitude=SPOT[0], longitude=SPOT[1], alerts=alerts,
                                               wait_minutes=wait_minutes)))
    return watch


def check(watch: WeatherAlerts) -> None:
    asyncio.run(watch.check())


def battery_of(watch: WeatherAlerts) -> Battery:
    model = watch.apply(System(live=True, battery=Battery(status="normal", soc_percent=90.0, charge_ceiling_percent=80.0)))
    assert model.battery is not None
    return model.battery


def test_the_answer_keeps_actual_alerts_and_updates_and_what_they_update():
    body = {"features": [
        {"properties": {"id": "a", "event": "Wind Advisory", "status": "Actual", "messageType": "Alert",
                        "headline": "Wind Advisory until noon", "references": []}},
        {"properties": {"id": "b", "event": "High Wind Warning", "status": "Actual", "messageType": "Update",
                        "references": [{"identifier": "a"}, {"@id": "elsewhere"}]}},
        {"properties": {"id": "c", "event": "Tornado Warning", "status": "Test", "messageType": "Alert"}},
        {"properties": {"id": "d", "event": "Flood Watch", "status": "Actual", "messageType": "Cancel"}},
        {"properties": {"event": "Frost Advisory", "status": "Actual", "messageType": "Alert"}},
        "not a feature",
    ]}
    assert parse_alerts(body) == [Alert(id="a", event="Wind Advisory", headline="Wind Advisory until noon"),
                                  Alert(id="b", event="High Wind Warning", headline=None, updates=("a",))]
    assert parse_alerts({"title": "no features"}) == [] and parse_alerts(None) == []


def test_a_location_is_sent_to_about_100_m_with_a_name_that_says_only_what_asks(monkeypatch: pytest.MonkeyPatch):
    asked: list[urllib.request.Request] = []

    def answer(request: urllib.request.Request, timeout: float, context: object) -> io.BytesIO:
        asked.append(request)
        return io.BytesIO(json.dumps({"features": []}).encode())

    monkeypatch.setattr(urllib.request, "urlopen", answer)
    assert fetch(38.889512, -77.035278, "1.2.3") == []
    assert asked[0].full_url == "https://api.weather.gov/alerts/active?point=38.890%2C-77.035&status=actual"
    assert asked[0].get_header("User-agent") == "tsoa-gui/1.2.3 (+https://github.com/Spikelite/tsoa-gui)"
    assert asked[0].get_header("Accept") == "application/geo+json"


@pytest.mark.parametrize(("failure", "words"), [
    (urllib.error.HTTPError("u", 400, "Bad", None, io.BytesIO(b'{"detail": "point is invalid: out of bounds"}')),
     "The weather service covers the United States only, and the location is outside it."),
    (urllib.error.HTTPError("u", 503, "Busy", None, io.BytesIO(b"")), "The weather service answered 503."),
    (urllib.error.URLError("no route"), "The weather service could not be reached."),
    (TimeoutError(), "The weather service could not be reached."),
])
def test_a_failure_to_ask_says_why_in_words_an_admin_can_read(monkeypatch: pytest.MonkeyPatch,
                                                               failure: Exception, words: str):
    def answer(*_: object, **__: object) -> None:
        raise failure

    monkeypatch.setattr(urllib.request, "urlopen", answer)
    with pytest.raises(Unreachable, match=words):
        fetch(*SPOT, None)


def test_with_the_setting_off_alerts_change_nothing(tmp_path: Path):
    device, sky = FakeDevice(), Sky()
    sky.alerts = [WIND]
    watch = watching(tmp_path, device, sky, Clock(), on=False)
    check(watch)
    assert device.written == [] and sky.asked == []
    assert battery_of(watch).charge_raise is None


def test_a_chosen_alert_raises_the_ceiling_to_the_highest_and_the_page_says_why(tmp_path: Path):
    device, sky = FakeDevice(80), Sky()
    sky.alerts = [WIND, FOG]
    watch = watching(tmp_path, device, sky, Clock())
    check(watch)
    assert device.written == [("Settings/ChargeCeiling/Soc", 100)]
    assert sky.asked == [SPOT]
    raise_ = battery_of(watch).charge_raise
    assert raise_ is not None
    assert (raise_.alerts, raise_.returns_to_percent, raise_.returns_in_s) == (["Wind Advisory"], 80.0, None)
    change = watch.accounts.changes()[0]
    assert (change.account, change.automatic, change.old, change.new, change.outcome, change.reason) == (
        "Weather alerts", True, 80, 100, "confirmed", "For a Wind Advisory.")


def test_an_alert_left_off_the_list_changes_nothing(tmp_path: Path):
    device, sky = FakeDevice(), Sky()
    sky.alerts = [FOG]
    watch = watching(tmp_path, device, sky, Clock())
    check(watch)
    assert device.written == [] and watch.in_force == []


def test_the_ceiling_goes_back_once_the_alerts_have_been_clear_for_the_wait(tmp_path: Path):
    device, sky, clock = FakeDevice(80), Sky(), Clock()
    sky.alerts = [WIND]
    watch = watching(tmp_path, device, sky, clock, wait_minutes=60)
    check(watch)
    sky.alerts = []
    check(watch)
    clock.now += 59 * 60 + 1
    raise_ = battery_of(watch).charge_raise
    assert raise_ is not None and raise_.alerts == [] and raise_.returns_in_s == 60.0
    check(watch)
    assert device.ceiling == 100
    clock.now += 60
    check(watch)
    assert device.ceiling == 80
    assert battery_of(watch).charge_raise is None
    change = watch.accounts.changes()[0]
    assert (change.account, change.old, change.new, change.reason) == (
        "Weather alerts", 100, 80, "The weather alerts have cleared.")


def test_an_alert_during_the_wait_keeps_the_ceiling_up_and_starts_the_wait_again(tmp_path: Path):
    device, sky, clock = FakeDevice(80), Sky(), Clock()
    sky.alerts = [WIND]
    watch = watching(tmp_path, device, sky, clock, wait_minutes=60)
    check(watch)
    sky.alerts = []
    check(watch)
    clock.now += 50 * 60
    sky.alerts = [GALE]
    check(watch)
    sky.alerts = []
    check(watch)
    clock.now += 50 * 60
    check(watch)
    assert device.ceiling == 100
    clock.now += 10 * 60
    check(watch)
    assert device.ceiling == 80


def test_while_the_weather_service_cannot_be_reached_a_raise_stays(tmp_path: Path):
    device, sky, clock = FakeDevice(80), Sky(), Clock()
    sky.alerts = [WIND]
    watch = watching(tmp_path, device, sky, clock, wait_minutes=0)
    check(watch)
    sky.failure = "The weather service could not be reached."
    clock.now += 7 * 24 * 3600
    check(watch)
    assert device.ceiling == 100
    assert watch.problem == "The weather service could not be reached."


def test_a_ceiling_already_at_its_highest_is_neither_raised_nor_lowered_after(tmp_path: Path):
    device, sky = FakeDevice(100), Sky()
    sky.alerts = [WIND]
    watch = watching(tmp_path, device, sky, Clock(), wait_minutes=0)
    check(watch)
    sky.alerts = []
    check(watch)
    assert device.written == [] and device.ceiling == 100


def test_a_change_on_the_device_ends_the_raise_for_the_alerts_and_their_updates(tmp_path: Path):
    device, sky = FakeDevice(80), Sky()
    sky.alerts = [WIND]
    watch = watching(tmp_path, device, sky, Clock(), wait_minutes=0)
    check(watch)
    device.readings.update(CEILING, 90, (70, 100))
    check(watch)
    assert battery_of(watch).charge_raise is None
    # The same alert, updated, raises it no more, and nor does clearing put anything back.
    sky.alerts = [Alert(id="urn:example:wind-2", event="Wind Advisory", headline=None, updates=(WIND.id,))]
    check(watch)
    sky.alerts = []
    check(watch)
    assert device.written == [("Settings/ChargeCeiling/Soc", 100)] and device.ceiling == 90
    # An alert issued after that raises it again.
    sky.alerts = [GALE]
    check(watch)
    assert device.ceiling == 100


def test_a_change_after_a_restart_before_the_weather_service_answers_still_passes_over_the_alert(tmp_path: Path):
    device, sky, clock = FakeDevice(80), Sky(), Clock()
    sky.alerts = [WIND]
    check(watching(tmp_path, device, sky, clock))
    again = WeatherAlerts(Accounts(tmp_path / "accounts.db"), device, fetch=sky, clock=clock)
    sky.failure = "The weather service could not be reached."
    check(again)
    # Someone sets 85% and says to end the raise, before the weather service has answered since the restart.
    device.readings.update(CEILING, 85, (70, 100))
    asyncio.run(again.end_raise())
    sky.failure = None
    check(again)
    assert device.ceiling == 85
    assert device.written == [("Settings/ChargeCeiling/Soc", 100)]


def test_lowering_a_limit_left_at_its_highest_while_an_alert_is_in_force_is_not_overruled(tmp_path: Path):
    device, sky = FakeDevice(100), Sky()
    sky.alerts = [WIND]
    watch = watching(tmp_path, device, sky, Clock())
    check(watch)
    device.readings.update(CEILING, 80, (70, 100))
    check(watch)
    assert device.written == [] and device.ceiling == 80
    # An alert issued after that raises it.
    sky.alerts = [WIND, GALE]
    check(watch)
    assert device.ceiling == 100


@pytest.mark.parametrize("how", ["cleared", "turned off"])
def test_a_return_the_device_does_not_report_is_asked_for_again_and_the_raise_holds_until_then(
        tmp_path: Path, monkeypatch: pytest.MonkeyPatch, how: str):
    monkeypatch.setattr(weather_module, "CONFIRM_WITHIN_S", 0.05)
    device, sky = FakeDevice(80), Sky()
    sky.alerts = [WIND]
    watch = watching(tmp_path, device, sky, Clock(), wait_minutes=0)
    check(watch)
    device.deaf = True
    if how == "cleared":
        sky.alerts = []
    else:
        asyncio.run(watch.change_settings(Settings(on=False, latitude=SPOT[0], longitude=SPOT[1])))
    check(watch)
    assert device.ceiling == 100
    assert battery_of(watch).charge_raise is not None
    assert watch.accounts.changes()[0].outcome == "unconfirmed"
    # Kept across a restart, and tried again at the next check.
    again = WeatherAlerts(Accounts(tmp_path / "accounts.db"), device, fetch=sky, clock=Clock())
    device.deaf = False
    check(again)
    assert device.ceiling == 80
    assert battery_of(again).charge_raise is None
    assert [(change.new, change.outcome) for change in again.accounts.changes()] == [
        (80, "confirmed"), (80, "unconfirmed"), (100, "confirmed")]


def test_turning_the_setting_off_puts_the_ceiling_back_at_once(tmp_path: Path):
    device, sky = FakeDevice(80), Sky()
    sky.alerts = [WIND]
    watch = watching(tmp_path, device, sky, Clock())
    check(watch)
    asyncio.run(watch.change_settings(Settings(on=False, latitude=SPOT[0], longitude=SPOT[1])))
    check(watch)
    assert device.ceiling == 80
    assert watch.accounts.changes()[0].reason == "Weather alerts were turned off."


def test_a_check_that_changes_nothing_writes_nothing_to_the_device_storage(tmp_path: Path):
    device, sky = FakeDevice(80), Sky()
    watch = watching(tmp_path, device, sky, Clock())
    kept: list[str] = []
    keep = watch.accounts.keep
    watch.accounts.keep = lambda name, value: (kept.append(name), keep(name, value))[1]  # type: ignore[method-assign]
    check(watch)
    check(watch)
    assert kept == []
    sky.alerts = [WIND]
    check(watch)
    check(watch)
    assert kept == ["weather-raise"]


def test_the_device_gps_is_asked_about_in_place_of_the_location_entered(tmp_path: Path):
    device, sky = FakeDevice(), Sky()
    device.readings.update(("gps", 0, "Fix"), 1)
    device.readings.update(("gps", 0, "Position/Latitude"), 41.5)
    device.readings.update(("gps", 0, "Position/Longitude"), -70.6)
    watch = watching(tmp_path, device, sky, Clock())
    check(watch)
    device.readings.update(("gps", 0, "Fix"), 0)
    check(watch)
    assert sky.asked == [(41.5, -70.6), SPOT]


def test_with_no_location_nothing_is_asked_and_the_admin_is_told(tmp_path: Path):
    device, sky = FakeDevice(), Sky()
    watch = WeatherAlerts(Accounts(tmp_path / "accounts.db"), device, fetch=sky, clock=Clock())
    asyncio.run(watch.change_settings(Settings(on=True)))
    check(watch)
    assert sky.asked == []
    assert watch.problem == "There is no location to ask about: enter one, or connect a GPS to the device."


def test_a_raise_and_what_it_goes_back_to_outlast_a_restart(tmp_path: Path):
    device, sky, clock = FakeDevice(75), Sky(), Clock()
    sky.alerts = [WIND]
    check(watching(tmp_path, device, sky, clock, wait_minutes=0))
    again = WeatherAlerts(Accounts(tmp_path / "accounts.db"), device, fetch=sky, clock=clock)
    sky.alerts = []
    check(again)
    check(again)
    assert device.ceiling == 75


@pytest.fixture
def served(tmp_path: Path):
    accounts = Accounts(tmp_path / "accounts.db")
    accounts.create("owner", PASSWORD, Role.ADMIN)
    accounts.create("crew", PASSWORD, Role.OPERATOR)
    device, sky = FakeDevice(80), Sky()
    watch = WeatherAlerts(accounts, device, fetch=sky, clock=Clock())
    client = TestClient(create_app(accounts=accounts, device=device, weather=watch), base_url="https://testserver")
    return client, watch, device, sky


def signed_in(client: TestClient, name: str) -> str:
    response = client.post("/api/session", json={"name": name, "password": PASSWORD})
    assert response.status_code == 200, response.text
    return response.json()["csrf"]


def settings(**changes: object) -> dict[str, object]:
    return {"on": True, "latitude": SPOT[0], "longitude": SPOT[1], "alerts": ["Wind Advisory"], "wait_minutes": 30,
            **changes}


def test_only_an_admin_sees_and_changes_the_weather_settings(served):
    client, watch, _, _ = served
    csrf = signed_in(client, "crew")
    assert client.get("/api/weather").status_code == 403
    assert client.put("/api/weather", json=settings(), headers={CSRF_HEADER: csrf}).status_code == 403
    csrf = signed_in(client, "owner")
    shown = client.get("/api/weather").json()
    assert (shown["on"], shown["wait_minutes"], shown["charge_limit"], shown["gps"]) == (False, 60, True, False)
    assert "Wind Advisory" in shown["alerts"] and "Tornado Watch" in shown["alert_types"]
    changed = client.put("/api/weather", json=settings(), headers={CSRF_HEADER: csrf})
    assert changed.status_code == 200, changed.text
    assert (changed.json()["on"], changed.json()["alerts"], changed.json()["wait_minutes"]) == (
        True, ["Wind Advisory"], 30)
    record = watch.accounts.changes()[0]
    assert (record.account, record.control, record.old["on"], record.new["on"]) == ("owner", "weather", False, True)


@pytest.mark.parametrize(("changes", "words"), [
    ({"alerts": ["Wind Advisory", "Pleasant Breeze"]}, "The weather service issues no alert called Pleasant Breeze."),
    ({"latitude": None}, "A location takes both a latitude and a longitude."),
    ({"latitude": None, "longitude": None}, "Enter a location, since the device reports no position of its own."),
    ({"latitude": 91}, "A latitude runs from -90 to 90."),
    ({"longitude": -180.5}, "A longitude runs from -180 to 180."),
    ({"wait_minutes": 60 * 24 * 3}, "The wait runs from 0 to 2880 minutes, which is two days."),
])
def test_weather_settings_that_cannot_work_are_refused_saying_why(served, changes: dict[str, object], words: str):
    client, _, _, _ = served
    csrf = signed_in(client, "owner")
    refused = client.put("/api/weather", json=settings(**changes), headers={CSRF_HEADER: csrf})
    assert (refused.status_code, refused.json()["detail"]) == (400, words)


@pytest.mark.parametrize("changes", [{"latitude": "38.9"}, {"on": "yes"}, {"wait_minutes": 1.5}])
def test_weather_settings_of_the_wrong_kind_are_refused(served, changes: dict[str, object]):
    client, _, _, _ = served
    csrf = signed_in(client, "owner")
    assert client.put("/api/weather", json=settings(**changes), headers={CSRF_HEADER: csrf}).status_code == 422


def test_a_change_during_a_raise_is_refused_unless_it_says_to_end_the_raise(served):
    client, watch, device, sky = served
    asyncio.run(watch.change_settings(Settings(on=True, latitude=SPOT[0], longitude=SPOT[1], wait_minutes=0)))
    sky.alerts = [WIND]
    check(watch)
    csrf = signed_in(client, "crew")
    refused = client.post("/api/controls/charge-ceiling", json={"value": 85}, headers={CSRF_HEADER: csrf})
    assert refused.status_code == 409
    assert "A weather alert holds the charge limit at full" in refused.json()["detail"]
    assert device.ceiling == 100
    # Setting the value it already holds asks nothing.
    same = client.post("/api/controls/charge-ceiling", json={"value": 100}, headers={CSRF_HEADER: csrf})
    assert same.status_code == 200
    ended = client.post("/api/controls/charge-ceiling", json={"value": 85, "end_raise": True},
                        headers={CSRF_HEADER: csrf})
    assert ended.status_code == 200, ended.text
    assert (ended.json()["reason"], ended.json()["automatic"]) == ("Ends the raise for a Wind Advisory.", False)
    assert device.ceiling == 85
    assert battery_of(watch).charge_raise is None
    # The alerts in force raise it no more, and clearing puts nothing back.
    check(watch)
    sky.alerts = []
    check(watch)
    assert device.ceiling == 85


def test_end_raise_takes_true_or_false_only(served):
    client, _, _, _ = served
    csrf = signed_in(client, "owner")
    refused = client.post("/api/controls/charge-ceiling", json={"value": 85, "end_raise": "yes"},
                          headers={CSRF_HEADER: csrf})
    assert refused.status_code == 422


def test_alerts_are_named_with_the_article_they_take():
    assert weather_module.alert_words(["Wind Advisory"]) == "a Wind Advisory"
    assert weather_module.alert_words(["Ice Storm Warning", "Wind Advisory", "Extreme Heat Watch"]) == (
        "an Ice Storm Warning, a Wind Advisory and an Extreme Heat Watch")
    assert weather_module.alert_words([]) == "weather alerts that have cleared"


# Named here as well as in the module, so that a slip in either shows.
LEFT_OFF = {"911 Telephone Outage", "Administrative Message", "Blue Alert", "Child Abduction Emergency",
            "Short Term Forecast"}


def test_a_new_installation_starts_with_every_kind_of_alert_but_five_that_can_be_added(served):
    client, _, _, _ = served
    signed_in(client, "owner")
    shown = client.get("/api/weather").json()
    assert set(shown["alert_types"]) - set(shown["alerts"]) == LEFT_OFF
    assert len(shown["alerts"]) == len(shown["alert_types"]) - len(LEFT_OFF)


def test_by_default_every_kind_but_the_five_raises_the_ceiling(tmp_path: Path):
    device, sky = FakeDevice(80), Sky()
    watch = watching(tmp_path, device, sky, Clock(), alerts=Settings().alerts)
    every = [Alert(id=f"urn:example:{kind}", event=kind, headline=None) for kind in weather_module.ALERT_TYPES]
    sky.alerts = [alert for alert in every if alert.event in LEFT_OFF]
    check(watch)
    assert watch.in_force == [] and device.ceiling == 80
    sky.alerts = every
    check(watch)
    assert {alert.event for alert in watch.in_force} == set(weather_module.ALERT_TYPES) - LEFT_OFF
    assert device.ceiling == 100


def test_a_list_an_admin_has_saved_stays_as_it_was_saved(tmp_path: Path):
    watching(tmp_path, FakeDevice(), Sky(), Clock(), alerts=("Wind Advisory", "Blue Alert"))
    again = WeatherAlerts(Accounts(tmp_path / "accounts.db"), FakeDevice(), fetch=Sky(), clock=Clock())
    assert asyncio.run(again.settings()).alerts == ("Wind Advisory", "Blue Alert")
